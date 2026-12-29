import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RemoteDrive } from '../dist/drives/remote.js'
import { DriveError } from '../dist/drives/adapter.js'

// FsProxyClient 桩：按 op 分发响应，可选记录调用参数
function makeDrive(handler, fetchImpl) {
  const calls = []
  const client = {
    fsProxy: async (cloudType, op, opts) => {
      calls.push({ cloudType, op, opts })
      return handler(op, opts)
    },
  }
  return { drive: new RemoteDrive('google', 'Google Drive', client, fetchImpl), calls }
}

test('listFiles proxies to fs list and normalizes the result', async () => {
  const { drive, calls } = makeDrive((op) => {
    assert.equal(op, 'list')
    return {
      status: 200,
      data: {
        files: [{ id: '1', path: '/a.txt', name: 'a.txt', type: 'file', isFolder: false, size: 3, modified: '2026-01-01' }],
        pagination: { total: 1, returned: 1, limit: 50, offset: 0, hasMore: false, nextOffset: null },
      },
      text: '',
    }
  })

  const result = await drive.listFiles('/', 50, 0)
  assert.equal(result.files.length, 1)
  assert.equal(result.files[0].name, 'a.txt')
  assert.equal(result.pagination.hasMore, false)
  assert.equal(calls[0].cloudType, 'google')
  assert.equal(calls[0].opts.query.path, '/')
})

test('searchFiles passes query/limit/offset as query params', async () => {
  const { drive, calls } = makeDrive(() => ({ status: 200, data: { files: [] }, text: '' }))
  await drive.searchFiles('budget', 20, 10)
  assert.equal(calls[0].op, 'search')
  assert.equal(calls[0].opts.query.query, 'budget')
  assert.equal(calls[0].opts.query.limit, '20')
  assert.equal(calls[0].opts.query.offset, '10')
})

test('readFile fetches bytes directly from the vendor (presigned URL), not via server', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('hello direct world', { status: 206 })
  }
  const { drive } = makeDrive((op) => {
    assert.equal(op, 'download')
    return { status: 200, data: { downloadUrl: 'https://vendor/presigned-get', headers: { 'X-Scoped': 'token' } }, text: '' }
  }, fetchImpl)

  const content = await drive.readFile('/a.txt', 5)
  assert.equal(content, 'hello')
  assert.equal(directCalls.length, 1)
  assert.equal(directCalls[0].url, 'https://vendor/presigned-get')
  assert.equal(directCalls[0].init.headers.Range, 'bytes=0-4')
  assert.equal(directCalls[0].init.headers['X-Scoped'], 'token')
})

test('readFile falls back to server relay when vendor cannot issue a direct link', async () => {
  const { drive, calls } = makeDrive((op) => {
    if (op === 'download') return { status: 200, data: {}, text: '' }
    assert.equal(op, 'read')
    return { status: 200, data: { content: 'relayed text' }, text: '' }
  })

  assert.equal(await drive.readFile('/a.txt'), 'relayed text')
  assert.deepEqual(calls.map(c => c.op), ['download', 'read'])
})

test('uploadFile PUTs bytes directly to the presigned URL', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  const { drive, calls } = makeDrive((op, opts) => {
    assert.equal(op, 'upload-url')
    assert.deepEqual(opts.body, { path: '/notes.md', size: 10 })
    return { status: 200, data: { uploadUrl: 'https://vendor/presigned-put', method: 'PUT', headers: { 'X-Scoped': 'token' } }, text: '' }
  }, fetchImpl)

  const ok = await drive.uploadFile('/notes.md', '0123456789')
  assert.equal(ok, true)
  assert.equal(calls[0].op, 'upload-url')
  assert.equal(directCalls.length, 1)
  assert.equal(directCalls[0].url, 'https://vendor/presigned-put')
  assert.equal(directCalls[0].init.method, 'PUT')
  assert.equal(String(directCalls[0].init.body), '0123456789')
  assert.equal(directCalls[0].init.headers['X-Scoped'], 'token')
})

