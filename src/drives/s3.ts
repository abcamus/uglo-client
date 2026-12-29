import crypto from 'node:crypto';
import * as fs from 'node:fs';
import { CloudAccount } from '../config.js';
import { CloudDrive, DriveProvider, FileItem, ListResult, AccountInfo } from './types.js';
import { DriveError, driveError, normalizeDriveError, parseRetryAfter } from './adapter.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('s3-drive');

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const REQUEST_TIMEOUT_MS = 60_000;
const MAX_SCAN_KEYS = 1000;
const MAX_LIST_PAGES = 10;
const MULTIPART_THRESHOLD = 8 * 1024 * 1024;
const PART_SIZE = 8 * 1024 * 1024;

export interface S3Config {
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  region?: string      // AWS 区域，R2 用 'auto'
  endpoint?: string    // 自定义 S3 端点（R2 / MinIO / B2 / Wasabi / OSS / COS）
  pathStyle?: boolean  // 未指定时：endpoint 含 <bucket>. 子域用虚拟主机式，否则 path-style
}

/**
 * S3 兼容存储适配器（AWS S3 / Cloudflare R2 / MinIO / Backblaze B2 / Wasabi /
 * 阿里云 OSS / 腾讯云 COS）。SigV4 本地签名、数据直连厂商，零运行时依赖；
 * 签名实现以 aws4 生成的黄金向量做回归（见 test/s3.test.mjs）。
 *
 * 这是「客户端直连」例外：keys 凭证由用户本地提供（环境变量或 save_cloud_credentials
 * 加密保存），不依赖服务端 OAuth/Token Vault。
 */
export class S3Drive implements CloudDrive {
  readonly type = 's3';
  static provider: DriveProvider = {
    type: 's3',
    displayName: 'S3 兼容存储',
    authType: 'keys',
    envPrefix: 'UNIDRIVE_S3',
    display: { icon: 's3', color: '#569A31' },
  };
  private account: S3Config | null = null;
  private verified = false;
  private verifyInflight: Promise<void> | null = null;
  private fetchImpl: typeof fetch;

  constructor(account?: CloudAccount, fetchImpl?: typeof fetch) {
    if (account) this.setCredentials(account);
    this.fetchImpl = fetchImpl || fetch.bind(globalThis);
  }

  setCredentials(account: any): void {
    if (!account) return;
    const cfg: S3Config = {
      accessKeyId: String(account.accessKeyId ?? ''),
      secretAccessKey: String(account.secretAccessKey ?? ''),
      bucket: String(account.bucket ?? ''),
      region: account.region || undefined,
      endpoint: account.endpoint || undefined,
      pathStyle: account.pathStyle === undefined ? undefined : Boolean(account.pathStyle),
    };
    if (!cfg.accessKeyId || !cfg.secretAccessKey || !cfg.bucket) return;
    this.account = cfg;
    this.verified = false;
  }

  isLoggedIn(): boolean {
    return !!(this.account?.accessKeyId && this.account.secretAccessKey && this.account.bucket);
  }

  async login(): Promise<void> {
    if (this.verified) return;
    if (!this.isLoggedIn()) {
      throw new Error(
        'S3: not configured — provide accessKeyId/secretAccessKey/bucket via save_cloud_credentials (cloudType: "s3") ' +
        'or set UNIDRIVE_S3_ACCESS_KEY_ID / UNIDRIVE_S3_SECRET_ACCESS_KEY / UNIDRIVE_S3_BUCKET'
      );
    }
    // 并发去重：一次会话内多个工具调用共享同一次凭证校验
    if (!this.verifyInflight) {
      this.verifyInflight = this.request({ method: 'GET', query: { 'list-type': '2', 'max-keys': '1' } })
        .then(() => {
          this.verified = true;
          logger.info('S3 drive ready');
        })
        .finally(() => {
          this.verifyInflight = null;
        });
    }
    await this.verifyInflight;
  }

  async logout(): Promise<void> {
    this.account = null;
    this.verified = false;
  }

