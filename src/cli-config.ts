import * as fs from 'node:fs'
import * as path from 'node:path'
import { encryptWithMachineKey, decryptWithMachineKey } from './utils/secret-box.js'

const FILE_MODE = 0o600
const DIR_MODE = 0o700

export interface AgentCliConfig {
  /** 明文仅存在于内存；落盘时加密为 apiKeyEnc */
  apiKey?: string
  apiUrl: string
  apiKeyEnc?: string
}

export const DEFAULT_CONFIG_DIR = path.join(
  process.env.HOME || process.env.USERPROFILE || '',
  '.config', 'uglo'
)
export const CONFIG_PATH = path.join(DEFAULT_CONFIG_DIR, 'agent.json')

export function loadCliConfig(dir = DEFAULT_CONFIG_DIR): AgentCliConfig | null {
  const configPath = path.join(dir, 'agent.json')
  try {
    if (!fs.existsSync(configPath)) return null
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'))
    const cfg: AgentCliConfig = {
      apiUrl: typeof raw.apiUrl === 'string' ? raw.apiUrl : 'https://api.uglohub.com',
      apiKeyEnc: typeof raw.apiKeyEnc === 'string' ? raw.apiKeyEnc : undefined,
    }
    if (cfg.apiKeyEnc) {
      cfg.apiKey = decryptWithMachineKey(cfg.apiKeyEnc, dir) ?? undefined
    }
    return cfg
  } catch {
    return null
  }
}

/** 保存 CLI 配置：API Key 仅以密文落盘，目录 0700、文件 0600。 */
export function saveCliConfig(cfg: AgentCliConfig, dir = DEFAULT_CONFIG_DIR): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  }
  try {
    fs.chmodSync(dir, DIR_MODE)
  } catch {}

  const payload: Record<string, unknown> = { apiUrl: cfg.apiUrl }
  if (cfg.apiKey) {
    payload.apiKeyEnc = encryptWithMachineKey(cfg.apiKey, dir)
  } else if (cfg.apiKeyEnc) {
    payload.apiKeyEnc = cfg.apiKeyEnc
  } else {
    throw new Error('API key is required')
  }

  const configPath = path.join(dir, 'agent.json')
  const tmpPath = configPath + '.tmp'
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: FILE_MODE })
  fs.renameSync(tmpPath, configPath)
  try {
    fs.chmodSync(configPath, FILE_MODE)
  } catch {}
}
