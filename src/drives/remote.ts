import crypto from 'node:crypto';
import * as fs from 'node:fs';
import { CloudDrive, FileItem, ListResult, AccountInfo } from './types.js';
import { DriveError, normalizeDriveError, parseRetryAfter } from './adapter.js';
import {
  ProxyResponse,
  CreatedTransfer,
  CompletedTransfer,
  RefreshedTransfer,
  UploadProof,
} from '../api-client.js';
import { createLogger } from '../utils/logger.js';
import {
  clearUploadResume,
  loadUploadResume,
  ResumePart,
  saveUploadResume,
  uploadResumeKey,
} from './upload-resume.js';

const logger = createLogger('remote-drive');

const PROXY_TIMEOUT_MS = 30_000;
const DIRECT_TIMEOUT_MS = 60_000;

/**
 * 服务端文件代理适配器：本地没有适配器的云盘（google / s3 / dropbox 等服务端
 * 托管 provider）统一走这条路径。鉴权、令牌、签名全部由服务端处理，客户端不持有
 * 厂商凭证。
 *
 * 传输模型（对齐 market/plan.md Epic D2「预签名直传」与 §6.3.4，控制面/数据面分离）：
 * - 控制面（元数据/计量/审计，小流量）经 Uglo 网关；
 * - 数据面（文件字节流）不经服务端：服务端签发厂商短期直链/预签名 URL，
 *   客户端直连厂商读写。R2/B2/Wasabi/OSS/COS 出预签名 URL，OneDrive 出
 *   预认证 downloadUrl，Dropbox 出临时链接；需要请求头的厂商（如 Google Drive）
 *   由服务端下发短期 scoped token 放在 headers 里。
 *
 * v1 契约（待服务端按 market/plan.md 第 9.5 条冻结；未实现的 op 返回 501，
 * 客户端给出 Coming Soon 提示；404 一律表示路径不存在）：
 *
 *   控制面：
 *   GET  /api/fs/{type}/list?path=&limit=&offset=     → ListResult
 *   GET  /api/fs/{type}/search?query=&limit=&offset=  → ListResult
 *   GET  /api/fs/{type}/account                       → AccountInfo
 *   POST /api/fs/{type}/folder  { path }              → { success }
 *   POST /api/fs/{type}/delete  { path }              → { success }
 *   POST /api/fs/{type}/move    { fromPath, toPath }  → { success }
 *   POST /api/fs/{type}/rename  { path, newName }     → { success }
 *
 *   数据面：
 *   POST /api/transfers { type, op, path, size? }   → { id, kind, transfer: { url, method?, headers? } }  # v1.4.2 传输会话（v1.4.3 分片）
 *   POST /api/transfers/{id}/complete               → { ok, size, verified }                              # 上传验收
 *   GET  /api/fs/{type}/download?path=               → { downloadUrl, method?, headers? }  # 短期直链（旧网关）
 *   POST /api/fs/{type}/upload-url { path, size }    → { uploadUrl, method?, headers? }    # 预签名直传（旧网关）
 *   GET  /api/fs/{type}/read?path=&maxLength=        → { content }  # 兜底：厂商无法签发直链时的小文本中转
 */
export interface FsProxyClient {
  fsProxy(cloudType: string, op: string, opts?: { query?: Record<string, string>; body?: any; timeoutMs?: number }): Promise<ProxyResponse>
  /** v1.4.2 传输会话，v1.4.3 分片直传；旧网关缺失时回落到 fsProxy 的 download/upload-url。 */
  createTransfer?(input: {
    type: string
    op: 'download' | 'upload'
    path: string
    size?: number
    driveId?: string
    approvalId?: string
    partDigests?: string[]
  }): Promise<CreatedTransfer>
  /** v1.4.4 续传：重签票据并取回厂商侧进度。 */
  getTransfer?(id: string): Promise<RefreshedTransfer>
  completeTransfer?(id: string, proof?: UploadProof): Promise<CompletedTransfer>
}

