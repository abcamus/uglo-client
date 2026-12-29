import { createLogger } from '../utils/logger.js';
import { brandEnv } from '../config.js';
import { CloudDrive, DriveProvider } from './types.js';
import { S3Drive } from './s3.js';
import { WebDavDrive } from './webdav.js';

const logger = createLogger('drive-provider-registry');

interface RegisteredDrive {
  provider: DriveProvider;
  constructor: new (account?: any) => CloudDrive;
}

/**
 * 客户端本地适配器注册表。
 *
 * Uglo 的 OAuth/Cookie 云盘全部由服务端网关托管，客户端只通过 /api/fs 访问；
 * 本地仅保留 keys 类直连适配器（S3 兼容存储、WebDAV），用于数据面直连厂商。
 */
class DriveProviderRegistry {
  private entries = new Map<string, RegisteredDrive>();

  constructor() {
    this.registerBuiltins();
  }

  private registerBuiltins() {
    this.register(S3Drive.provider, S3Drive);
    this.register(WebDavDrive.provider, WebDavDrive);
  }

  register(provider: DriveProvider, ctor: new (account?: any) => CloudDrive): void {
    const type = provider.type.toLowerCase();
    if (this.entries.has(type)) {
      logger.warn(`Drive type '${type}' already registered, skipping`);
      return;
    }
    this.entries.set(type, { provider, constructor: ctor });
    logger.info(`Registered local drive adapter: ${provider.displayName} (${type})`);
  }

  hasType(type: string): boolean {
    return this.entries.has(type.toLowerCase());
  }

  getProvider(type: string): DriveProvider {
    const entry = this.entries.get(type.toLowerCase());
    if (!entry) throw new Error(`Unknown local drive type: ${type}. Available: ${this.getTypes().join(', ')}`);
    return entry.provider;
  }

  getAllProviders(): DriveProvider[] {
    return Array.from(this.entries.values()).map(e => e.provider);
  }

  createDrive(type: string, account?: any): CloudDrive {
    const entry = this.entries.get(type.toLowerCase());
    if (!entry) throw new Error(`Unknown local drive type: ${type}. Available: ${this.getTypes().join(', ')}`);
    return new entry.constructor(account);
  }

  getTypes(): string[] {
    return Array.from(this.entries.keys());
  }

  // 凭证环境变量统一使用 UNIDRIVE_ 前缀
  private envSuffix(type: string): string {
    return this.getProvider(type).envPrefix.replace(/^UNIDRIVE_/, '');
  }

  loadFromEnv(type: string): any {
    const s = this.envSuffix(type);

    if (type.toLowerCase() === 's3') {
      const accessKeyId = brandEnv(`${s}_ACCESS_KEY_ID`);
      const secretAccessKey = brandEnv(`${s}_SECRET_ACCESS_KEY`);
      const bucket = brandEnv(`${s}_BUCKET`);
      if (!accessKeyId || !secretAccessKey || !bucket) return null;
      const pathStyleRaw = brandEnv(`${s}_PATH_STYLE`);
      return {
        type,
        accessKeyId,
        secretAccessKey,
        bucket,
        region: brandEnv(`${s}_REGION`) || undefined,
        endpoint: brandEnv(`${s}_ENDPOINT`) || undefined,
        pathStyle: pathStyleRaw === undefined ? undefined : (pathStyleRaw === '1' || pathStyleRaw === 'true'),
      };
    }

    if (type.toLowerCase() === 'webdav') {
      const baseUrl = brandEnv(`${s}_BASE_URL`);
      if (!baseUrl) return null;
      const username = brandEnv(`${s}_USERNAME`);
      const password = brandEnv(`${s}_PASSWORD`);
      return { type, baseUrl, ...(username ? { username } : {}), ...(password ? { password } : {}) };
    }

    return null;
  }

  getEnvKeys(type: string): string[] {
    const s = this.envSuffix(type);
    const names = type.toLowerCase() === 's3'
      ? ['ACCESS_KEY_ID', 'SECRET_ACCESS_KEY', 'BUCKET', 'REGION', 'ENDPOINT', 'PATH_STYLE']
      : ['BASE_URL', 'USERNAME', 'PASSWORD'];
    return names.map(n => `UNIDRIVE_${s}_${n}`);
  }
}

export const driveProviderRegistry = new DriveProviderRegistry();
