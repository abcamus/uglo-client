import * as fs from 'node:fs'
import * as path from 'node:path'
import crypto from 'node:crypto'

const ALGORITHM = 'aes-256-gcm'
const IV_LENGTH = 16
const KEY_SALT = 'uglo-agent-v1'

/**
 * 定位本机稳定 ID：优先系统 machine-id，缺失时在配置目录生成并复用。
 * 同一台机器上的加密凭据只能在本机解密（迁移需重新录入）。
 */
export function resolveMachineId(dir: string): string {
  try {
    if (process.platform === 'darwin') {
      return fs.readFileSync('/var/db/.SystemInfo-NoBackup/.machine-id', 'utf-8').trim()
        || fs.readFileSync('/etc/hostname', 'utf-8').trim()
    }
    if (process.platform === 'linux') {
      return fs.readFileSync('/etc/machine-id', 'utf-8').trim()
    }
  } catch {}

  const fallbackPath = path.join(dir, '.machine-id')
  try {
    return fs.readFileSync(fallbackPath, 'utf-8').trim()
  } catch {
    const id = crypto.randomUUID()
    fs.writeFileSync(fallbackPath, id, { mode: 0o600 })
    return id
  }
}

/** 由 machine-id 派生 AES-256 密钥（scrypt）。 */
export function machineKeyFor(dir: string): Buffer {
  return crypto.scryptSync(resolveMachineId(dir), KEY_SALT, 32)
}

/** 加密为 `iv:tag:ciphertext`（hex），与本仓库既有的 .enc 存储格式一致。 */
export function encryptWithKey(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv)
  let encrypted = cipher.update(plain, 'utf8', 'hex')
  encrypted += cipher.final('hex')
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`
}

/** 解密；格式错误或密钥不匹配时返回 null（不抛异常、不带明文进日志）。 */
export function decryptWithKey(payload: string, key: Buffer): string | null {
  try {
    const parts = String(payload || '').split(':')
    if (parts.length !== 3) return null
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(parts[0], 'hex'))
    decipher.setAuthTag(Buffer.from(parts[1], 'hex'))
    let decrypted = decipher.update(parts[2], 'hex', 'utf8')
    decrypted += decipher.final('utf8')
    return decrypted
  } catch {
    return null
  }
}

export function encryptWithMachineKey(plain: string, dir: string): string {
  return encryptWithKey(plain, machineKeyFor(dir))
}

export function decryptWithMachineKey(payload: string, dir: string): string | null {
  return decryptWithKey(payload, machineKeyFor(dir))
}
