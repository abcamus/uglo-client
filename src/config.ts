export interface CloudAccount {
  type: string;
  // S3 兼容存储（keys 凭证）
  accessKeyId?: string;
  secretAccessKey?: string;
  bucket?: string;
  region?: string;
  endpoint?: string;
  pathStyle?: boolean;
  // WebDAV（Basic auth）
  baseUrl?: string;
  username?: string;
  password?: string;
}

export interface AgentConfig {
  apiKey: string
  apiUrl: string
  storePath: string
}

/**
 * 统一的环境变量读取入口：仅识别 `UNIDRIVE_*` 前缀（平台级命名空间）。
 */
export function brandEnv(name: string): string | undefined {
  return process.env[`UNIDRIVE_${name}`]
}

export function loadConfig(): AgentConfig {
  const apiKey = brandEnv('API_KEY') || brandEnv('AGENT_TOKEN') || ''
  const apiUrl = brandEnv('API_URL') || 'https://api.uglohub.com'
  const storePath = brandEnv('STORE_PATH') || ''

  return { apiKey, apiUrl, storePath }
}

export function parseArgs(): Partial<AgentConfig> {
  const args = process.argv.slice(2)
  const cfg: Partial<AgentConfig> = {}

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--api-key' && args[i + 1]) cfg.apiKey = args[++i]
    else if (args[i] === '--agent-token' && args[i + 1]) cfg.apiKey = args[++i]
    else if (args[i] === '--api-url' && args[i + 1]) cfg.apiUrl = args[++i]
    else if (args[i] === '--store-path' && args[i + 1]) cfg.storePath = args[++i]
  }

  return cfg
}
