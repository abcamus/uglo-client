import * as fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CloudAccount } from '../config.js';
import { CloudDrive, DriveProvider, FileItem, FileMetadata, ListResult, AccountInfo, QuotaInfo, DriveCapability } from './types.js';
import { driveError, normalizeDriveError, parseRetryAfter } from './adapter.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('webdav-drive');

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_SCAN_ENTRIES = 2000;
const MAX_SCAN_DIRS = 100;

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
    <d:getcontenttype/>
    <d:quota-used-bytes/>
    <d:quota-available-bytes/>
  </d:prop>
</d:propfind>`;

export interface WebDavConfig {
  baseUrl: string
  username?: string
  password?: string
}

interface DavItem {
  href: string
  path: string
  name: string
  isFolder: boolean
  size: number
  modified: string
  mimeType?: string
  quotaUsed?: number
  quotaAvailable?: number
}

/**
 * WebDAV 适配器（Nextcloud / ownCloud / Synology / 坚果云 / 群晖 / Apache mod_dav）。
 * 凭证由服务端加密托管，客户端用 Basic Auth 直连；不依赖第三方 SDK。
 */
export class WebDavDrive implements CloudDrive {
  readonly type = 'webdav';
  static provider: DriveProvider = {
    type: 'webdav',
    displayName: 'WebDAV',
    authType: 'keys',
    envPrefix: 'UNIDRIVE_WEBDAV',
    display: { icon: 'webdav', color: '#6B7280' },
    capabilities: ['list', 'search', 'read', 'write', 'move', 'copy', 'delete', 'metadata', 'quota'] as DriveCapability[],
  };
  private account: WebDavConfig | null = null;
  private verified = false;
  private verifyInflight: Promise<void> | null = null;
  private fetchImpl: typeof fetch;

  constructor(account?: CloudAccount, fetchImpl?: typeof fetch) {
    if (account) this.setCredentials(account);
    this.fetchImpl = fetchImpl || fetch.bind(globalThis);
  }

  setCredentials(account: any): void {
    if (!account) return;
    const baseUrl = String(account.baseUrl ?? account.endpoint ?? '');
    if (!baseUrl) return;
    this.account = {
      baseUrl,
      ...(account.username ? { username: String(account.username) } : {}),
      ...(account.password ? { password: String(account.password) } : {}),
    };
    this.verified = false;
  }

  isLoggedIn(): boolean {
    return !!this.account?.baseUrl;
  }

  async login(): Promise<void> {
    if (this.verified) return;
    if (!this.isLoggedIn()) {
      throw driveError('AUTH_REQUIRED', 'WebDAV: not configured — provide baseUrl and credentials', { provider: 'webdav' });
    }
    if (!this.verifyInflight) {
      this.verifyInflight = this.request('PROPFIND', '/', { depth: '0', body: PROPFIND_BODY })
        .then(() => {
          this.verified = true;
          logger.info('WebDAV drive ready');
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
    const items = await this.propfind(path, '1');
    const sorted = [...items].sort((a, b) => (a.isFolder === b.isFolder ? a.name.localeCompare(b.name) : a.isFolder ? -1 : 1));
    const page = sorted.slice(offset, offset + limit);
    const hasMore = sorted.length > offset + page.length;
    return {
      files: page.map(toFileItem),
      pagination: {
        total: sorted.length,
        returned: page.length,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + page.length : null,
      },
    };
  }

  async searchFiles(query: string, limit = 20, offset = 0): Promise<ListResult> {
    // WebDAV 无统一搜索：BFS 遍历有限深度，命中文件名/路径
    const needle = query.toLowerCase();
    const matched: FileItem[] = [];
    const queue = ['/'];
    const visited = new Set<string>();
    let scanned = 0;

    while (queue.length && scanned < MAX_SCAN_ENTRIES && visited.size < MAX_SCAN_DIRS) {
      const dir = queue.shift()!;
      if (visited.has(dir)) continue;
      visited.add(dir);
      let items: DavItem[];
      try {
        items = await this.propfind(dir, '1');
      } catch {
        continue;
      }
      for (const item of items) {
        scanned++;
        if (item.isFolder) queue.push(item.path);
        if (item.name.toLowerCase().includes(needle) || item.path.toLowerCase().includes(needle)) {
          matched.push(toFileItem(item));
        }
      }
      if (scanned >= MAX_SCAN_ENTRIES) break;
    }

    const files = matched.slice(offset, offset + limit);
    const hasMore = matched.length > offset + files.length;
    return {
      files,
      pagination: {
        total: matched.length,
        returned: files.length,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + files.length : null,
      },
    };
  }

  async readFile(path: string, maxLength = 50000): Promise<string> {
    const res = await this.request('GET', path, { headers: { Range: `bytes=0-${Math.max(0, maxLength - 1)}` } });
    const text = await res.text();
    return text.slice(0, maxLength);
  }

  async getDownloadUrl(path: string): Promise<string> {
    throw driveError(
      'NOT_SUPPORTED',
      'WebDAV: download links cannot be pre-signed; use read_cloud_file, or copy_cloud_file_across_drives for client-side relay',
      { provider: 'webdav' }
    );
  }

  async downloadToFile(path: string, localPath: string): Promise<number> {
    const res = await this.request('GET', path);
    if (!res.body) {
      throw driveError('PROVIDER_ERROR', `WebDAV: empty response body for ${path}`, {
        provider: 'webdav',
        operation: 'downloadToFile',
      });
    }
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(localPath));
    const stat = await fs.promises.stat(localPath);
    return stat.size;
  }

  async uploadFile(path: string, content: string): Promise<boolean> {
    await this.request('PUT', path, { body: content, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return true;
  }

  async uploadFileFromPath(path: string, localPath: string): Promise<boolean> {
    const stat = await fs.promises.stat(localPath).catch(() => null);
    if (!stat || !stat.isFile()) {
      throw driveError('INVALID_ARGUMENT', `WebDAV: local file not found: ${localPath}`, {
        provider: 'webdav',
        operation: 'uploadFileFromPath',
      });
    }
    const stream = fs.createReadStream(localPath);
    await this.request('PUT', path, {
      body: stream as unknown as BodyInit,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(stat.size) },
      duplex: 'half',
    });
    return true;
  }

  async createFolder(path: string): Promise<boolean> {
    const res = await this.request('MKCOL', path, { allowNotModified: true });
    if (res.status === 405) {
      throw driveError('CONFLICT', `WebDAV: folder already exists or parent is missing: ${path}`, { provider: 'webdav' });
    }
    return true;
  }

  async deleteFile(path: string): Promise<boolean> {
    await this.request('DELETE', path, { allowNotFound: true });
    return true;
  }

  async moveFile(fromPath: string, toPath: string): Promise<boolean> {
    await this.request('MOVE', fromPath, { headers: { Destination: this.urlFor(toPath), Overwrite: 'F' } });
    return true;
  }

  async renameFile(path: string, newName: string): Promise<boolean> {
    const idx = path.lastIndexOf('/');
    const toPath = (idx > 0 ? path.slice(0, idx) : '') + '/' + newName;
    return this.moveFile(path, toPath);
  }

  async copyFile(fromPath: string, toPath: string): Promise<boolean> {
    await this.request('COPY', fromPath, { headers: { Destination: this.urlFor(toPath), Overwrite: 'F' } });
    return true;
  }

  async getMetadata(path: string): Promise<FileMetadata> {
    const [item] = await this.propfind(path, '0');
    if (!item) throw driveError('NOT_FOUND', `WebDAV: not found: ${path}`, { provider: 'webdav' });
    return { ...toFileItem(item), ...(item.mimeType ? { mimeType: item.mimeType } : {}) };
  }

  async getQuota(): Promise<QuotaInfo> {
    const [root] = await this.propfind('/', '0');
    const total = root?.quotaUsed !== undefined && root?.quotaAvailable !== undefined
      ? root.quotaUsed + root.quotaAvailable
      : null;
    return {
      total,
      used: root?.quotaUsed ?? null,
      free: root?.quotaAvailable ?? null,
      ...(root?.quotaAvailable === undefined && total === null ? { unlimited: true } : {}),
    };
  }

  async getAccountInfo(): Promise<AccountInfo> {
    const quota = await this.getQuota().catch(() => ({ total: null, used: null, free: null } as QuotaInfo));
    return {
      username: this.account?.username || '',
      userId: safeHost(this.account?.baseUrl),
      vipLevel: 'n/a',
      storage: { total: quota.total ?? 0, used: quota.used ?? 0, free: quota.free ?? 0 },
    };
  }

  // ── 内部 ──

  private urlFor(path: string): string {
    const base = (this.account?.baseUrl || '').replace(/\/+$/, '');
    const clean = String(path || '/').replace(/^\/+/, '');
    const encoded = clean.split('/').map(seg => encodeURIComponent(seg)).join('/');
    return encoded ? `${base}/${encoded}` : base + '/';
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.account?.username) {
      const token = Buffer.from(`${this.account.username}:${this.account.password || ''}`).toString('base64');
      headers.Authorization = `Basic ${token}`;
    }
    return headers;
  }

  private async request(
    method: string,
    path: string,
    opts: {
      depth?: string
      body?: BodyInit | string
      headers?: Record<string, string>
      allowNotFound?: boolean
      allowNotModified?: boolean
      duplex?: 'half'
    } = {}
  ): Promise<Response> {
    if (!this.account) {
      throw driveError('AUTH_REQUIRED', 'WebDAV: not configured', { provider: 'webdav' });
    }
    const headers = this.headers(opts.headers);
    if (opts.depth) headers.Depth = opts.depth;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(this.urlFor(path), {
        method,
        headers,
        body: opts.body as BodyInit | undefined,
        ...(opts.duplex ? { duplex: opts.duplex } : {}),
        signal: controller.signal,
      } as RequestInit);
    } catch (e: any) {
      throw normalizeDriveError(e, { provider: 'webdav', operation: method });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      if (opts.allowNotFound && res.status === 404) return res;
      if (opts.allowNotModified && res.status === 405) return res;
      throw this.normalizeError(res, method, path);
    }
    return res;
  }

  private normalizeError(res: Response, method: string, path: string) {
    const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
    return normalizeDriveError(
      { message: `WebDAV ${method} ${path} failed (${res.status})`, status: res.status },
      { provider: 'webdav', operation: method, retryAfterMs }
    );
  }

  private async propfind(path: string, depth: '0' | '1'): Promise<DavItem[]> {
    const res = await this.request('PROPFIND', path, { depth, body: PROPFIND_BODY });
    const xml = await res.text();
    const requested = normalizePath(path);
    const basePath = safePath(this.account?.baseUrl);
    return parseMultistatus(xml)
      .map(entry => toDavItem(entry, basePath))
      .filter((item): item is DavItem => item !== null && (depth === '0' || item.path !== requested));
  }
}

function toFileItem(item: DavItem): FileItem {
  return {
    id: item.path,
    path: item.path,
    name: item.name,
    type: item.isFolder ? 'folder' : 'file',
    isFolder: item.isFolder,
    size: item.size,
    modified: item.modified,
  };
}

function safeHost(baseUrl?: string): string {
  try {
    return baseUrl ? new URL(baseUrl).host : '';
  } catch {
    return '';
  }
}

function safePath(baseUrl?: string): string {
  try {
    return baseUrl ? new URL(baseUrl).pathname.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

function normalizePath(path: string): string {
  const clean = ('/' + String(path || '').replace(/^\/+/, '')).replace(/\/+$/, '');
  return clean || '/';
}

interface DavEntry {
  href: string
  displayName?: string
  isFolder: boolean
  size: number
  modified: string
  mimeType?: string
  quotaUsed?: number
  quotaAvailable?: number
}

function parseMultistatus(xml: string): DavEntry[] {
  const entries: DavEntry[] = [];
  for (const block of matchAll(xml, 'response')) {
    const href = textOf(block, 'href');
    if (!href) continue;
    const resourcetype = matchAll(block, 'resourcetype')[0] ?? '';
    const quotaUsed = numberOrUndefined(textOf(block, 'quota-used-bytes'));
    const quotaAvailable = numberOrUndefined(textOf(block, 'quota-available-bytes'));
    entries.push({
      href,
      ...(textOf(block, 'displayname') ? { displayName: textOf(block, 'displayname') } : {}),
      isFolder: /collection/i.test(resourcetype),
      size: Number(textOf(block, 'getcontentlength')) || 0,
      modified: textOf(block, 'getlastmodified'),
      ...(textOf(block, 'getcontenttype') ? { mimeType: textOf(block, 'getcontenttype') } : {}),
      ...(quotaUsed !== undefined ? { quotaUsed } : {}),
      ...(quotaAvailable !== undefined ? { quotaAvailable } : {}),
    });
  }
  return entries;
}

function toDavItem(entry: DavEntry, basePath: string): DavItem | null {
  let pathname: string;
  try {
    pathname = entry.href.startsWith('http') ? new URL(entry.href).pathname : entry.href;
  } catch {
    return null;
  }
  pathname = decodeURIComponent(pathname);
  if (basePath && pathname.startsWith(basePath)) pathname = pathname.slice(basePath.length);
  const path = normalizePath(pathname);
  const name = entry.displayName || path.split('/').filter(Boolean).pop() || '/';
  return {
    href: entry.href,
    path,
    name,
    isFolder: entry.isFolder,
    size: entry.size,
    modified: entry.modified,
    ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
    ...(entry.quotaUsed !== undefined ? { quotaUsed: entry.quotaUsed } : {}),
    ...(entry.quotaAvailable !== undefined ? { quotaAvailable: entry.quotaAvailable } : {}),
  };
}

function matchAll(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<(?:[\\w-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${tag}>`, 'g'))].map(m => m[1]);
}

function textOf(xml: string, tag: string): string {
  const inner = matchAll(xml, tag)[0];
  return inner === undefined ? '' : decodeEntities(inner.replace(/<[^>]+>/g, '')).trim();
}

function numberOrUndefined(value: string): number | undefined {
  if (value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}
