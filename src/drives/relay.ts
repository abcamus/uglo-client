import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { CloudDrive } from './types.js';
import { driveError, normalizeDriveError } from './adapter.js';

export interface LocalCopyResult {
  bytes: number;
}

/**
 * 在本机把源文件落盘再上传到目标盘，用于至少一侧是本地 keys 驱动
 * （S3/WebDAV）或目标端无法走网关原生复制的场景。文件字节不经过网关。
 */
export async function copyDriveFileLocal(
  source: CloudDrive,
  sourcePath: string,
  target: CloudDrive,
  targetPath: string,
  opts: { fetch?: typeof fetch } = {}
): Promise<LocalCopyResult> {
  if (typeof target.uploadFileFromPath !== 'function') {
    throw driveError('NOT_SUPPORTED', `${target.type}: uploading from a local path is not supported, cannot relay`, {
      provider: target.type,
      operation: 'copyDriveFileLocal',
    });
  }

  const tmpPath = path.join(os.tmpdir(), `uglo-copy-${randomUUID()}`);
  try {
    const bytes = await downloadToTemp(source, sourcePath, tmpPath, opts.fetch ?? fetch);
    await target.uploadFileFromPath(targetPath, tmpPath);
    return { bytes };
  } finally {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function downloadToTemp(
  drive: CloudDrive,
  sourcePath: string,
  tmpPath: string,
  fetchImpl: typeof fetch
): Promise<number> {
  if (typeof drive.downloadToFile === 'function') {
    return drive.downloadToFile(sourcePath, tmpPath);
  }

  const url = await drive.getDownloadUrl(sourcePath);
  let res: Response;
  try {
    res = await fetchImpl(url);
  } catch (e: any) {
    throw normalizeDriveError(e, { provider: drive.type, operation: 'copy:download' });
  }
  if (!res.ok || !res.body) {
    throw driveError('PROVIDER_ERROR', `${drive.type}: download failed (${res.status})`, {
      provider: drive.type,
      operation: 'copy:download',
      status: res.status,
    });
  }
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmpPath));
  return (await fs.promises.stat(tmpPath)).size;
}
