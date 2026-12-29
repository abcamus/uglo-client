import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { TransferTicket, UploadProofPart } from '../api-client.js';

export interface ResumePart extends UploadProofPart {
  index: number;
}

const STORE_VERSION = 1;
const STORE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface UploadResumeRecord {
  version: number;
  id: string;
  transfer: TransferTicket;
  /** 已完成分片（无厂商凭证的协议也需要记住进度） */
  completed?: number[];
  parts: ResumePart[];
  updatedAt: number;
}

interface StoreFile {
  version: number;
  entries: Record<string, UploadResumeRecord>;
}

/** 续传记录按 云盘|实例|路径|大小|mtime 区分，避免同名文件复用旧会话。 */
export function uploadResumeKey(input: {
  type: string;
  driveId?: string;
  path: string;
  size: number;
  mtimeMs?: number;
}): string {
  const material = [
    input.type,
    input.driveId ?? '',
    input.path,
    String(input.size),
    input.mtimeMs === undefined ? '' : String(Math.trunc(input.mtimeMs)),
  ].join('\u0000');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

export function loadUploadResume(key: string, now = Date.now()): UploadResumeRecord | null {
  const store = readStore();
  const record = store.entries[key];
  if (!record || record.version !== STORE_VERSION) return null;
  if (!record.id || !record.transfer || now - record.updatedAt > STORE_TTL_MS) {
    delete store.entries[key];
    writeStore(store);
    return null;
  }
  return record;
}

export function saveUploadResume(
  key: string,
  record: Omit<UploadResumeRecord, 'version' | 'updatedAt'>,
  now = Date.now()
): void {
  const store = readStore();
  store.entries[key] = { version: STORE_VERSION, ...record, updatedAt: now };
  for (const [entryKey, entry] of Object.entries(store.entries)) {
    if (now - entry.updatedAt > STORE_TTL_MS) delete store.entries[entryKey];
  }
  writeStore(store);
}

export function clearUploadResume(key: string): void {
  const store = readStore();
  if (!(key in store.entries)) return;
  delete store.entries[key];
  writeStore(store);
}

function storePath(): string {
  return process.env.UGLO_UPLOAD_STATE || path.join(os.homedir(), '.unidrive', 'uploads.json');
}

function readStore(): StoreFile {
  try {
    const raw = fs.readFileSync(storePath(), 'utf8');
    const parsed = JSON.parse(raw) as StoreFile;
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
      return { version: STORE_VERSION, entries: parsed.entries };
    }
  } catch {
    // 缺失或损坏都按空库处理；续传是优化，不是正确性依赖
  }
  return { version: STORE_VERSION, entries: {} };
}

function writeStore(store: StoreFile): void {
  const target = storePath();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // 磁盘不可写时放弃续传，不阻断上传
  }
}
