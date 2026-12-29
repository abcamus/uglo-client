import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import { copyDriveFileLocal } from '../dist/drives/relay.js'

const PAYLOAD = 'hello from s3\n'

function sourceDrive(overrides = {}) {
  return {
    type: 's3',
    getDownloadUrl: async () => 'https://bucket.example.com/object?sig=1',
    ...overrides,
  }
}

function targetDrive() {
  const uploads = []
  return {
    type: 'webdav',
    uploads,
    uploadFileFromPath: async (remotePath, localPath) => {
      uploads.push({ remotePath, content: fs.readFileSync(localPath, 'utf8') })
      return true
    },
  }
}

test('relay downloads via presigned URL and uploads from a temp file', async () => {
  const target = targetDrive()
  const seen = []
  const fakeFetch = async url => {
    seen.push(String(url))
    return new Response(PAYLOAD, { status: 200 })
  }

  const result = await copyDriveFileLocal(
    sourceDrive(),
    '/reports/a.txt',
    target,
    '/archive/a.txt',
    { fetch: fakeFetch }
  )

  assert.equal(result.bytes, Buffer.byteLength(PAYLOAD))
  assert.deepEqual(seen, ['https://bucket.example.com/object?sig=1'])
  assert.equal(target.uploads.length, 1)
  assert.equal(target.uploads[0].remotePath, '/archive/a.txt')
  assert.equal(target.uploads[0].content, PAYLOAD)
})

test('relay prefers downloadToFile for providers without presigned GET', async () => {
  const target = targetDrive()
  let fetchCalls = 0
  const source = sourceDrive({
    type: 'webdav',
    getDownloadUrl: async () => {
      throw new Error('should not be called')
    },
    downloadToFile: async (_remotePath, localPath) => {
      fs.writeFileSync(localPath, PAYLOAD)
      return Buffer.byteLength(PAYLOAD)
    },
  })

  const result = await copyDriveFileLocal(source, '/a.txt', target, '/b.txt', {
    fetch: async () => {
      fetchCalls++
      return new Response('unexpected')
    },
  })

  assert.equal(result.bytes, Buffer.byteLength(PAYLOAD))
  assert.equal(fetchCalls, 0)
  assert.equal(target.uploads[0].content, PAYLOAD)
})

test('relay cleans up the temp file after a failed upload', async () => {
  const tmpBefore = new Set(fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('uglo-copy-')))
  const target = {
    type: 'webdav',
    uploadFileFromPath: async () => {
      throw new Error('upload failed')
    },
  }

  await assert.rejects(
    copyDriveFileLocal(sourceDrive(), '/a.txt', target, '/b.txt', {
      fetch: async () => new Response(PAYLOAD, { status: 200 }),
    }),
    /upload failed/
  )

  const leaked = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('uglo-copy-') && !tmpBefore.has(n))
  assert.deepEqual(leaked, [])
})

test('relay rejects targets without uploadFileFromPath', async () => {
  await assert.rejects(
    copyDriveFileLocal(sourceDrive(), '/a.txt', { type: 'webdav' }, '/b.txt'),
    err => err.code === 'NOT_SUPPORTED'
  )
})

test('relay surfaces download failures with the provider error code', async () => {
  await assert.rejects(
    copyDriveFileLocal(sourceDrive(), '/a.txt', targetDrive(), '/b.txt', {
      fetch: async () => new Response('denied', { status: 403 }),
    }),
    err => err.code === 'PERMISSION_DENIED' || err.code === 'PROVIDER_ERROR'
  )
})