/** 服务端下发的直传凭证：短期 URL + 可选的请求头（如 scoped token） */
interface DirectTransfer {
  downloadUrl?: string
  uploadUrl?: string
  method?: string
  headers?: Record<string, string>
}

export class RemoteDrive implements CloudDrive {
  readonly type: string;
  private label: string;
  private client: FsProxyClient;
  private fetchImpl: typeof fetch;

  constructor(type: string, displayName: string, client: FsProxyClient, fetchImpl?: typeof fetch) {
    this.type = type.toLowerCase();
    this.label = displayName || type;
    this.client = client;
    this.fetchImpl = fetchImpl || fetch.bind(globalThis);
  }

  // 连接状态由服务端判定；未连接时实际调用返回 401，在此归一化为可读提示
  isLoggedIn(): boolean {
    return true;
  }

  async login(): Promise<void> {}

  async logout(): Promise<void> {}

  async listFiles(path: string, limit = 50, offset = 0): Promise<ListResult> {
    const res = await this.proxy('list', { query: { path, limit: String(limit), offset: String(offset) } });
    return normalizeList(res.data);
  }

  async searchFiles(query: string, limit = 20, offset = 0): Promise<ListResult> {
    const res = await this.proxy('search', { query: { query, limit: String(limit), offset: String(offset) } });
    return normalizeList(res.data);
  }

  async readFile(path: string, maxLength = 50000): Promise<string> {
    // 数据面优先直连：先建传输会话取厂商短期直链；旧网关缺失时回落 fs download
    const ticket = await this.createTicket('download', path);
    if (ticket?.transfer?.url) {
      const buf = await this.directRead(
        { downloadUrl: ticket.transfer.url, method: ticket.transfer.method, headers: ticket.transfer.headers },
        maxLength
      );
      return new TextDecoder('utf-8', { fatal: false }).decode(buf).slice(0, maxLength);
    }

    const dl = await this.proxy('download', { query: { path } });
    if (dl.data?.downloadUrl) {
      const buf = await this.directRead(dl.data, maxLength);
      return new TextDecoder('utf-8', { fatal: false }).decode(buf).slice(0, maxLength);
    }

    const res = await this.proxy('read', { query: { path, maxLength: String(maxLength) } });
    return typeof res.data?.content === 'string' ? res.data.content : '';
  }

  async getDownloadUrl(path: string): Promise<string> {
    const res = await this.proxy('download', { query: { path } });
    if (!res.data?.downloadUrl) {
      throw new Error(`${this.label}: server did not return a download URL`);
    }
    return res.data.downloadUrl;
  }

  async uploadFile(path: string, content: string): Promise<boolean> {
    const bytes = Buffer.from(content, 'utf8');
    return this.uploadWithTicket(
      path,
      bytes.length,
      async (start, length) => bytes.subarray(start, start + length),
      { binary: false }
    );
  }

