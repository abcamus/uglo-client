import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { brandEnv, loadConfig } from '../dist/config.js'
import { driveProviderRegistry } from '../dist/drives/registry.js'

// 逐用例隔离相关环境变量
const KEYS = [
  'UNIDRIVE_API_KEY', 'SYNC_VAULT_API_KEY',
  'UNIDRIVE_API_URL', 'UNIDRIVE_AUTH_URL', 'SYNC_VAULT_AUTH_URL',
  'UNIDRIVE_S3_ACCESS_KEY_ID', 'SYNC_VAULT_S3_ACCESS_KEY_ID',
  'UNIDRIVE_S3_SECRET_ACCESS_KEY', 'SYNC_VAULT_S3_SECRET_ACCESS_KEY',
  'UNIDRIVE_S3_BUCKET', 'SYNC_VAULT_S3_BUCKET',
  'UNIDRIVE_S3_ENDPOINT', 'SYNC_VAULT_S3_ENDPOINT',
  'UNIDRIVE_WEBDAV_BASE_URL', 'UNIDRIVE_WEBDAV_USERNAME', 'UNIDRIVE_WEBDAV_PASSWORD',
  'UNIDRIVE_BAIDU_COOKIE',
]
beforeEach(() => { for (const k of KEYS) delete process.env[k] })

test('brandEnv reads UNIDRIVE_ variables', () => {
  process.env.UNIDRIVE_API_KEY = 'sk-xxx'
  assert.equal(brandEnv('API_KEY'), 'sk-xxx')
})

test('legacy SYNC_VAULT_ variables are not read', () => {
  process.env.SYNC_VAULT_API_KEY = 'legacy'
  assert.equal(brandEnv('API_KEY'), undefined, 'SYNC_VAULT_ must be ignored')
})

test('loadConfig reads UNIDRIVE_API_URL', () => {
  process.env.UNIDRIVE_API_KEY = 'sk-xxx'
  process.env.UNIDRIVE_API_URL = 'https://example.invalid'
  const cfg = loadConfig()
  assert.equal(cfg.apiKey, 'sk-xxx')
  assert.equal(cfg.apiUrl, 'https://example.invalid')
})

test('loadConfig ignores the old UNIDRIVE_AUTH_URL name', () => {
  process.env.UNIDRIVE_AUTH_URL = 'https://legacy.invalid'
  const cfg = loadConfig()
  assert.equal(cfg.apiUrl, 'https://api.uglohub.com')
})

test('loadFromEnv accepts UNIDRIVE_S3_* credentials', () => {
  process.env.UNIDRIVE_S3_ACCESS_KEY_ID = 'AKIATEST'
  process.env.UNIDRIVE_S3_SECRET_ACCESS_KEY = 'secret'
  process.env.UNIDRIVE_S3_BUCKET = 'mybucket'
  process.env.UNIDRIVE_S3_ENDPOINT = 'http://127.0.0.1:9000'
  process.env.UNIDRIVE_S3_REGION = 'auto'

  const account = driveProviderRegistry.loadFromEnv('s3')
  assert.equal(account.accessKeyId, 'AKIATEST')
  assert.equal(account.bucket, 'mybucket')
  assert.equal(account.region, 'auto')
})

test('loadFromEnv accepts UNIDRIVE_WEBDAV_* credentials', () => {
  process.env.UNIDRIVE_WEBDAV_BASE_URL = 'https://dav.example.com/root'
  process.env.UNIDRIVE_WEBDAV_USERNAME = 'alice'
  process.env.UNIDRIVE_WEBDAV_PASSWORD = 'secret'

  const account = driveProviderRegistry.loadFromEnv('webdav')
  assert.equal(account.baseUrl, 'https://dav.example.com/root')
  assert.equal(account.username, 'alice')
})

test('server-managed drive types are not registered locally', () => {
  for (const type of ['baidu', 'aliyun', '115', 'quark', 'onedrive', 'google', 'dropbox']) {
    assert.equal(driveProviderRegistry.hasType(type), false, `${type} must be server-managed only`)
  }
  assert.deepEqual(driveProviderRegistry.getTypes().sort(), ['s3', 'webdav'])
})

test('getEnvKeys lists UNIDRIVE_ names only', () => {
  const keys = driveProviderRegistry.getEnvKeys('s3')
  assert.ok(keys.includes('UNIDRIVE_S3_ACCESS_KEY_ID'))
  assert.ok(!keys.some(k => k.startsWith('SYNC_VAULT_')), 'legacy names must not be listed')
  assert.ok(!keys.includes('UNIDRIVE_S3_COOKIE'))
})
