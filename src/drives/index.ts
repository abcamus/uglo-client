import { createLogger } from '../utils/logger.js';
import { CloudDrive } from './types.js';
import { driveError } from './adapter.js';

const logger = createLogger('drive-registry');

export class DriveRegistry {
  /** key 为实例 id；旧版单实例以 cloudType 为 key。 */
  drives: Map<string, CloudDrive> = new Map();

  constructor(initialDrives?: Map<string, CloudDrive>) {
    if (initialDrives) {
      this.drives = initialDrives;
    }
  }

  addDrive(key: string, drive: CloudDrive): void {
    this.drives.set(key, drive);
  }

  has(key: string): boolean {
    return this.drives.has(key.toLowerCase());
  }

  /**
   * 解析实例引用：优先按实例 id 精确匹配；否则按 cloudType 唯一匹配。
   * 同类多实例且未给 id 时报错，避免静默串号到别的账号。
   */
  get(ref: string): CloudDrive {
    const normalized = ref.toLowerCase();
    const direct = this.drives.get(normalized);
    if (direct) return direct;

    const matches = [...this.drives.entries()].filter(([, drive]) => drive.type === normalized);
    if (matches.length === 1) return matches[0][1];
    if (matches.length > 1) {
      throw driveError('INVALID_ARGUMENT', `${ref} has ${matches.length} instances; pass driveId (one of: ${matches.map(([k]) => k).join(', ')})`, {
        provider: normalized,
      });
    }
    throw new Error(`Unsupported cloud type: ${ref}. Supported: ${this.list().join(', ')}`);
  }

  /** 某 cloudType 已注册的实例 id 列表。 */
  keysOfType(type: string): string[] {
    const normalized = type.toLowerCase();
    return [...this.drives.entries()].filter(([, drive]) => drive.type === normalized).map(([key]) => key);
  }

  list(): string[] {
    return Array.from(this.drives.keys());
  }

  async loginAll(): Promise<void> {
    for (const [type, drive] of this.drives) {
      try {
        if (!drive.isLoggedIn()) {
          logger.info(`Skipping ${type}: not configured`);
          continue;
        }
        await drive.login();
        logger.info(`Logged in: ${type}`);
      } catch (e) {
        logger.warn(`Failed to login ${type}:`, e);
      }
    }
  }
}