  async listFiles(path: string, limit = 50, offset = 0): Promise<ListResult> {
    const prefix = path === '/' || path === '' ? '' : this.dirPrefix(path);
    const target = offset + limit;
    const folders: FileItem[] = [];
    const files: FileItem[] = [];
    let token: string | undefined;
    let truncated = false;
    let pages = 0;

    do {
      const remaining = Math.max(target - folders.length - files.length, 1);
      const page = await this.listPage({
        prefix,
        delimiter: '/',
        maxKeys: Math.min(remaining, MAX_SCAN_KEYS),
        token,
      });
      folders.push(...page.folders);
      files.push(...page.files);
      truncated = page.truncated;
      token = page.nextToken;
      pages++;
    } while (truncated && token && folders.length + files.length < target && pages < MAX_LIST_PAGES);

    const all = [...folders, ...files];
    const pageItems = all.slice(offset, offset + limit);
    const hasMore = truncated || all.length > offset + pageItems.length;
    return {
      files: pageItems,
      pagination: {
        total: offset + pageItems.length,
        returned: pageItems.length,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + pageItems.length : null,
        nextCursor: hasMore ? token ?? null : null,
      },
    };
  }

  async searchFiles(query: string, limit = 20, offset = 0): Promise<ListResult> {
    // S3 没有服务端搜索：扫描前 MAX_SCAN_KEYS 个 key 做包含匹配（跨页游标）
    const needle = query.toLowerCase();
    const matched: FileItem[] = [];
    let token: string | undefined;
    let truncated = false;
    let scanned = 0;
    let pages = 0;

    do {
      const page = await this.listPage({
        prefix: '',
        maxKeys: Math.max(1, MAX_SCAN_KEYS - scanned),
        token,
      });
      matched.push(...page.files.filter(f => f.name.toLowerCase().includes(needle) || f.path.toLowerCase().includes(needle)));
      scanned += page.files.length + page.folders.length;
      truncated = page.truncated;
      token = page.nextToken;
      pages++;
    } while (truncated && token && scanned < MAX_SCAN_KEYS && matched.length < offset + limit && pages < MAX_LIST_PAGES);

    const files = matched.slice(offset, offset + limit);
    const hasMore = truncated || matched.length > offset + files.length;
    return {
      files,
      pagination: {
        total: offset + files.length,
        returned: files.length,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + files.length : null,
        nextCursor: hasMore ? token ?? null : null,
      },
    };
  }

  async readFile(path: string, maxLength = 50000): Promise<string> {
    const res = await this.request({
      method: 'GET',
      keyPath: this.keyOf(path),
      headers: { Range: `bytes=0-${Math.max(0, maxLength - 1)}` },
    });
    return res.text.slice(0, maxLength);
  }

  async getDownloadUrl(path: string, expiresIn = 3600): Promise<string> {
    return this.presign('GET', this.keyOf(path), expiresIn);
  }

  async uploadFile(path: string, content: string): Promise<boolean> {
    await this.uploadContent(this.keyOf(path), Buffer.from(content, 'utf8'), 'text/plain; charset=utf-8');
    return true;
  }

