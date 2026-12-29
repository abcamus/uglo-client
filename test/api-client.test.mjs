import { test } from 'node:test'
import assert from 'node:assert/strict'
import { UgloApiClient } from '../dist/api-client.js'
import { DriveError } from '../dist/drives/adapter.js'

function withFetch(impl, fn) {
  const original = globalThis.fetch
  globalThis.fetch = impl
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = original })
}

test('non-2xx responses throw a DriveError with status and server code', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 'AUTH_EXPIRED', error: 'token expired' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    }),
    async () => {
      const client = new UgloApiClient('https://auth.invalid', 'sk-xxx')
      await assert.rejects(() => client.getDriveTypes(), (e) => {
        assert.ok(e instanceof DriveError)
        assert.equal(e.code, 'AUTH_REQUIRED')
        assert.equal(e.serverCode, 'AUTH_EXPIRED')
        assert.equal(e.status, 401)
        assert.equal(e.retriable, false)
        assert.match(e.message, /Uglo API error \(401\)/)
        return true
      })
    }
  )
})

test('429 keeps Retry-After as retryAfterMs', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 'RATE_LIMITED', error: 'slow down' }), {
      status: 429,
      headers: { 'Retry-After': '3' },
    }),
    async () => {
      const client = new UgloApiClient('https://auth.invalid', 'sk-xxx')
      await assert.rejects(() => client.getDriveTypes(), (e) => {
        assert.equal(e.code, 'RATE_LIMITED')
        assert.equal(e.retriable, true)
        assert.equal(e.retryAfterMs, 3000)
        return true
      })
    }
  )
})

test('PROVIDER_UNAVAILABLE is retriable even with a non-5xx status', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ code: 'PROVIDER_UNAVAILABLE', error: 'vendor down' }), { status: 503 }),
    async () => {
      const client = new UgloApiClient('https://auth.invalid', 'sk-xxx')
      await assert.rejects(() => client.getDriveTypes(), (e) => {
        assert.equal(e.code, 'PROVIDER_ERROR')
        assert.equal(e.retriable, true)
        return true
      })
    }
  )
})

test('network failures are normalized to NETWORK', async () => {
  await withFetch(
    async () => { throw new TypeError('fetch failed') },
    async () => {
      const client = new UgloApiClient('https://auth.invalid', 'sk-xxx')
      await assert.rejects(() => client.getDriveTypes(), (e) => {
        assert.ok(e instanceof DriveError)
        assert.equal(e.code, 'NETWORK')
        assert.equal(e.retriable, true)
        return true
      })
    }
  )
})

test('2xx responses return parsed JSON', async () => {
  await withFetch(
    async () => new Response(JSON.stringify({ drives: [{ type: 's3', displayName: 'S3', authType: 'keys' }] }), { status: 200 }),
    async () => {
      const client = new UgloApiClient('https://auth.invalid', 'sk-xxx')
      const res = await client.getDriveTypes()
      assert.equal(res.drives[0].type, 's3')
    }
  )
})

test('readNamespaceFile sends the uglo uri and optional maxLength', async () => {
  let requested = ''
  await withFetch(
    async (url) => {
      requested = String(url)
      return new Response(
        JSON.stringify({ uri: 'uglo://drv_1/a.txt', driveId: 'drv_1', cloudType: 'google', path: '/a.txt', content: 'hi' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    },
    async () => {
      const client = new UgloApiClient('https://api.test', 'sk-xxx')
      const res = await client.readNamespaceFile('uglo://drv_1/a.txt', 1024)
      assert.equal(res.content, 'hi')
      const parsed = new URL(requested)
      assert.equal(parsed.pathname, '/api/namespace/read')
      assert.equal(parsed.searchParams.get('uri'), 'uglo://drv_1/a.txt')
      assert.equal(parsed.searchParams.get('maxLength'), '1024')
    }
  )
})

test('getUploadStrategy sends driveId and size and returns the negotiated view', async () => {
  let requested = ''
  await withFetch(
    async (url) => {
      requested = String(url)
      return new Response(
        JSON.stringify({
          cloudType: 'onedrive',
          driveId: 'drv_1',
          strategy: 'transfer-session',
          chunked: true,
          endpoints: { create: '/api/transfers', complete: '/api/transfers/{id}/complete' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    },
    async () => {
      const client = new UgloApiClient('https://api.test', 'sk-xxx')
      const res = await client.getUploadStrategy({ cloudType: 'onedrive', driveId: 'drv_1', size: 42 })
      assert.equal(res.strategy, 'transfer-session')
      const parsed = new URL(requested)
      assert.equal(parsed.pathname, '/api/upload-strategy')
      assert.equal(parsed.searchParams.get('cloudType'), 'onedrive')
      assert.equal(parsed.searchParams.get('driveId'), 'drv_1')
      assert.equal(parsed.searchParams.get('size'), '42')
    }
  )
})

test('requestLease posts the scoped request to /api/leases', async () => {
  let captured
  await withFetch(
    async (url, init) => {
      captured = { url: String(url), init }
      return new Response(
        JSON.stringify({ leaseId: 'ls_1', method: 'GET', url: 'https://s3.test/x', ttlSeconds: 60 }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    },
    async () => {
      const client = new UgloApiClient('https://api.test', 'sk-xxx')
      const lease = await client.requestLease({ cloudType: 's3', operation: 'download', path: '/a.txt' })
      assert.equal(lease.leaseId, 'ls_1')
    }
  )
  assert.equal(captured.url, 'https://api.test/api/leases')
  assert.equal(captured.init.method, 'POST')
  assert.deepEqual(JSON.parse(captured.init.body), { cloudType: 's3', operation: 'download', path: '/a.txt' })
})
