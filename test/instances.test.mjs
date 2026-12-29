import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CredentialStore } from '../dist/store.js'
import { DriveRegistry } from '../dist/drives/index.js'
import { storedFromServer, accountFromStored } from '../dist/instances.js'

function tmpStore() {
  return new CredentialStore(fs.mkdtempSync(path.join(os.tmpdir(), 'unidrive-inst-')))
}

function s3Creds(driveId, bucket) {
  return {
    driveId,
    cloudType: 's3',
    displayName: bucket,
    name: bucket,
    config: { bucket },
    s3: { accessKeyId: `AKIA-${bucket}`, secretAccessKey: `secret-${bucket}`, bucket },
  }
}

test('credential store keeps one encrypted file per instance id', async () => {
  const store = tmpStore()
  await store.save('s3', s3Creds('s3-prod', 'prod'))
  await store.save('s3', s3Creds('s3-backup', 'backup'))

  const dir = fs.readdirSync(path.dirname(path.join(store.dir, 'x')))
  assert.deepEqual(dir.filter(f => f.endsWith('.enc')).sort(), ['s3-backup.enc', 's3-prod.enc'])

  const all = await store.loadAll()
  assert.deepEqual(all.map(c => c.driveId).sort(), ['s3-backup', 's3-prod'])

  const meta = await store.list()
  assert.deepEqual(meta.map(m => m.id).sort(), ['s3-backup', 's3-prod'])
  assert.equal(meta.find(m => m.id === 's3-prod').cloudType, 's3')
  assert.equal(meta.find(m => m.id === 's3-prod').bucket, 'prod')

  await store.remove('s3-prod')
  assert.equal(await store.load('s3-prod'), null)
  assert.ok(await store.load('s3-backup'))
})

test('registry resolves by instance id and refuses ambiguous cloudType', () => {
  const registry = new DriveRegistry()
  const prod = { type: 's3' }
  const backup = { type: 's3' }
  registry.addDrive('s3-prod', prod)
  registry.addDrive('s3-backup', backup)

  assert.equal(registry.get('s3-prod'), prod)
  assert.equal(registry.get('s3-backup'), backup)
  assert.throws(() => registry.get('s3'), /2 instances; pass driveId/)

  registry.addDrive('webdav-main', { type: 'webdav' })
  assert.equal(registry.get('webdav').type, 'webdav')
})

test('server instance credentials map to adapter accounts', () => {
  const s3 = storedFromServer({
    drive: {
      id: 'd1',
      cloudType: 's3',
      name: 'S3 · prod',
      config: { bucket: 'prod', region: 'us-east-1', endpoint: 'https://s3.example.com', pathStyle: 'true' },
      authType: 'keys',
      expiresAt: null,
      connectedAt: '2026-12-01T00:00:00.000Z',
    },
    credential: { kind: 'keys', values: { accessKeyId: 'AKIA', secretAccessKey: 'secret' } },
  })
  assert.equal(s3.cloudType, 's3')
  assert.equal(s3.s3.bucket, 'prod')
  assert.equal(s3.s3.pathStyle, true)
  assert.deepEqual(accountFromStored(s3), {
    type: 's3',
    accessKeyId: 'AKIA',
    secretAccessKey: 'secret',
    bucket: 'prod',
    region: 'us-east-1',
    endpoint: 'https://s3.example.com',
    pathStyle: true,
  })

  const dav = storedFromServer({
    drive: {
      id: 'd2',
      cloudType: 'webdav',
      name: 'NAS',
      config: { baseUrl: 'https://dav.example.com/root' },
      authType: 'keys',
      expiresAt: null,
      connectedAt: '2026-12-01T00:00:00.000Z',
    },
    credential: { kind: 'keys', values: { username: 'u', password: 'p' } },
  })
  assert.deepEqual(accountFromStored(dav), {
    type: 'webdav',
    baseUrl: 'https://dav.example.com/root',
    username: 'u',
    password: 'p',
  })

  assert.equal(
    storedFromServer({
      drive: { id: 'd3', cloudType: 'dropbox', name: 'DB', config: {}, authType: 'oauth', expiresAt: null, connectedAt: '' },
      credential: { kind: 'oauth', accessToken: 'at', expiresAt: null },
    }),
    null
  )
})