test('uploadFile falls back to server relay when upload-url is not implemented', async () => {
  const { drive, calls } = makeDrive((op, opts) => {
    if (op === 'upload-url') return { status: 501, data: {}, text: '' }
    assert.equal(op, 'write')
    assert.deepEqual(opts.body, { path: '/a.txt', content: 'hi' })
    return { status: 200, data: { success: true }, text: '' }
  })

  const ok = await drive.uploadFile('/a.txt', 'hi')
  assert.equal(ok, true)
  assert.deepEqual(calls.map(c => c.op), ['upload-url', 'write'])
})

test('getDownloadUrl returns the direct URL from the server', async () => {
  const { drive } = makeDrive(() => ({ status: 200, data: { downloadUrl: 'https://x/y' }, text: '' }))
  assert.equal(await drive.getDownloadUrl('/a.txt'), 'https://x/y')
})

test('getDownloadUrl throws when server omits the URL', async () => {
  const { drive } = makeDrive(() => ({ status: 200, data: {}, text: '' }))
  await assert.rejects(() => drive.getDownloadUrl('/a.txt'), /download URL/)
})

test('501 is normalized to a Coming Soon message', async () => {
  const { drive } = makeDrive(() => ({ status: 501, data: { error: 'not implemented' }, text: 'not implemented' }))
  await assert.rejects(() => drive.listFiles('/'), (e) => {
    assert.match(e.message, /Coming Soon/)
    assert.match(e.message, /\/api\/fs\/google/)
    return true
  })
})

test('404 means the path does not exist (not Coming Soon)', async () => {
  const { drive } = makeDrive(() => ({ status: 404, data: { error: 'file not found' }, text: 'file not found' }))
  await assert.rejects(() => drive.listFiles('/nope'), /path not found/)
})

test('401/403 is normalized to a Dashboard hint', async () => {
  const { drive } = makeDrive(() => ({ status: 401, data: {}, text: 'unauthorized' }))
  await assert.rejects(() => drive.listFiles('/'), /Dashboard/)
})

test('APPROVAL_REQUIRED surfaces the approval id and retry guidance', async () => {
  const { drive } = makeDrive(() => ({
    status: 403,
    data: {
      error: 'owner approval is required for this operation',
      code: 'APPROVAL_REQUIRED',
      details: { approvalId: 'ap-123' },
    },
    text: '',
  }))
  await assert.rejects(() => drive.deleteFile('/a.txt'), (e) => {
    assert.equal(e.code, 'APPROVAL_REQUIRED')
    assert.equal(e.serverCode, 'APPROVAL_REQUIRED')
    assert.match(e.message, /owner approval is required/)
    assert.match(e.message, /ap-123/)
    assert.match(e.message, /retry the same call/)
    return true
  })
})

test('429 is normalized to a rate-limit message', async () => {
  const { drive } = makeDrive(() => ({ status: 429, data: {}, text: 'slow down' }))
  await assert.rejects(() => drive.listFiles('/'), /rate limited/)
})

test('network failure is normalized with a reachable-server hint', async () => {
  const client = { fsProxy: async () => { throw new TypeError('fetch failed') } }
  const drive = new RemoteDrive('s3', 'S3 兼容存储', client)
  await assert.rejects(() => drive.listFiles('/'), /cannot reach Uglo gateway/)
})

test('login/isLoggedIn are no-ops (the gateway holds the tokens)', async () => {
  const { drive } = makeDrive(() => ({ status: 200, data: {}, text: '' }))
  await drive.login()
  assert.equal(drive.isLoggedIn(), true)
})

// ---- v1.4.2 传输会话 ----

function makeTicketDrive({ transfer, fetchImpl, legacy, getTransfer }) {
  const calls = []
  const completed = []
  const proofs = []
  const refreshedIds = []
  const client = {
    fsProxy: async (cloudType, op, opts) => {
      calls.push({ op, opts })
      return legacy(op, opts)
    },
    createTransfer: async (input) => {
      calls.push({ transfer: input })
      if (transfer instanceof Error) throw transfer
      return transfer
    },
    completeTransfer: async (id, proof) => {
      completed.push(id)
      proofs.push(proof)
      return { ok: true, size: 1, verified: true }
    },
  }
  if (getTransfer) {
    client.getTransfer = async (id) => {
      refreshedIds.push(id)
      return getTransfer(id)
    }
  }
  return { drive: new RemoteDrive('google', 'Google Drive', client, fetchImpl), calls, completed, proofs, refreshedIds }
}

