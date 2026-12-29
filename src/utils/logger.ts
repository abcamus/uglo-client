import { brandEnv } from '../config.js';

const PREFIX = 'uglo';

const LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const CURRENT_LEVEL = LEVELS[brandEnv('LOG_LEVEL')?.toLowerCase() || ''] ?? 1;

export function createLogger(name: string = PREFIX) {
  function log(level: string, ...args: any[]) {
    if ((LEVELS[level] ?? 0) < CURRENT_LEVEL) return;
    const timestamp = new Date().toISOString();
    const message = args.map(a => typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)).join(' ');
    console.error(`[${timestamp}] [${level.toUpperCase()}] [${name}] ${message}`);
  }

  return {
    debug: (...args: any[]) => log('debug', ...args),
    info: (...args: any[]) => log('info', ...args),
    warn: (...args: any[]) => log('warn', ...args),
    error: (...args: any[]) => log('error', ...args),
  };
}

export const logger = createLogger();