  /** 从本机文件流式上传；超过 8MB 自动走 multipart，内存占用有界（支持 >5GB）。 */
  async uploadFileFromPath(path: string, localPath: string): Promise<boolean> {
    const stat = await fs.promises.stat(localPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw driveError('INVALID_ARGUMENT', `S3: local file not found: ${localPath}`, {
        provider: 's3',
        operation: 'uploadFileFromPath',
      });
    }
    if (stat.size <= MULTIPART_THRESHOLD) {
      const data = await fs.promises.readFile(localPath);
      await this.uploadContent(this.keyOf(path), data, 'application/octet-stream');
      return true;
    }

    const handle = await fs.promises.open(localPath, 'r');
    try {
      await this.multipartUpload(this.keyOf(path), stat.size, async (start, length) => {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buf, 0, length, start);
        return buf.subarray(0, bytesRead);
      }, 'application/octet-stream');
    } finally {
      await handle.close();
    }
    return true;
  }

  /** S3 服务端 CopyObject（单次 ≤5GB；更大对象请分片复制）。 */
  async copyFile(fromPath: string, toPath: string): Promise<boolean> {
    await this.copyObject(this.keyOf(fromPath), this.keyOf(toPath));
    return true;
  }

  /** 预签名 PUT 直传 URL（数据面不经服务端）。 */
  async getUploadUrl(path: string, expiresIn = 3600): Promise<string> {
    return this.presign('PUT', this.keyOf(path), expiresIn);
  }

  /** 非敏感连接信息，用于凭证列表展示。 */
  getConnectionInfo(): { bucket: string; region?: string; endpoint?: string; pathStyle?: boolean } {
    return {
      bucket: this.account?.bucket ?? '',
      region: this.account?.region,
      endpoint: this.account?.endpoint,
      pathStyle: this.account?.pathStyle,
    };
  }

  async getAccountInfo(): Promise<AccountInfo> {
    return {
      username: this.account?.bucket ?? '',
      userId: this.account?.region ?? '',
      vipLevel: 'n/a',
      storage: { total: 0, used: 0, free: 0 },
    };
  }

  async createFolder(path: string): Promise<boolean> {
    // S3 的“文件夹”是 key 以 / 结尾的零字节对象
    await this.request({ method: 'PUT', keyPath: this.dirPrefix(path), body: '' });
    return true;
  }

  async deleteFile(path: string): Promise<boolean> {
    const key = this.keyOf(path);
    // 兼容“删除文件夹”：先清理前缀下的对象，再删 key 本身
    const children = await this.listKeysUnder(key.endsWith('/') ? key : key + '/');
    if (children.length) {
      if (children.length >= MAX_SCAN_KEYS) logger.warn(`S3: deleting first ${MAX_SCAN_KEYS} objects under ${key}, re-run for more`);
      await this.deleteObjectsBatch(children);
    }
    await this.request({ method: 'DELETE', keyPath: key });
    return true;
  }

  async moveFile(fromPath: string, toPath: string): Promise<boolean> {
    const from = this.keyOf(fromPath);
    const to = this.keyOf(toPath);
    const isDirLike = from.endsWith('/') || to.endsWith('/');
    const base = isDirLike ? from : from;
    const children = await this.listKeysUnder(base + (base.endsWith('/') ? '' : '/'));
    const keys = isDirLike ? children : [from, ...children.filter(k => k.startsWith(from + '/'))];
    if (keys.length >= MAX_SCAN_KEYS) {
      throw new Error(`S3: move supports up to ${MAX_SCAN_KEYS} objects per call`);
    }

    for (const key of keys) {
      const target = isDirLike ? (to.endsWith('/') ? to : to + '/') + key.slice(base.length) : to;
      await this.copyObject(key, target);
    }
    if (isDirLike) {
      const all = children.concat([from]);
      if (all.length) await this.deleteObjectsBatch(all);
    } else {
      await this.request({ method: 'DELETE', keyPath: from });
    }
    return true;
  }

  async renameFile(path: string, newName: string): Promise<boolean> {
    const idx = path.lastIndexOf('/');
    const toPath = (idx >= 0 ? path.slice(0, idx + 1) : '') + newName;
    return this.moveFile(path, toPath);
  }

  // ── 内部：key 规范化 ──

  private keyOf(path: string): string {
    return String(path || '').replace(/^\/+/, '');
  }

  private dirPrefix(path: string): string {
    const key = this.keyOf(path);
    return key.endsWith('/') ? key : key + '/';
  }

  private toItem(f: { key: string; size: number; modified: string }, isFolder: boolean): FileItem {
    const key = f.key;
    const name = key.replace(/\/+$/, '').split('/').pop() || key;
    return {
      id: key,
      path: '/' + key,
      name,
      type: isFolder ? 'folder' : 'file',
      isFolder,
      size: f.size,
      modified: f.modified || '',
    };
  }

  // ── 内部：对象操作 ──

  /** ListObjectsV2 单页；continuation-token 游标分页。 */
  private async listPage(opts: {
    prefix: string;
    delimiter?: string;
    maxKeys: number;
    token?: string;
  }): Promise<{ folders: FileItem[]; files: FileItem[]; truncated: boolean; nextToken?: string }> {
    const query: Record<string, string> = {
      'list-type': '2',
      prefix: opts.prefix,
      'max-keys': String(opts.maxKeys),
    };
    if (opts.delimiter) query.delimiter = opts.delimiter;
    if (opts.token) query['continuation-token'] = opts.token;

    const { text: xml } = await this.request({ method: 'GET', query });
    const folders = extractAll(xml, 'CommonPrefixes').map(p =>
      this.toItem({ key: textOf(p, 'Prefix'), size: 0, modified: '' }, true)
    );
    const files = extractAll(xml, 'Contents')
      .map(c => ({ key: textOf(c, 'Key'), size: Number(textOf(c, 'Size')) || 0, modified: textOf(c, 'LastModified') }))
      .filter(f => f.key && !f.key.endsWith('/'))
      .map(f => this.toItem(f, false));

    return {
      folders,
      files,
      truncated: textOf(xml, 'IsTruncated') === 'true',
      nextToken: textOf(xml, 'NextContinuationToken') || undefined,
    };
  }

  private async uploadContent(key: string, data: Buffer, contentType: string): Promise<void> {
    if (data.byteLength <= MULTIPART_THRESHOLD) {
      await this.request({ method: 'PUT', keyPath: key, body: data, headers: { 'Content-Type': contentType } });
      return;
    }
    await this.multipartUpload(
      key,
      data.byteLength,
      async (start, length) => data.subarray(start, start + length),
      contentType
    );
  }

  /** 分片上传：init → upload parts → complete；失败时 abort，避免残留分片计费。 */
  private async multipartUpload(
    key: string,
    size: number,
    readPart: (start: number, length: number) => Promise<Uint8Array>,
    contentType: string
  ): Promise<void> {
    const initiated = await this.request({
      method: 'POST',
      keyPath: key,
      query: { uploads: '' },
      headers: { 'Content-Type': contentType },
    });
    const uploadId = textOf(initiated.text, 'UploadId');
    if (!uploadId) {
      throw new Error('S3: multipart upload was not initialized (missing UploadId)');
    }

    const parts: { n: number; etag: string }[] = [];
    try {
      let partNumber = 1;
      for (let offset = 0; offset < size; offset += PART_SIZE, partNumber++) {
        const length = Math.min(PART_SIZE, size - offset);
        const data = await readPart(offset, length);
        const res = await this.request({
          method: 'PUT',
          keyPath: key,
          query: { partNumber: String(partNumber), uploadId },
          body: data,
        });
        const etag = res.headers.get('etag') || `"${crypto.createHash('md5').update(data).digest('hex')}"`;
        parts.push({ n: partNumber, etag });
      }

      const body =
        '<CompleteMultipartUpload>' +
        parts.map(p => `<Part><PartNumber>${p.n}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`).join('') +
        '</CompleteMultipartUpload>';
      await this.request({
        method: 'POST',
        keyPath: key,
        query: { uploadId },
        body,
        headers: { 'Content-Type': 'application/xml' },
      });
    } catch (e) {
      await this.request({ method: 'DELETE', keyPath: key, query: { uploadId } }).catch(() => undefined);
      throw e;
    }
  }

  private async listKeysUnder(prefix: string): Promise<string[]> {
    if (!prefix || prefix === '/') return [];
    const { text: xml } = await this.request({
      method: 'GET',
      query: { 'list-type': '2', prefix, 'max-keys': String(MAX_SCAN_KEYS) },
    });
    return extractAll(xml, 'Contents').map(c => textOf(c, 'Key')).filter(Boolean);
  }

  private async copyObject(fromKey: string, toKey: string): Promise<void> {
    // copy-source 的 key 需按 AWS 规范做 URI 编码（保留 '/'）
    const encoded = fromKey.split('/').map(seg => awsUriEncode(seg, false)).join('/');
    await this.request({
      method: 'PUT',
      keyPath: toKey,
      headers: { 'x-amz-copy-source': `/${this.account!.bucket}/${encoded}` },
    });
  }

  private async deleteObjectsBatch(keys: string[]): Promise<void> {
    const body =
      '<Delete><Quiet>true</Quiet>' +
      keys.map(k => `<Object><Key>${escapeXml(k)}</Key></Object>`).join('') +
      '</Delete>';
    await this.request({
      method: 'POST',
      query: { delete: '' },
      body,
      headers: { 'Content-MD5': crypto.createHash('md5').update(body, 'utf8').digest('base64'), 'Content-Type': 'application/xml' },
    });
  }

  // ── 内部：HTTP + SigV4 ──

  private async request(req: {
    method: string
    keyPath?: string
    query?: Record<string, string>
    body?: string | Uint8Array
    headers?: Record<string, string>
  }): Promise<{ status: number; text: string; headers: Headers }> {
    const amzDate = amzNow();
    const { url, headers } = signS3Request(this.account!, req.method, {
      keyPath: req.keyPath,
      query: req.query,
      body: req.body,
      extraHeaders: req.headers,
      amzDate,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: req.method,
        headers,
        body: req.body as unknown as BodyInit,
        signal: controller.signal,
      });
    } catch (e: any) {
      throw new Error(`S3: cannot reach endpoint (${e?.message || 'network error'})`);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text().catch(() => '');
    if (!res.ok) throw this.normalizeError(res.status, text, res.headers);
    return { status: res.status, text, headers: res.headers };
  }

  private normalizeError(status: number, text: string, headers?: Headers): DriveError {
    const code = textOf(text, 'Code') || '';
    const message = textOf(text, 'Message') || text.slice(0, 200);
    let hint: string;
    if (status === 403 || code === 'InvalidAccessKeyId' || code === 'SignatureDoesNotMatch' || code === 'AccessDenied') {
      hint = `S3: access denied — check accessKeyId/secretAccessKey/bucket (${code || status}). ${message}`;
    } else if (status === 404 || code === 'NoSuchKey' || code === 'NoSuchBucket') {
      hint = `S3: not found — ${code || status}. ${message}`;
    } else if (status === 429 || status === 503 || code === 'SlowDown') {
      hint = `S3: rate limited (${code || status}) — please retry later. ${message}`;
    } else {
      hint = `S3: request failed (${status}${code ? ` ${code}` : ''}). ${message}`;
    }
    return normalizeDriveError({ message: hint, status }, {
      provider: 's3',
      operation: 'request',
      status,
      serverCode: code || undefined,
      retryAfterMs: parseRetryAfter(headers?.get('retry-after')),
      details: code ? { code } : undefined,
    });
  }

  private presign(method: string, keyPath: string, expires = 3600): string {
    return presignS3Url(this.account!, method, keyPath, expires, amzNow());
  }
}