test('readFile prefers a transfer session over the legacy download endpoint', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('ticket body', { status: 206 })
  }
  const { drive, calls } = makeTicketDrive({
    transfer: { id: 'tr-1', kind: 'ticket', op: 'download', type: 'google', path: '/a.txt', expiresAt: 'x', transfer: { url: 'https://vendor/ticket', headers: { 'X-Scoped': 't' } } },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.readFile('/a.txt', 100), 'ticket body')
  assert.equal(directCalls[0].url, 'https://vendor/ticket')
  assert.equal(directCalls[0].init.headers['X-Scoped'], 't')
  assert.equal(calls.filter(c => c.transfer).length, 1)
  assert.equal(calls[0].transfer.op, 'download')
})

test('uploadFile creates a session, PUTs directly and calls complete', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  const { drive, calls, completed } = makeTicketDrive({
    transfer: { id: 'tr-2', kind: 'ticket', op: 'upload', type: 'google', path: '/a.txt', size: 2, expiresAt: 'x', transfer: { url: 'https://vendor/put', method: 'PUT', headers: { 'X-Scoped': 'u' } } },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.txt', 'hi'), true)
  assert.equal(calls[0].transfer.op, 'upload')
  assert.equal(calls[0].transfer.size, 2)
  assert.equal(directCalls[0].url, 'https://vendor/put')
  assert.equal(directCalls[0].init.method, 'PUT')
  assert.equal(directCalls[0].init.headers['X-Scoped'], 'u')
  assert.deepEqual(completed, ['tr-2'])
})

test('chunked upload sends Content-Range parts to the same session URL', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  const { drive, completed, proofs } = makeTicketDrive({
    transfer: {
      id: 'tr-chunk',
      kind: 'ticket',
      op: 'upload',
      type: 'onedrive',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: { url: 'https://upload.example/session', method: 'PUT', chunkSize: 4, range: true },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', '0123456789'), true)
  assert.equal(directCalls.length, 3)
  assert.deepEqual(
    directCalls.map(c => c.init.headers['Content-Range']),
    ['bytes 0-3/10', 'bytes 4-7/10', 'bytes 8-9/10']
  )
  assert.deepEqual(directCalls.map(c => String(c.init.body)), ['0123', '4567', '89'])
  assert.deepEqual(completed, ['tr-chunk'])
  assert.deepEqual(proofs, [undefined])
})

test('box chunked upload computes per-part digests and commits the manifest', async () => {
  const crypto = await import('node:crypto')
  const content = '0123456789'
  const chunks = ['0123', '4567', '89']
  let part = 0
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    const chunk = String(init.body)
    const offset = part === 0 ? 0 : part === 1 ? 4 : 8
    part += 1
    return new Response(JSON.stringify({
      part: {
        part_id: `p${part}`,
        offset,
        size: chunk.length,
        sha1: crypto.createHash('sha1').update(chunk).digest('base64'),
      },
    }), { status: 200 })
  }
  const { drive, completed, proofs } = makeTicketDrive({
    transfer: {
      id: 'tr-box',
      kind: 'ticket',
      op: 'upload',
      type: 'box',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: {
        url: 'https://upload.box.com/api/2.0/files/upload_sessions/sess-1',
        method: 'PUT',
        headers: { Authorization: 'Bearer box-token' },
        chunkSize: 4,
        range: true,
        digest: 'sha',
        complete: 'box',
      },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', content), true)
  assert.equal(directCalls.length, 3)
  assert.equal(directCalls[0].init.headers.Authorization, 'Bearer box-token')
  for (const [index, call] of directCalls.entries()) {
    assert.equal(call.init.headers.Digest, `sha=${crypto.createHash('sha1').update(chunks[index]).digest('base64')}`)
  }
  assert.deepEqual(completed, ['tr-box'])
  assert.deepEqual(proofs[0].parts.map(p => p.partId), ['p1', 'p2', 'p3'])
  assert.equal(proofs[0].sha1, crypto.createHash('sha1').update(content).digest('base64'))
})

test('aliyun chunked upload puts each part to its own presigned URL', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  const { drive, completed, proofs } = makeTicketDrive({
    transfer: {
      id: 'tr-aliyun',
      kind: 'ticket',
      op: 'upload',
      type: 'aliyun',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: {
        url: 'https://oss.example/part1',
        method: 'PUT',
        parts: [
          { url: 'https://oss.example/part1', size: 4 },
          { url: 'https://oss.example/part2', size: 4 },
          { url: 'https://oss.example/part3', size: 2 },
        ],
        chunkSize: 4,
        complete: 'aliyun',
      },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', '0123456789'), true)
  assert.deepEqual(directCalls.map(c => c.url), [
    'https://oss.example/part1',
    'https://oss.example/part2',
    'https://oss.example/part3',
  ])
  assert.deepEqual(directCalls.map(c => String(c.init.body)), ['0123', '4567', '89'])
  assert.equal(directCalls[0].init.headers['Content-Range'], undefined)
  assert.equal(directCalls[0].init.headers['Content-Type'], undefined)
  assert.deepEqual(completed, ['tr-aliyun'])
  assert.deepEqual(proofs, [undefined])
})

test('uploadFileFromPath streams a local file without loading it whole', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uglo-upload-'))
  const localPath = path.join(dir, 'payload.bin')
  await fs.promises.writeFile(localPath, '0123456789')

  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  try {
    const { drive, completed } = makeTicketDrive({
      transfer: {
        id: 'tr-path',
        kind: 'ticket',
        op: 'upload',
        type: 'onedrive',
        path: '/a.bin',
        size: 10,
        expiresAt: 'x',
        transfer: { url: 'https://upload.example/session', method: 'PUT', chunkSize: 4, range: true },
      },
      fetchImpl,
      legacy: () => { throw new Error('legacy endpoint must not be called') },
    })

    assert.equal(await drive.uploadFileFromPath('/a.bin', localPath), true)
    assert.deepEqual(directCalls.map(c => String(c.init.body)), ['0123', '4567', '89'])
    assert.deepEqual(completed, ['tr-path'])
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true })
  }
})

test('transfer session 404 on an old gateway falls back to legacy download', async () => {
  const fetchImpl = async () => new Response('legacy body', { status: 200 })
  const { drive, calls } = makeTicketDrive({
    transfer: new DriveError({ code: 'NOT_FOUND', message: 'no route', status: 404 }),
    fetchImpl,
    legacy: (op) => {
      assert.equal(op, 'download')
      return { status: 200, data: { downloadUrl: 'https://vendor/legacy' }, text: '' }
    },
  })

  assert.equal(await drive.readFile('/a.txt', 100), 'legacy body')
  assert.deepEqual(calls.map(c => c.transfer ? 'transfer' : c.op), ['transfer', 'download'])
})

test('baidu chunked upload uses partseq params, multipart bodies and block MD5 proof', async () => {
  const crypto = await import('node:crypto')
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return new Response('', { status: 200 })
  }
  const { drive, completed, proofs } = makeTicketDrive({
    transfer: {
      id: 'tr-baidu',
      kind: 'ticket',
      op: 'upload',
      type: 'baidu',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: {
        url: 'https://pan.example/rest/2.0/pcs/superfile2?method=upload&uploadid=u1',
        method: 'POST',
        partParam: 'partseq',
        multipartField: 'file',
        complete: 'baidu',
        chunkSize: 4,
      },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', '0123456789'), true)
  assert.equal(directCalls.length, 3)
  assert.deepEqual(
    directCalls.map(c => new URL(c.url).searchParams.get('partseq')),
    ['0', '1', '2']
  )
  assert.match(directCalls[0].init.headers['Content-Type'], /^multipart\/form-data; boundary=/)
  const body = Buffer.from(directCalls[0].init.body).toString('utf8')
  assert.match(body, /name="file"; filename="blob"/)
  assert.match(body, /\r\n\r\n0123\r\n/)
  assert.deepEqual(
    proofs[0].parts.map(p => p.partId),
    ['0123', '4567', '89'].map(chunk => crypto.createHash('md5').update(chunk).digest('hex'))
  )
  assert.equal(proofs[0].sha1, undefined)
  assert.deepEqual(completed, ['tr-baidu'])
})

test('quark chunked upload collects ETags for the multipart commit', async () => {
  let part = 0
  const fetchImpl = async () => {
    part += 1
    return new Response('', { status: 200, headers: { etag: `"etag-${part}"` } })
  }
  const { drive, proofs } = makeTicketDrive({
    transfer: {
      id: 'tr-quark',
      kind: 'ticket',
      op: 'upload',
      type: 'quark',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: {
        url: 'https://bkt.oss.example/obj?partNumber=1&uploadId=u1',
        method: 'PUT',
        parts: [
          { url: 'https://bkt.oss.example/obj?partNumber=1&uploadId=u1', size: 4 },
          { url: 'https://bkt.oss.example/obj?partNumber=2&uploadId=u1', size: 4 },
          { url: 'https://bkt.oss.example/obj?partNumber=3&uploadId=u1', size: 2 },
        ],
        chunkSize: 4,
        complete: 'quark',
      },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', '0123456789'), true)
  assert.deepEqual(proofs[0].parts.map(p => p.partId), ['etag-1', 'etag-2', 'etag-3'])
})

test('range uploads accept a 308 resume response and keep sending parts', async () => {
  const directCalls = []
  const fetchImpl = async (url, init) => {
    directCalls.push({ url, init })
    return directCalls.length === 1 ? new Response('', { status: 308 }) : new Response('', { status: 200 })
  }
  const { drive, completed } = makeTicketDrive({
    transfer: {
      id: 'tr-308',
      kind: 'ticket',
      op: 'upload',
      type: 'google',
      path: '/a.bin',
      size: 10,
      expiresAt: 'x',
      transfer: { url: 'https://upload.example/session', method: 'PUT', chunkSize: 4, range: true },
    },
    fetchImpl,
    legacy: () => { throw new Error('legacy endpoint must not be called') },
  })

  assert.equal(await drive.uploadFile('/a.bin', '0123456789'), true)
  assert.deepEqual(directCalls.map(c => String(c.init.body)), ['0123', '4567', '89'])
  assert.deepEqual(completed, ['tr-308'])
})

test('uploadFileFromPath resumes across instances from the persisted session and vendor progress', async () => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'uglo-resume-'))
  const localPath = path.join(dir, 'payload.bin')
  await fs.promises.writeFile(localPath, '0123456789')
  const previous = process.env.UGLO_UPLOAD_STATE
  process.env.UGLO_UPLOAD_STATE = path.join(dir, 'uploads.json')

  const ticket = {
    id: 'tr-1',
    kind: 'ticket',
    op: 'upload',
    type: 'onedrive',
    path: '/a.bin',
    size: 10,
    expiresAt: 'x',
    transfer: { url: 'https://upload.example/session', method: 'PUT', chunkSize: 4, range: true },
  }
  try {
    let attempts = 0
    const firstDrive = makeTicketDrive({
      transfer: ticket,
      fetchImpl: async () => {
        attempts += 1
        if (attempts > 1) throw new Error('connection reset')
        return new Response('', { status: 200 })
      },
      legacy: () => { throw new Error('legacy endpoint must not be called') },
    })
    await assert.rejects(() => firstDrive.drive.uploadFileFromPath('/a.bin', localPath), /connection reset/)

    const stateFile = JSON.parse(await fs.promises.readFile(process.env.UGLO_UPLOAD_STATE, 'utf8'))
    assert.equal(Object.keys(stateFile.entries).length, 1)

    const sent = []
    const secondDrive = makeTicketDrive({
      transfer: ticket,
      fetchImpl: async (_url, init) => {
        sent.push(String(init.body))
        return new Response('', { status: 200 })
      },
      legacy: () => { throw new Error('legacy endpoint must not be called') },
      getTransfer: async (id) => {
        assert.equal(id, 'tr-1')
        return {
          ...ticket,
          id: 'tr-2',
          expiresAt: 'y',
          progress: { nextOffset: 4 },
        }
      },
    })

    assert.equal(await secondDrive.drive.uploadFileFromPath('/a.bin', localPath), true)
    assert.deepEqual(sent, ['4567', '89'])
    assert.deepEqual(secondDrive.refreshedIds, ['tr-1'])
    assert.deepEqual(secondDrive.completed, ['tr-2'])
    const cleared = JSON.parse(await fs.promises.readFile(process.env.UGLO_UPLOAD_STATE, 'utf8'))
    assert.deepEqual(cleared.entries, {})
  } finally {
    if (previous === undefined) delete process.env.UGLO_UPLOAD_STATE
    else process.env.UGLO_UPLOAD_STATE = previous
    await fs.promises.rm(dir, { recursive: true, force: true })
  }
})
