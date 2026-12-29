import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CredentialStore } from '../dist/store.js'
import { loadCliConfig, saveCliConfig, CONFIG_PATH } from '../dist/cli-config.js'
import { encryptWithMachineKey, decryptWithMachineKey } from '../dist/utils/secret-box.js'

const posix = process.platform !== 'win32'
const SECRET = 'sk-xxx-super-secret'
const ACCESS_KEY = 'AKIAEXAMPLEKEY'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'unidrive-sec-'))
}

function mode(file) {
  return fs.statSync(file).mode & 0o777
}

test('credential store encrypts secrets and keeps 0700/0600 permissions', async () => {
  const dir = tmpDir()
  const store = new CredentialStore(dir)
  await store.save('s3', {
    cloudType: 's3',
    displayName: 'S3 兼容存储',
    s3: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, bucket: 'my-bucket' },
  })

  const payload = fs.readFileSync(path.join(dir, 's3.enc'), 'utf-8')
  assert.equal(payload.includes(SECRET), false, 'secretAccessKey must not be stored in plaintext')
  assert.equal(payload.includes(ACCESS_KEY), false, 'accessKeyId must be encrypted too')

  const loaded = await store.load('s3')
  assert.equal(loaded.s3.accessKeyId, ACCESS_KEY)
  assert.equal(loaded.s3.secretAccessKey, SECRET)

  if (posix) {
    assert.equal(mode(dir), 0o700, 'credential dir is private')
    assert.equal(mode(path.join(dir, 's3.enc')), 0o600, 'credential file is private')
  }
})

test('credential store listing never exposes secrets', async () => {
  const dir = tmpDir()
  const store = new CredentialStore(dir)
  await store.save('s3', {
    cloudType: 's3',
    displayName: 'S3 兼容存储',
    s3: { accessKeyId: ACCESS_KEY, secretAccessKey: SECRET, bucket: 'b' },
  })

  const json = JSON.stringify(await store.list())
  assert.equal(json.includes(SECRET), false)
  assert.equal(json.includes(ACCESS_KEY), false)
})

test('CLI config stores the API key encrypted and never echoes it', () => {
  const dir = tmpDir()
  saveCliConfig({ apiKey: SECRET, apiUrl: 'https://api.invalid' }, dir)

  const configPath = path.join(dir, 'agent.json')
  const raw = fs.readFileSync(configPath, 'utf-8')
  assert.equal(raw.includes(SECRET), false, 'API key must not be stored in plaintext')
  const parsed = JSON.parse(raw)
  assert.equal(parsed.apiKey, undefined)
  assert.equal(typeof parsed.apiKeyEnc, 'string')

  const loaded = loadCliConfig(dir)
  assert.equal(loaded.apiKey, SECRET)
  assert.equal(loaded.apiUrl, 'https://api.invalid')

  if (posix) {
    assert.equal(mode(dir), 0o700)
    assert.equal(mode(configPath), 0o600)
  }
})

test('legacy plaintext API key config is ignored', () => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'agent.json'), JSON.stringify({
    apiKey: SECRET,
    authServiceUrl: 'https://auth.invalid',
    enabledDrives: ['baidu'],
  }))

  const legacy = loadCliConfig(dir)
  assert.equal(legacy.apiKey, undefined, 'plaintext keys are no longer accepted')
  assert.equal(legacy.apiUrl, 'https://api.uglohub.com')
})

test('tampered ciphertext fails closed', () => {
  const dir = tmpDir()
  const enc = encryptWithMachineKey(SECRET, dir)
  assert.equal(decryptWithMachineKey(enc, dir), SECRET)

  const parts = enc.split(':')
  const tampered = `${parts[0]}:${parts[1]}:${parts[2].slice(0, -2)}00`
  assert.equal(decryptWithMachineKey(tampered, dir), null)
  assert.equal(decryptWithMachineKey('not-a-payload', dir), null)
})

test('default config path stays under ~/.config/uglo', () => {
  assert.equal(CONFIG_PATH.endsWith(path.join('.config', 'uglo', 'agent.json')), true)
})