// ── SigV4 纯函数（可独立测试）──

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: crypto.BinaryLike): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function amzNow(): string {
  return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
}

/** AWS SigV4 严格 URI 编码：保留 A-Za-z0-9-._~，可选保留 '/' */
export function awsUriEncode(str: string, encodeSlash = true): string {
  const encoded = encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return encodeSlash ? encoded : encoded.replace(/%2F/g, '/');
}

function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map(k => `${awsUriEncode(k)}=${awsUriEncode(params[k])}`)
    .join('&');
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  let key = hmac('AWS4' + secretAccessKey, dateStamp);
  key = hmac(key, region);
  key = hmac(key, 's3');
  return hmac(key, 'aws4_request');
}

interface SignTarget {
  origin: string
  basePath: string
  hostHeader: string
  region: string
}

function target(cfg: S3Config): SignTarget {
  const region = cfg.region || 'us-east-1';
  if (cfg.endpoint) {
    const u = new URL(cfg.endpoint);
    // 端点已含 <bucket>. 子域时（如 COS 虚拟主机域名）不能再拼一次桶名
    const virtualHosted = u.host.toLowerCase().startsWith(`${cfg.bucket.toLowerCase()}.`);
    const pathStyle = cfg.pathStyle === undefined ? !virtualHosted : cfg.pathStyle;
    return { origin: u.origin, basePath: pathStyle ? '/' + cfg.bucket : '', hostHeader: u.host, region };
  }
  const host = `${cfg.bucket}.s3.${region}.amazonaws.com`;
  return { origin: `https://${host}`, basePath: '', hostHeader: host, region };
}

