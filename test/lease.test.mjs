import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DriveRegistry } from '../dist/drives/index.js'
import { S3Drive } from '../dist/drives/s3.js'
import { WebDavDrive } from '../dist/drives/webdav.js'
import { RemoteDrive } from '../dist/drives/remote.js'
import { executeDataTool } from '../dist/tools/files.js'

const noStore = { load: async () => null }
const noCatalog = { hasServerCatalog: () => false, find: async () => null, types: async () => [] }

function localS3(registry) {
  const drive = new S3Drive({
    type: 's3',
    accessKeyId: 'AKIA-TEST',
    secretAccessKey: 'secret-test',
    bucket: 'my-bucket',
    region: 'us-east-1',
  })
  registry.addDrive('s3', drive)
  return drive
}

function parse(res) {
  assert.notEqual(res.isError, true, res.content?.[0]?.text)
  return JSON.parse(res.content[0].text)
}

test('local S3 download lease presigns a 60-second GET URL', async () => {
  const registry = new DriveRegistry()
  localS3(registry)

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 's3', operation: 'download', path: '/docs/a.txt' },
    registry,
    noStore,
    {},
    noCatalog,
  )
  const lease = parse(res)

  assert.match(lease.leaseId, /^ls_local_/)
  assert.equal(lease.method, 'GET')
  assert.equal(lease.operation, 'download')
  assert.equal(lease.ttlSeconds, 60)
  assert.equal(lease.singleUse, true)
  assert.equal(lease.cloudType, 's3')
  assert.match(lease.url, /X-Amz-Expires=60/)
  assert.match(lease.url, /docs\/a\.txt/)
  assert.ok(Math.abs(new Date(lease.expiresAt).getTime() - (Date.now() + 60_000)) < 5_000)
})

test('local S3 upload lease presigns a PUT URL with an octet-stream header', async () => {
  const registry = new DriveRegistry()
  localS3(registry)

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 's3', operation: 'upload', path: '/inbox/b.bin', size: 1024 },
    registry,
    noStore,
    {},
    noCatalog,
  )
  const lease = parse(res)

  assert.equal(lease.method, 'PUT')
  assert.equal(lease.operation, 'upload')
  assert.deepEqual(lease.headers, { 'Content-Type': 'application/octet-stream' })
  assert.match(lease.url, /X-Amz-Expires=60/)
})

test('WebDAV has no lease capability and stays client-direct', async () => {
  const registry = new DriveRegistry()
  registry.addDrive('webdav', new WebDavDrive({ baseUrl: 'https://dav.example.com', username: 'u', password: 'p' }))

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 'webdav', operation: 'download', path: '/a.txt' },
    registry,
    noStore,
    {},
    noCatalog,
  )

  assert.equal(res.isError, true)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.code, 'NOT_SUPPORTED')
  assert.match(payload.error, /WebDAV stays client-direct/)
})

test('gateway-managed drive uses POST /api/leases through the api client', async () => {
  const calls = []
  const apiClient = {
    requestLease: async (input) => {
      calls.push(input)
      return { leaseId: 'ls_gateway', url: 'https://s3.example.com/presigned', method: 'GET', ttlSeconds: 60 }
    },
  }
  const registry = new DriveRegistry()
  registry.addDrive('s3-drive-1', new RemoteDrive('s3', 'S3', apiClient))

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 's3', driveId: 's3-drive-1', operation: 'upload', path: '/out/c.bin', size: 2048 },
    registry,
    noStore,
    apiClient,
    noCatalog,
  )
  const lease = parse(res)

  assert.equal(lease.leaseId, 'ls_gateway')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { cloudType: 's3', driveId: 's3-drive-1', operation: 'upload', path: '/out/c.bin', size: 2048 })
})

test('unregistered S3 falls back to the gateway lease endpoint', async () => {
  const calls = []
  const apiClient = {
    requestLease: async (input) => {
      calls.push(input)
      return { leaseId: 'ls_gateway', url: 'https://s3.example.com/x', method: 'GET', ttlSeconds: 60 }
    },
  }

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 's3', operation: 'download', path: '/a.txt' },
    new DriveRegistry(),
    noStore,
    apiClient,
    noCatalog,
  )
  const lease = parse(res)

  assert.equal(lease.leaseId, 'ls_gateway')
  assert.deepEqual(calls[0], { cloudType: 's3', operation: 'download', path: '/a.txt' })
})

test('invalid operation is rejected before any vendor call', async () => {
  const registry = new DriveRegistry()
  localS3(registry)

  const res = await executeDataTool(
    'request_cloud_lease',
    { cloudType: 's3', operation: 'delete', path: '/a.txt' },
    registry,
    noStore,
    {},
    noCatalog,
  )

  assert.equal(res.isError, true)
  const payload = JSON.parse(res.content[0].text)
  assert.equal(payload.code, 'INVALID_ARGUMENT')
})
