import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DriveCatalog } from '../dist/catalog.js'

const WAIT = 200

// 每个用例独立实例，避免 TTL 缓存串扰
function makeCatalog(getDriveTypes) {
  return new DriveCatalog({ getDriveTypes })
}

const SERVER_DRIVES = {
  drives: [
    { type: 'Google', displayName: 'Google Drive', authType: 'oauth', status: 'coming_soon' },
    { type: 'S3', displayName: 'S3 兼容存储', authType: 'keys', status: 'live' },
    { type: 'onedrive', displayName: 'OneDrive', authType: 'oauth' },
  ],
}

test('server catalog is authoritative and unioned with local keys adapters', async () => {
  const catalog = makeCatalog(async () => SERVER_DRIVES)
  const entries = await catalog.types(WAIT)

  const types = entries.map(e => e.type)
  assert.ok(types.includes('google'), 'google from server')
  assert.ok(types.includes('s3'), 's3 from server')
  for (const local of ['s3', 'webdav']) {
    assert.ok(types.includes(local), `local keys type ${local} is available offline`)
  }
  assert.equal(new Set(types).size, types.length, 'no duplicates after union')

  const google = entries.find(e => e.type === 'google')
  assert.equal(google.source, 'server')
  assert.equal(google.displayName, 'Google Drive')
  assert.equal(google.status, 'coming_soon', 'server status is surfaced')

  const onedrive = entries.find(e => e.type === 'onedrive')
  assert.equal(onedrive.source, 'server', 'server metadata wins over local on union')
  assert.equal(onedrive.status, 'live', 'missing status defaults to live')

  const webdav = entries.find(e => e.type === 'webdav')
  assert.equal(webdav.source, 'local')
  assert.equal(webdav.status, 'live')
})

test('availability flags and status aliases normalize to live/coming_soon/unsupported', async () => {
  const catalog = makeCatalog(async () => ({
    drives: [
      { type: 'a', displayName: 'A', authType: 'oauth', available: false },
      { type: 'b', displayName: 'B', authType: 'oauth', status: 'beta' },
      { type: 'c', displayName: 'C', authType: 'oauth', status: 'disabled' },
      { type: 'd', displayName: 'D', authType: 'oauth', status: 'GA' },
    ],
  }))
  const byType = Object.fromEntries((await catalog.types(WAIT)).map(e => [e.type, e.status]))
  assert.equal(byType.a, 'coming_soon')
  assert.equal(byType.b, 'coming_soon')
  assert.equal(byType.c, 'unsupported')
  assert.equal(byType.d, 'live')
  assert.equal(byType.webdav, 'live', 'local keys types are live')
})

test('falls back to local keys adapters when server fetch fails', async () => {
  const catalog = makeCatalog(async () => { throw new Error('connect ECONNREFUSED') })
  const entries = await catalog.types(WAIT)

  assert.deepEqual(entries.map(e => e.type).sort(), ['s3', 'webdav'])
  assert.ok(entries.every(e => e.source === 'local'))
  assert.equal(catalog.hasServerCatalog(), false)
})

test('empty drive-types response also falls back to local keys types', async () => {
  const catalog = makeCatalog(async () => ({ drives: [] }))
  const entries = await catalog.types(WAIT)
  assert.equal(entries.length, 2)
  assert.equal(catalog.hasServerCatalog(), false)
})

test('hasServerCatalog reports whether the gateway catalog loaded', async () => {
  const online = makeCatalog(async () => SERVER_DRIVES)
  await online.types(WAIT)
  assert.equal(online.hasServerCatalog(), true)

  const offline = makeCatalog(async () => { throw new Error('offline') })
  await offline.types(WAIT)
  assert.equal(offline.hasServerCatalog(), false)
})

test('display names come from the server catalog', async () => {
  const catalog = makeCatalog(async () => SERVER_DRIVES)
  assert.equal(await catalog.displayName('google', WAIT), 'Google Drive')
  assert.equal(await catalog.displayName('s3', WAIT), 'S3 兼容存储')
})

test('normalizes alternative server shapes (array body, cloudType key)', async () => {
  const catalog = makeCatalog(async () => [
    { cloudType: 'dropbox', name: 'Dropbox', authType: 'oauth' },
  ])
  const entries = await catalog.types(WAIT)
  const dropbox = entries.find(e => e.type === 'dropbox')
  assert.equal(dropbox.displayName, 'Dropbox')
  assert.equal(dropbox.authType, 'oauth')
  assert.equal(dropbox.source, 'server')
})