function canonicalUri(cfg: S3Config, keyPath = ''): string {
  const t = target(cfg);
  const encoded = keyPath.split('/').map(seg => awsUriEncode(seg, false)).join('/');
  return ((t.basePath || '') + '/' + encoded).replace(/\/{2,}/g, '/');
}

function canonicalHeadersBlock(headers: Record<string, string>): { block: string; list: string } {
  const sorted = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), String(v).trim()] as const)
    .sort((a, b) => a[0] < b[0] ? -1 : 1);
  return {
    block: sorted.map(([k, v]) => `${k}:${v}\n`).join(''),
    list: sorted.map(([k]) => k).join(';'),
  };
}

/**
 * 计算 SigV4 并返回请求头。 SignedHeaders 遵循 AWS SDK 惯例：
 * host、x-amz-*、content-type、content-md5、content-length（Range 不签名，符合规范）。
 */
export function signS3Request(
  cfg: S3Config,
  method: string,
  opts: {
    keyPath?: string
    query?: Record<string, string>
    body?: string | Uint8Array
    extraHeaders?: Record<string, string>
    amzDate?: string
  }
): { url: string; headers: Record<string, string> } {
  const t = target(cfg);
  const amzDate = opts.amzDate || amzNow();
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${t.region}/s3/aws4_request`;

  const payloadHash = opts.body !== undefined ? sha256Hex(opts.body) : EMPTY_SHA256;
  const headers: Record<string, string> = {
    host: t.hostHeader,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...(opts.extraHeaders || {}),
  };
  if (opts.body !== undefined) headers['content-length'] = String(Buffer.byteLength(opts.body));

  const { block, list } = canonicalHeadersBlock(headers);
  const canonicalRequest = [
    method,
    canonicalUri(cfg, opts.keyPath),
    opts.query ? canonicalQuery(opts.query) : '',
    block,
    list,
    payloadHash,
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(cfg.secretAccessKey, dateStamp, t.region), stringToSign).toString('hex');

  const out: Record<string, string> = { ...opts.extraHeaders, Authorization:
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${list}, Signature=${signature}`,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const q = opts.query ? canonicalQuery(opts.query) : '';
  const url = `${t.origin}${canonicalUri(cfg, opts.keyPath)}${q ? '?' + q : ''}`;
  return { url, headers: out };
}

/** 预签名 URL（查询串签名，UNSIGNED-PAYLOAD），用于 download 直链 */
export function presignS3Url(
  cfg: S3Config,
  method: string,
  keyPath: string,
  expires = 3600,
  amzDate?: string
): string {
  const t = target(cfg);
  const date = amzDate || amzNow();
  const dateStamp = date.slice(0, 8);
  const scope = `${dateStamp}/${t.region}/s3/aws4_request`;

  const params: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${cfg.accessKeyId}/${scope}`,
    'X-Amz-Date': date,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };

  const canonicalRequest = [
    method,
    canonicalUri(cfg, keyPath),
    canonicalQuery(params),
    `host:${t.hostHeader}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(signingKey(cfg.secretAccessKey, dateStamp, t.region), stringToSign).toString('hex');

  return `${t.origin}${canonicalUri(cfg, keyPath)}?${canonicalQuery(params)}&X-Amz-Signature=${signature}`;
}

// ── 最小 XML 解析（ListBucketResult / Error 结构固定，正则足够）──

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function textOf(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decodeEntities(m[1]) : '';
}

function extractAll(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(m => m[1]);
}

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