  async uploadFileFromPath(path: string, localPath: string): Promise<boolean> {
    const stat = await fs.promises.stat(localPath).catch(() => null);
    if (!stat?.isFile()) {
      throw new Error(`${this.label}: local file not found: ${localPath}`);
    }
    const handle = await fs.promises.open(localPath, 'r');
    try {
      return await this.uploadWithTicket(
        path,
        stat.size,
        async (start, length) => {
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, start);
          return buffer.subarray(0, bytesRead);
        },
        { binary: true, mtimeMs: stat.mtimeMs }
      );
    } finally {
      await handle.close();
    }
  }

  /**
   * 数据面统一上传：先建传输会话；票据带 chunkSize 时按片直传，完成后由服务端验收/收尾。
   * v1.4.4 起本地记录会话 id 与已完成分片，进程重启后用 GET /api/transfers/{id} 续传。
   */
  private async uploadWithTicket(
    path: string,
    size: number,
    read: (start: number, length: number) => Promise<Buffer>,
    options: { binary: boolean; mtimeMs?: number }
  ): Promise<boolean> {
    const resumeKey =
      options.mtimeMs === undefined
        ? undefined
        : uploadResumeKey({ type: this.type, path, size, mtimeMs: options.mtimeMs });
    let stored = resumeKey ? loadUploadResume(resumeKey) : null;
    const state: { ticket: CreatedTransfer | null } = { ticket: null };

    if (stored) {
      state.ticket = await this.resumeTicket(
        stored.id,
        stored.transfer,
        path,
        size,
        resumeKey!,
        stored.parts
      );
      if (state.ticket && resumeKey) {
        saveUploadResume(resumeKey, {
          id: state.ticket.id,
          transfer: state.ticket.transfer,
          completed: stored.completed ?? [],
          parts: stored.parts,
        });
      }
      if (!state.ticket) stored = null;
    }

    if (!state.ticket) {
      const partDigests =
        this.type === 'baidu' ? await computePartDigests(read, size, BAIDU_BLOCK_SIZE) : undefined;
      const created = await this.createTicket('upload', path, size, partDigests);
      if (!created) {
        return this.uploadViaLegacyEndpoint(path, size, read, options.binary);
      }
      state.ticket = created;
      if (resumeKey) {
        saveUploadResume(resumeKey, {
          id: created.id,
          transfer: created.transfer,
          completed: created.transfer.completed ?? [],
          parts: [],
        });
      }
    }

    const ticket = state.ticket;
    if (!ticket.transfer.url && !ticket.transfer.done) {
      if (resumeKey) clearUploadResume(resumeKey);
      throw new Error(`${this.label}: the upload session could not be refreshed; retry the upload`);
    }

    try {
      if (ticket.transfer.done) {
        await this.completeWithRetry(ticket.id);
      } else if (ticket.transfer.chunkSize && ticket.transfer.chunkSize > 0) {
        const completed = new Set<number>([
          ...(ticket.transfer.completed ?? []),
          ...(stored?.completed ?? []),
        ]);
        const parts: ResumePart[] = [...(stored?.parts ?? [])];
        for (const part of parts) completed.add(part.index);
        const resumedOffset = (ticket as { progress?: { nextOffset?: number } }).progress?.nextOffset ?? 0;
        const proof = await this.uploadChunks(state, size, read, {
          completed,
          parts,
          nextOffset: resumedOffset,
          ...(resumeKey ? { resumeKey } : {}),
        });
        await this.completeWithRetry(state.ticket!.id, proof);
      } else {
        const body = await read(0, size);
        const transfer = ticket.transfer;
        const dres = await this.direct(transfer.url, {
          method: transfer.method || 'PUT',
          headers: {
            ...(size > 0 ? { 'Content-Type': 'application/octet-stream' } : {}),
            ...(transfer.headers || {}),
          },
          body,
        });
        if (!dres.ok) {
          throw normalizeDriveError(
            { message: `${this.label}: vendor returned ${dres.status} for direct upload`, status: dres.status },
            { provider: this.type, operation: 'upload' }
          );
        }
        await this.completeWithRetry(ticket.id);
      }
      if (resumeKey) clearUploadResume(resumeKey);
      return true;
    } catch (error) {
      // 会话过期或厂商分片丢失：丢弃断点，下次调用重新建会话
      if (resumeKey && isExpiredTransferError(error)) clearUploadResume(resumeKey);
      throw error;
    }
  }

  /** 归还会话 id 并重签票据；过期/不存在时返回 null 让调用方新建。 */
  private async resumeTicket(
    id: string,
    transfer: CreatedTransfer['transfer'],
    path: string,
    size: number,
    resumeKey: string,
    parts: ResumePart[]
  ): Promise<CreatedTransfer | null> {
    if (!this.client.getTransfer) {
      return {
        id,
        kind: 'ticket',
        op: 'upload',
        type: this.type,
        path,
        size,
        expiresAt: '',
        transfer,
      };
    }
    try {
      const refreshed = await this.client.getTransfer(id);
      for (const part of refreshed.manifest ?? []) {
        const index = part.index;
        if (!parts[index]?.partId) {
          parts[index] = {
            index,
            partId: part.partId,
            offset: part.offset,
            size: part.size,
            sha1: part.sha1 ?? '',
          };
        }
      }
      return {
        ...refreshed,
        transfer: mergeTransfer(transfer, refreshed.transfer),
      };
    } catch (error) {
      if (isExpiredTransferError(error)) {
        clearUploadResume(resumeKey);
        logger.info(`${this.label}: upload session expired, starting a new one`);
        return null;
      }
      throw error;
    }
  }

  /** 旧网关（无传输会话）兜底；二进制不再走会破坏字节的文本 relay。 */
  private async uploadViaLegacyEndpoint(
    path: string,
    size: number,
    read: (start: number, length: number) => Promise<Buffer>,
    binary: boolean
  ): Promise<boolean> {
    const body = await read(0, size);
    let res: ProxyResponse;
    try {
      res = await this.client.fsProxy(this.type, 'upload-url', {
        body: { path, size },
        timeoutMs: PROXY_TIMEOUT_MS,
      });
    } catch (e: any) {
      throw new Error(`${this.label}: cannot reach Uglo gateway (${e?.message || 'network error'})`);
    }

    if (res.status === 404 || res.status === 501) {
      if (binary) {
        throw normalizeDriveError(
          {
            message:
              `${this.label}: this server has no chunked upload session, and the legacy relay ` +
              'only supports text (binary would be corrupted). Upgrade the Uglo server or use a provider with direct upload.',
            status: 501,
          },
          { provider: this.type, operation: 'upload', status: 501 }
        );
      }
      logger.warn(`${this.label}: server has no upload-url endpoint, falling back to server relay`);
      const relayed = await this.proxy('write', { body: { path, content: body.toString('utf8') } });
      return relayed.data?.success !== false;
    }
    if (res.status < 200 || res.status >= 300) {
      throw this.normalizeError(res.status, res.data, res.text, res.headers);
    }

    const spec: DirectTransfer = res.data;
    if (!spec?.uploadUrl) {
      throw new Error(`${this.label}: server did not return an upload URL`);
    }
    const dres = await this.direct(spec.uploadUrl, {
      method: spec.method || 'PUT',
      headers: {
        ...(size > 0 ? { 'Content-Type': 'application/octet-stream' } : {}),
        ...(spec.headers || {}),
      },
      body,
    });
    if (!dres.ok) {
      throw normalizeDriveError(
        { message: `${this.label}: vendor returned ${dres.status} for direct upload`, status: dres.status },
        { provider: this.type, operation: 'upload' }
      );
    }
    return true;
  }

  /**
   * 按票据分片上传并逐片重试。Box 采集 part_id 与整文件 sha1；Quark 采集 ETag；
   * 百度按块 MD5 生成 create 所需的 block_list。
   */
  private async uploadChunks(
    state: { ticket: CreatedTransfer | null },
    size: number,
    read: (start: number, length: number) => Promise<Buffer>,
    context: {
      completed: Set<number>;
      parts: ResumePart[];
      nextOffset: number;
      resumeKey?: string;
    }
  ): Promise<UploadProof | undefined> {
    const chunkSize = state.ticket!.transfer.chunkSize!;
    const whole = needsSha1(state.ticket!.transfer) ? crypto.createHash('sha1') : null;
    let offset = 0;
    let index = 0;

    const refresh = async (): Promise<void> => {
      const current = state.ticket!;
      if (!this.client.getTransfer) throw new Error(`${this.label}: server cannot refresh upload sessions`);
      const refreshed = await this.client.getTransfer(current.id);
      state.ticket = { ...refreshed, transfer: mergeTransfer(current.transfer, refreshed.transfer) };
      for (const done of refreshed.progress?.completed ?? []) context.completed.add(done);
      for (const done of refreshed.transfer.completed ?? []) context.completed.add(done);
      for (const part of refreshed.manifest ?? []) {
        context.completed.add(part.index);
        context.parts[part.index] = {
          index: part.index,
          partId: part.partId,
          offset: part.offset,
          size: part.size,
          sha1: part.sha1 ?? '',
        };
      }
      if (typeof refreshed.progress?.nextOffset === 'number') {
        context.nextOffset = refreshed.progress.nextOffset;
      }
      if (context.resumeKey) {
        saveUploadResume(context.resumeKey, {
          id: state.ticket!.id,
          transfer: state.ticket!.transfer,
          completed: [...context.completed],
          parts: context.parts.filter(Boolean),
        });
      }
    };

    while (offset < size) {
      const transfer = state.ticket!.transfer;
      const planned = transfer.parts?.[index]?.size ?? Math.min(chunkSize, size - offset);
      const length = Math.min(planned, size - offset);
      if (length <= 0) break;
      const chunk = await read(offset, length);
      if (chunk.length !== length) {
        throw new Error(`${this.label}: local file ended early at byte ${offset}`);
      }
      whole?.update(chunk);

      const hasProof = Boolean(context.parts[index]?.partId);
      const alreadyDone =
        (context.completed.has(index) && (!needsProof(transfer) || hasProof)) ||
        offset + length <= context.nextOffset;
      if (!alreadyDone) {
        const known = context.parts[index];
        if (!known || !known.partId) {
          const res = await this.sendPart(state, index, chunk, offset, length, size, () => refresh());
          const recorded = await this.collectPart(state.ticket!.transfer, res, index, chunk, offset, length);
          if (recorded) {
            context.parts[index] = recorded;
            context.completed.add(index);
          }
        }
        if (context.resumeKey) {
          saveUploadResume(context.resumeKey, {
            id: state.ticket!.id,
            transfer: state.ticket!.transfer,
            completed: [...context.completed],
            parts: context.parts.filter(Boolean),
          });
        }
      } else if (context.resumeKey) {
        context.completed.add(index);
        saveUploadResume(context.resumeKey, {
          id: state.ticket!.id,
          transfer: state.ticket!.transfer,
          completed: [...context.completed],
          parts: context.parts.filter(Boolean),
        });
      }

      offset += length;
      index += 1;
    }

    if (offset !== size) {
      throw new Error(`${this.label}: upload stopped at ${offset}/${size} bytes`);
    }

    const transfer = state.ticket!.transfer;
    if (!needsProof(transfer)) return undefined;
    const parts = context.parts.filter(Boolean).sort((a, b) => a.index - b.index);
    return {
      parts: parts.map(({ index: _index, ...part }) => part),
      ...(whole ? { sha1: whole.digest('base64') } : {}),
    };
  }

  private async sendPart(
    state: { ticket: CreatedTransfer | null },
    index: number,
    chunk: Buffer,
    offset: number,
    length: number,
    size: number,
    refresh: () => Promise<void>
  ): Promise<Response> {
    let refreshed = false;
    for (let attempt = 0; ; attempt += 1) {
      const transfer = state.ticket!.transfer;
      const target = transfer.parts?.[index];
      const url = partUrl(transfer, index);
      if (!url) throw new Error(`${this.label}: no upload URL for part ${index}`);
      const headers: Record<string, string> = {
        ...(transfer.headers ?? {}),
        ...(target?.headers ?? {}),
      };
      if (transfer.range) headers['Content-Range'] = `bytes ${offset}-${offset + length - 1}/${size}`;
      if (transfer.digest) {
        headers.Digest = `${transfer.digest}=${crypto.createHash('sha1').update(chunk).digest('base64')}`;
      }
      let body: Buffer = chunk;
      if (transfer.multipartField) {
        const form = multipartChunk(transfer.multipartField, chunk);
        body = form.data;
        headers['Content-Type'] = form.contentType;
      }

      let res: Response;
      try {
        res = await this.direct(url, {
          method: transfer.method || 'PUT',
          headers,
          body,
        });
      } catch (error) {
        if (attempt < 3) {
          await sleep(backoff(attempt));
          continue;
        }
        throw error;
      }

      if (res.ok || (res.status === 308 && transfer.range)) return res;
      if ((res.status === 403 || res.status === 404 || res.status === 410) && !refreshed) {
        refreshed = true;
        try {
          await refresh();
        } catch (error) {
          if (isExpiredTransferError(error)) throw error;
          throw error;
        }
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await sleep(parseRetryAfter(res.headers.get('retry-after')) ?? backoff(attempt));
        continue;
      }
      throw normalizeDriveError(
        { message: `${this.label}: vendor returned ${res.status} for part ${index}`, status: res.status },
        { provider: this.type, operation: 'upload' }
      );
    }
  }

  private async collectPart(
    transfer: CreatedTransfer['transfer'],
    res: Response,
    index: number,
    chunk: Buffer,
    offset: number,
    length: number
  ): Promise<ResumePart | null> {
    const complete = transfer.complete;
    if (complete === 'box') {
      const data: any = await res.json().catch(() => ({}));
      const part = data?.part;
      if (!part?.part_id) {
        throw new Error(`${this.label}: vendor did not return a part id for part ${index}`);
      }
      return {
        index,
        partId: String(part.part_id),
        offset: Number(part.offset ?? offset),
        size: Number(part.size ?? length),
        sha1: String(part.sha1 ?? ''),
      };
    }
    if (complete === 'quark') {
      const etag = res.headers.get('etag');
      if (!etag) throw new Error(`${this.label}: vendor did not return an ETag for part ${index}`);
      return { index, partId: etag.replace(/^"|"$/g, ''), offset, size: length, sha1: '' };
    }
    if (complete === 'baidu') {
      return {
        index,
        partId: crypto.createHash('md5').update(chunk).digest('hex'),
        offset,
        size: length,
        sha1: '',
      };
    }
    return null;
  }

  private async completeWithRetry(id: string, proof?: UploadProof): Promise<void> {
    if (!this.client.completeTransfer) return;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.client.completeTransfer(id, proof);
        return;
      } catch (error) {
        if (attempt < 2 && isRetriableError(error)) {
          await sleep(backoff(attempt));
          continue;
        }
        throw error;
      }
    }
  }

  async getAccountInfo(): Promise<AccountInfo> {
    const res = await this.proxy('account');
    const d = res.data ?? {};
    return {
      username: d.username ?? '',
      userId: d.userId ?? '',
      vipLevel: d.vipLevel ?? '',
      storage: d.storage ?? { total: 0, used: 0, free: 0 },
    };
  }

  async createFolder(path: string): Promise<boolean> {
    const res = await this.proxy('folder', { body: { path } });
    return res.data?.success !== false;
  }

  async deleteFile(path: string): Promise<boolean> {
    const res = await this.proxy('delete', { body: { path } });
    return res.data?.success !== false;
  }

  async moveFile(fromPath: string, toPath: string): Promise<boolean> {
    const res = await this.proxy('move', { body: { fromPath, toPath } });
    return res.data?.success !== false;
  }

  async renameFile(path: string, newName: string): Promise<boolean> {
    const res = await this.proxy('rename', { body: { path, newName } });
    return res.data?.success !== false;
  }

  /** 建传输会话；旧网关（404/501）返回 null，由调用方回落到 /api/fs 旧端点。 */
  private async createTicket(
    op: 'download' | 'upload',
    path: string,
    size?: number,
    partDigests?: string[]
  ): Promise<CreatedTransfer | null> {
    if (!this.client.createTransfer) return null;
    try {
      return await this.client.createTransfer({
        type: this.type,
        op,
        path,
        ...(size === undefined ? {} : { size }),
        ...(partDigests ? { partDigests } : {}),
      });
    } catch (e) {
      if (e instanceof DriveError && (e.status === 404 || e.status === 501)) {
        logger.info(`${this.label}: transfer sessions unavailable, falling back to /api/fs endpoints`);
        return null;
      }
      throw e;
    }
  }

  private proxy(op: string, opts?: { query?: Record<string, string>; body?: any }): Promise<ProxyResponse> {
    return this.client.fsProxy(this.type, op, opts).catch((e: any) => {
      if (e instanceof DriveError) throw e;
      throw new DriveError({
        code: 'NETWORK',
        message: `${this.label}: cannot reach Uglo gateway (${e?.message || 'network error'})`,
        provider: this.type,
        operation: op,
        cause: e,
      });
    }).then((res: ProxyResponse) => {
      if (res.status >= 200 && res.status < 300) return res;
      throw this.normalizeError(res.status, res.data, res.text, res.headers, op);
    });
  }

  private async direct(
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: string | Buffer }
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('request timeout')), DIRECT_TIMEOUT_MS);
    try {
      return await this.fetchImpl(url, {
        ...init,
        body: init.body as BodyInit | undefined,
        signal: controller.signal,
        redirect: 'follow',
      });
    } catch (e: any) {
      throw new Error(`${this.label}: cannot reach storage vendor (${e?.message || 'network error'})`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async directRead(spec: DirectTransfer, maxLength: number): Promise<ArrayBuffer> {    // 先尝试 Range 只取需要的字节；厂商不支持时返回 200 全量，本地截断
    const res = await this.direct(spec.downloadUrl!, {
      method: spec.method || 'GET',
      headers: { ...(spec.headers || {}), Range: `bytes=0-${Math.max(0, maxLength - 1)}` },
    });
    if (!res.ok) {
      throw normalizeDriveError(
        { message: `${this.label}: vendor returned ${res.status} for direct read`, status: res.status },
        { provider: this.type, operation: 'read' }
      );
    }
    const buf = await res.arrayBuffer();
    if (res.status === 200 && buf.byteLength > maxLength) return buf.slice(0, maxLength);
    return buf;
  }

  private normalizeError(status: number, data: any, text: string, headers?: Headers, operation?: string): DriveError {
    const detail = (data && (data.error || data.message)) || text.slice(0, 200);
    let message: string;

    const serverCode = typeof data?.code === 'string' ? data.code : undefined
    const approvalId =
      typeof data?.details?.approvalId === 'string' ? data.details.approvalId : undefined

    // 治理层审批：owner 在 Uglo Dashboard 批准后，Agent 重试同一调用即可
    if (serverCode === 'APPROVAL_REQUIRED') {
      message =
        `${this.label}: owner approval is required for this operation.` +
        (approvalId ? ` Approval ID: ${approvalId}.` : '') +
        ' Ask the drive owner to approve it in the Uglo Dashboard, then retry the same call.';
    } else if (status === 501) {
      message =
        `${this.label}: file proxy for this drive is not live on the server yet (Coming Soon). ` +
        `It becomes available automatically once the server ships /api/fs/${this.type}.`;
    } else if (status === 404) {
      message = `${this.label}: path not found${detail ? ` (${detail})` : ''}`;
    } else if (status === 401 || status === 403) {
      message =
        `${this.label}: drive is not connected or authorization expired — connect it in the Uglo Dashboard and retry.` +
        (detail ? ` (${detail})` : '');
    } else if (status === 429) {
      message = `${this.label}: rate limited, please retry later.${detail ? ` (${detail})` : ''}`;
    } else {
      message = `${this.label}: server error ${status}${detail ? `: ${detail}` : ''}`;
    }

    return normalizeDriveError({ message, status }, {
      provider: this.type,
      operation,
      status,
      serverCode,
      retryAfterMs: parseRetryAfter(headers?.get('retry-after')),
      details: data ?? undefined,
    });
  }
}

const BAIDU_BLOCK_SIZE = 4 * 1024 * 1024;
const BAIDU_EMPTY_MD5 = 'd41d8cd98f00b204e9800998ecf8427e';

/** 百度 precreate 要求提前提交每个 4 MiB 块的 MD5。 */
async function computePartDigests(
  read: (start: number, length: number) => Promise<Buffer>,
  size: number,
  blockSize: number
): Promise<string[]> {
  if (size === 0) return [BAIDU_EMPTY_MD5];
  const digests: string[] = [];
  for (let offset = 0; offset < size; offset += blockSize) {
    const length = Math.min(blockSize, size - offset);
    const chunk = await read(offset, length);
    if (chunk.length !== length) throw new Error(`local file ended early at byte ${offset}`);
    digests.push(crypto.createHash('md5').update(chunk).digest('hex'));
  }
  return digests;
}

function needsSha1(transfer: CreatedTransfer['transfer']): boolean {
  return transfer.digest !== undefined;
}

function needsProof(transfer: CreatedTransfer['transfer']): boolean {
  return (
    transfer.digest !== undefined ||
    transfer.complete === 'box' ||
    transfer.complete === 'quark' ||
    transfer.complete === 'baidu'
  );
}

function partUrl(transfer: CreatedTransfer['transfer'], index: number): string {
  const part = transfer.parts?.[index];
  if (part?.url) return part.url;
  if (transfer.partParam) {
    try {
      const url = new URL(transfer.url);
      url.searchParams.set(transfer.partParam, String(index));
      return url.toString();
    } catch {
      return `${transfer.url}&${transfer.partParam}=${index}`;
    }
  }
  return transfer.url;
}

function multipartChunk(field: string, chunk: Buffer): { data: Buffer; contentType: string } {
  const boundary = `----uglo${crypto.randomBytes(8).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="blob"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    data: Buffer.concat([head, chunk, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** 刷新票据时保留旧票据的分片/头：厂商只重签剩余分片时，已完成分片仍按本地记录跳过。 */
function mergeTransfer(
  base: CreatedTransfer['transfer'],
  next: CreatedTransfer['transfer']
): CreatedTransfer['transfer'] {
  if (!next?.url) {
    return {
      ...base,
      ...(next?.completed ? { completed: next.completed } : {}),
      ...(next?.chunkSize ? { chunkSize: next.chunkSize } : {}),
    };
  }
  return {
    ...base,
    ...next,
    headers: next.headers ?? base.headers,
    parts: next.parts ?? base.parts,
    chunkSize: next.chunkSize ?? base.chunkSize,
    range: next.range ?? base.range,
    digest: next.digest ?? base.digest,
    complete: next.complete ?? base.complete,
    partParam: next.partParam ?? base.partParam,
    multipartField: next.multipartField ?? base.multipartField,
  };
}

function isExpiredTransferError(error: unknown): boolean {
  const e = error as { status?: number; serverCode?: string; code?: string } | null;
  if (!e) return false;
  return (
    e.status === 404 ||
    e.status === 410 ||
    e.serverCode === 'TRANSFER_EXPIRED' ||
    e.serverCode === 'NOT_FOUND' ||
    e.code === 'TRANSFER_EXPIRED'
  );
}

function isRetriableError(error: unknown): boolean {
  const e = error as { retriable?: boolean; status?: number; code?: string } | null;
  if (!e) return false;
  return e.retriable === true || e.code === 'NETWORK' || (typeof e.status === 'number' && e.status >= 500);
}

function backoff(attempt: number): number {
  return Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeList(data: any): ListResult {
  const files: FileItem[] = Array.isArray(data?.files) ? data.files : (Array.isArray(data) ? data : []);
  const p = data?.pagination ?? {};
  const returned = files.length;
  const offset = Number(p.offset ?? 0);
  const limit = Number(p.limit ?? returned);
  return {
    files,
    pagination: {
      total: Number(p.total ?? offset + returned),
      returned: Number(p.returned ?? returned),
      limit,
      offset,
      hasMore: Boolean(p.hasMore ?? false),
      nextOffset: p.nextOffset ?? null,
    },
  };
}
