import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CredentialStore } from '../dist/store.js'
import { executeCredentialTool } from '../dist/tools/credentials.js'

const SECRET = 'sk-secret-access-key-value'
const AK = 'AKIAEXAMPLE'

const catalog = {
  find: async () => ({ type: 's3', displayName: 'S3 兼容存储', authType: 'keys', source: 'local', status: 'live' }),
  types: async () => [{ type: 's3', displayName: 'S3 兼容存储', authType: 'keys', source: 'local', status: 'live' }],
  displayName: async () => 'S3 兼容存储',
}

function makeApi(calls = []) {
  return {
    getAuthorizedDrives: async () => ({ drives: [] }),
    saveDriveCookie: async () => ({}),
    deleteDrive: async (type) => { calls.push(type); return {} },
  }
}

function tmpStore() {
  return new CredentialStore(fs.mkdtempSync(path.join(os.tmpdir(), 'unidrive-cred-')))
}

function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = original })
}

const S3_ARGS = {
  cloudType: 's3',
  accessKeyId: AK,
  secretAccessKey: SECRET,
  bucket: 'my-bucket',
  region: 'auto',
  endpoint: 'https://abc123.r2.cloudflarestorage.com',
}

test('S3 credentials are verified on save and secrets are never echoed', async () => {
  const store = tmpStore()
  await withFetch(
    async () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', { status: 200 }),
    async () => {
      const result = await executeCredentialTool('save_cloud_credentials', S3_ARGS, store, makeApi(), catalog)
      assert.equal(result.status, 'ok')
      assert.equal(result.verified, true)
      assert.equal(result.bucket, 'my-bucket')
      assert.equal(result.region, 'auto')
      assert.equal(result.endpoint, 'https://abc123.r2.cloudflarestorage.com')
      const json = JSON.stringify(result)
      assert.equal(json.includes(SECRET), false, 'secretAccessKey must not be echoed')
      assert.equal(json.includes(AK), false, 'accessKeyId should not be echoed')
    }
  )
})

test('failed verification keeps credentials but returns a readable warning', async () => {
  const store = tmpStore()
  await withFetch(
    async () => new Response('<Error><Code>SignatureDoesNotMatch</Code><Message>bad signature</Message></Error>', { status: 403 }),
    async () => {
      const result = await executeCredentialTool('save_cloud_credentials', S3_ARGS, store, makeApi(), catalog)
      assert.equal(result.status, 'ok')
      assert.equal(result.verified, false)
      assert.match(result.warning, /access denied/)
      assert.equal(JSON.stringify(result).includes(SECRET), false)

      const saved = await store.load('s3')
      assert.equal(saved.s3.secretAccessKey, SECRET, 'credentials remain saved for the user to fix')
    }
  )
})

test('list_cloud_credentials shows non-secret S3 metadata only', async () => {
  const store = tmpStore()
  await store.save('s3', {
    cloudType: 's3',
    displayName: 'S3 兼容存储',
    s3: { accessKeyId: AK, secretAccessKey: SECRET, bucket: 'my-bucket', region: 'auto', endpoint: S3_ARGS.endpoint },
  })

  const result = await executeCredentialTool('list_cloud_credentials', {}, store, makeApi(), catalog)
  const s3 = result.drives.find(d => d.cloudType === 's3')
  assert.equal(s3.authType, 'keys')
  assert.equal(s3.bucket, 'my-bucket')
  assert.equal(s3.region, 'auto')
  assert.equal(s3.endpoint, S3_ARGS.endpoint)

  const json = JSON.stringify(result)
  assert.equal(json.includes(SECRET), false)
  assert.equal(json.includes(AK), false)
})

test('remove_cloud_credentials deletes the encrypted file', async () => {
  const store = tmpStore()
  await store.save('s3', {
    cloudType: 's3',
    displayName: 'S3 兼容存储',
    s3: { accessKeyId: AK, secretAccessKey: SECRET, bucket: 'b' },
  })

  const calls = []
  const result = await executeCredentialTool('remove_cloud_credentials', { cloudType: 's3' }, store, makeApi(calls), catalog)
  assert.equal(result.status, 'ok')
  assert.equal(await store.load('s3'), null)
  assert.deepEqual(calls, ['s3'], 'server-side disconnect is attempted too')
})

test('S3 save rejects incomplete credentials before writing anything', async () => {
  const store = tmpStore()
  await assert.rejects(
    () => executeCredentialTool('save_cloud_credentials', { cloudType: 's3', accessKeyId: AK }, store, makeApi(), catalog),
    /accessKeyId, secretAccessKey and bucket are required/
  )
  assert.equal(await store.load('s3'), null)
})
