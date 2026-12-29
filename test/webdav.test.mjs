import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebDavDrive } from '../dist/drives/webdav.js'

function multistatus(entries) {
  const body = entries
    .map(e => {
      const type = e.folder ? '<d:resourcetype><d:collection/></d:resourcetype>' : '<d:resourcetype/>'
      const size = e.size === undefined ? '' : `<d:getcontentlength>${e.size}</d:getcontentlength>`
      const modified = e.modified ? `<d:getlastmodified>${e.modified}</d:getlastmodified>` : ''
      const display = e.display ? `<d:displayname>${e.display}</d:displayname>` : '<d:displayname/>'
      return `<d:response><d:href>${e.href}</d:href><d:propstat><d:prop>${display}${type}${size}${modified}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
    })
    .join('')
  return `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`
}

function makeDrive(handler) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers })
    return handler(String(url), init)
  }
  const drive = new WebDavDrive(
    { type: 'webdav', baseUrl: 'https://dav.example.com/dav', username: 'alice', password: 'p@ss' },
    fetchImpl
  )
  return { drive, calls }
}

test('webdav lists directories with Basic auth and parses multistatus', async () => {
  const { drive, calls } = makeDrive((url, init) => {
    if (init.method === 'PROPFIND' && /\/dav\/docs\/?$/.test(url)) {
      return new Response(
        multistatus([
          { href: '/dav/docs/', folder: true },
          { href: '/dav/docs/sub/', folder: true },
          { href: '/dav/docs/a%20b.txt', folder: false, size: 5, modified: 'Mon, 01 Dec 2026 00:00:00 GMT' },
        ]),
        { status: 207 }
      )
    }
    return new Response(multistatus([{ href: '/dav/', folder: true }]), { status: 207 })
  })

  await drive.login()
  const res = await drive.listFiles('/docs', 10, 0)

  assert.deepEqual(res.files.map(f => f.name), ['sub', 'a b.txt'])
  assert.equal(res.files[0].isFolder, true)
  assert.equal(res.files[1].size, 5)
  assert.equal(res.files[1].path, '/docs/a b.txt')

  const propfind = calls.find(c => c.method === 'PROPFIND' && /\/dav\/docs\/?$/.test(c.url))
  assert.equal(propfind.headers.Depth, '1')
  assert.equal(propfind.headers.Authorization, 'Basic ' + Buffer.from('alice:p@ss').toString('base64'))
})

test('webdav read/upload/mkcol/move/delete map to DAV verbs', async () => {
  const { drive, calls } = makeDrive((url, init) => {
    if (init.method === 'PROPFIND') return new Response(multistatus([{ href: '/dav/', folder: true }]), { status: 207 })
    if (init.method === 'GET') {
      assert.equal(init.headers.Range, 'bytes=0-4')
      return new Response('hello world', { status: 200 })
    }
    if (init.method === 'MKCOL') return new Response('', { status: 201 })
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    return new Response('', { status: 201 })
  })

  await drive.login()
  assert.equal(await drive.readFile('/docs/a b.txt', 5), 'hello')

  await drive.uploadFile('/docs/new.txt', 'data')
  const put = calls.find(c => c.method === 'PUT')
  assert.equal(put.url, 'https://dav.example.com/dav/docs/new.txt')
  assert.equal(put.headers['Content-Type'], 'text/plain; charset=utf-8')

  await drive.createFolder('/docs/sub')
  assert.ok(calls.some(c => c.method === 'MKCOL'))

  await drive.moveFile('/docs/a.txt', '/docs/b.txt')
  const move = calls.find(c => c.method === 'MOVE')
  assert.equal(move.url, 'https://dav.example.com/dav/docs/a.txt')
  assert.equal(move.headers.Destination, 'https://dav.example.com/dav/docs/b.txt')
  assert.equal(move.headers.Overwrite, 'F')

  await drive.deleteFile('/docs/b.txt')
  assert.ok(calls.some(c => c.method === 'DELETE'))
})

test('webdav maps auth failures to AUTH_REQUIRED and 404 to NOT_FOUND', async () => {
  const { drive } = makeDrive((url, init) => {
    if (init.method === 'PROPFIND') return new Response('unauthorized', { status: 401 })
    return new Response('missing', { status: 404 })
  })

  await assert.rejects(() => drive.login(), (e) => e.code === 'AUTH_REQUIRED')

  const { drive: missing } = makeDrive((url, init) => {
    if (init.method === 'PROPFIND') return new Response(multistatus([{ href: '/dav/', folder: true }]), { status: 207 })
    return new Response('missing', { status: 404 })
  })
  await missing.login()
  await assert.rejects(() => missing.readFile('/nope.txt'), (e) => e.code === 'NOT_FOUND')
})

test('webdav download links are explicitly unsupported', async () => {
  const { drive } = makeDrive(() => new Response('', { status: 207 }))
  await assert.rejects(() => drive.getDownloadUrl('/a.txt'), (e) => e.code === 'NOT_SUPPORTED')
})

test('webdav streams downloads to a local file for client-side relay', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { drive, calls } = makeDrive((url, init) => {
    if (init.method === 'GET') return new Response('relay payload', { status: 200 })
    return new Response('', { status: 207 })
  })
  const local = path.join(os.tmpdir(), `uglo-webdav-download-${process.pid}.txt`)
  try {
    const bytes = await drive.downloadToFile('/docs/a.txt', local)
    assert.equal(bytes, Buffer.byteLength('relay payload'))
    assert.equal(fs.readFileSync(local, 'utf8'), 'relay payload')
    assert.ok(calls.some(c => c.method === 'GET' && c.url === 'https://dav.example.com/dav/docs/a.txt'))
  } finally {
    fs.rmSync(local, { force: true })
  }
})
