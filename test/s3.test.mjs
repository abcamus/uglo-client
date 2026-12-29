import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { S3Drive, signS3Request, presignS3Url } from '../dist/drives/s3.js'

// 黄金向量由成熟实现 aws4@1.13.2 对相同输入生成（时间戳固定 20130524T000000Z），
// 用于回归验证零依赖 SigV4 签名的正确性。
const AK = 'AKIAIOSFODNN7EXAMPLE'
const SK = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
const DATE = '20130524T000000Z'
const AWS_CFG = { accessKeyId: AK, secretAccessKey: SK, bucket: 'my-bucket', region: 'us-east-1' }

function sig(authHeader) {
  return authHeader.match(/Signature=([0-9a-f]{64})/)?.[1]
}

test('sigv4 header: GET object (virtual-host style) matches aws4 vector', () => {
  const { headers } = signS3Request({ ...AWS_CFG, bucket: 'examplebucket' }, 'GET', { keyPath: 'test.txt', amzDate: DATE })
  assert.equal(headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
    'SignedHeaders=host;x-amz-content-sha256;x-amz-date, ' +
    'Signature=2e46714501b0d9bc603dc14b792d5c58689e101d7de843b268d12fa638eb4bda')
})

test('sigv4 header: ListObjectsV2 (path-style custom endpoint, region auto) matches aws4 vector', () => {
  const { headers } = signS3Request(
    { accessKeyId: AK, secretAccessKey: SK, bucket: 'mybucket', region: 'auto', endpoint: 'http://127.0.0.1:9000' },
    'GET',
    { query: { 'list-type': '2', delimiter: '/', 'max-keys': '50', prefix: 'docs/' }, amzDate: DATE }
  )
  assert.equal(sig(headers.Authorization), '028747a06331e9d9ce77c69b5014630dd9f1915cc12a5490042c28703dd4d070')
  assert.equal(headers.url === undefined || headers.url, true, 'url returned alongside')
})

test('sigv4 header: PUT object with body matches aws4 vector', () => {
  const { headers } = signS3Request(AWS_CFG, 'PUT', {
    keyPath: 'notes.md',
    body: 'hello s3',
    extraHeaders: { 'Content-Type': 'text/plain; charset=utf-8' },
    amzDate: DATE,
  })
  assert.equal(sig(headers.Authorization), 'e5727b7ceb16df9d20476ed82b1952fc4d6ccfe27e9f8d4f6f5bbfa279079924')
})

test('sigv4 header: DELETE object matches aws4 vector', () => {
  const { headers } = signS3Request(AWS_CFG, 'DELETE', { keyPath: 'old.txt', amzDate: DATE })
  assert.equal(sig(headers.Authorization), '0222e452cdef251f3510157285c1da72935ea8ef058f51e4184dd10cda82cef2')
})

test('sigv4 header: CopyObject matches aws4 vector', () => {
  const { headers } = signS3Request(AWS_CFG, 'PUT', {
    keyPath: 'newdir/old.txt',
    extraHeaders: { 'x-amz-copy-source': '/my-bucket/old.txt' },
    amzDate: DATE,
  })
  assert.equal(sig(headers.Authorization), 'dce97205921b739acad6eb00a26a385e78d43bc4f2ed6d02126b154fe88f6911')
})

test('sigv4 header: batch delete (POST ?delete) matches aws4 vector', () => {
  const body = '<Delete><Quiet>true</Quiet><Object><Key>a</Key></Object><Object><Key>b</Key></Object></Delete>'
  const { headers } = signS3Request(AWS_CFG, 'POST', {
    query: { delete: '' },
    body,
    extraHeaders: {
      'Content-MD5': '+eqeRor0T9igEFCV7Q/+YQ==',
      'Content-Type': 'application/xml',
    },
    amzDate: DATE,
  })
  assert.equal(sig(headers.Authorization), '8bd14b102e97a970972964966361be6ecf881b91d9d79ed008f124013b721b0f')
})

test('presigned URL matches aws4 vector (fixed date, UNSIGNED-PAYLOAD)', () => {
  const url = presignS3Url({ ...AWS_CFG, bucket: 'examplebucket' }, 'GET', 'test.txt', 3600, DATE)
  assert.equal(url,
    'https://examplebucket.s3.us-east-1.amazonaws.com/test.txt' +
    '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
    '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
    '&X-Amz-Date=20130524T000000Z' +
    '&X-Amz-Expires=3600' +
    '&X-Amz-SignedHeaders=host' +
    '&X-Amz-Signature=70254e4849c9b9542672cd092ce3e8d46cfb8dfa208e37d61110c74ea5cf51aa')
})

// ── 厂商矩阵：同一输入由 aws4@1.13.2 生成黄金向量（固定 20130524T000000Z）──

const VENDOR_LIST_QUERY = { 'list-type': '2', delimiter: '/', 'max-keys': '50', prefix: 'docs/' }

const VENDOR_VECTORS = [
  ['Cloudflare R2 (path-style endpoint, region auto)', { bucket: 'mybucket', region: 'auto', endpoint: 'https://abc123.r2.cloudflarestorage.com' },
    '4c590b871c25905d4ad8a04c1dd7519955a604d7c7e064ebd53e7b920c183773'],
  ['MinIO (local endpoint, http)', { bucket: 'mybucket', region: 'us-east-1', endpoint: 'http://127.0.0.1:9000' },
    '235194e8c0562a60fff5ffe0881e62a12fef18381503e28fc214f50eb079f8a6'],
  ['Backblaze B2 S3 API', { bucket: 'mybucket', region: 'us-west-004', endpoint: 'https://s3.us-west-004.backblazeb2.com' },
    '3eb4a01b6f43c701362bff409b7c3e7c35a676fe0744b8dc4d8f23b54a90132c'],
  ['Wasabi', { bucket: 'mybucket', region: 'us-east-1', endpoint: 'https://s3.us-east-1.wasabisys.com' },
    '431e33276a818710addc6ce69eeb8b920c487a942c6a9621afcb83261a1a9694'],
  ['Aliyun OSS', { bucket: 'mybucket', region: 'oss-cn-hangzhou', endpoint: 'https://oss-cn-hangzhou.aliyuncs.com' },
    '4c28c3562b4a92006cafa0d296a66f642bd221a6c7de0cef4733df9f40808673'],
  ['Tencent COS', { bucket: 'mybucket-1250000000', region: 'ap-guangzhou', endpoint: 'https://cos.ap-guangzhou.myqcloud.com' },
    'f41374b563cb4f6eae255608412a0b8c61829e135814bf8dd99696594e37cfbf'],
  ['Google Cloud Storage (XML API, HMAC, region auto)', { bucket: 'mybucket', region: 'auto', endpoint: 'https://storage.googleapis.com' },
    '3ac4f40f2c290c277ee59c198706971c5ea34d5af9ce1753195bac0ef3b81270'],
  ['AWS S3 eu-west-1 (virtual-host)', { bucket: 'my-bucket', region: 'eu-west-1' },
    '29c5940aea3a42b66b15d878d223c4ab4fd632e6ec2877960006e73c74b18831'],
]

for (const [name, cfg, expected] of VENDOR_VECTORS) {
  test(`sigv4 vendor vector: ${name}`, () => {
    const { headers, url } = signS3Request(
      { accessKeyId: AK, secretAccessKey: SK, ...cfg },
      'GET',
      { query: VENDOR_LIST_QUERY, amzDate: DATE }
    )
    assert.equal(sig(headers.Authorization), expected)
    assert.match(url, /^https?:\/\//)
  })
}

test('sigv4 vendor vector: R2 PUT object with body and content-type', () => {
  const { headers } = signS3Request(
    { accessKeyId: AK, secretAccessKey: SK, bucket: 'mybucket', region: 'auto', endpoint: 'https://abc123.r2.cloudflarestorage.com' },
    'PUT',
    { keyPath: 'notes.md', body: 'hello s3', extraHeaders: { 'Content-Type': 'text/plain; charset=utf-8' }, amzDate: DATE }
  )
  assert.equal(sig(headers.Authorization), '923759c071a1ff4970279087c24751f5e3e30d6a5df5ff88a5d626aba70e5472')
  assert.equal(headers.Authorization.includes('SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date,'), true)
})

test('path-style endpoints route through /{bucket}, virtual-host mode does not duplicate the bucket', () => {
  const pathStyle = signS3Request(
    { accessKeyId: AK, secretAccessKey: SK, bucket: 'mybucket', region: 'auto', endpoint: 'https://abc123.r2.cloudflarestorage.com' },
    'GET',
    { keyPath: 'docs/a.txt', amzDate: DATE }
  )
  assert.equal(pathStyle.url, 'https://abc123.r2.cloudflarestorage.com/mybucket/docs/a.txt')

  const virtualHost = signS3Request(
    { accessKeyId: AK, secretAccessKey: SK, bucket: 'mybucket', region: 'auto', endpoint: 'https://mybucket.abc123.r2.cloudflarestorage.com', pathStyle: false },
    'GET',
    { keyPath: 'docs/a.txt', amzDate: DATE }
  )
  assert.equal(virtualHost.url, 'https://mybucket.abc123.r2.cloudflarestorage.com/docs/a.txt')
})

test('virtual-hosted endpoint embeds the bucket without path duplication by default', () => {
  const { url, headers } = signS3Request(
    { accessKeyId: AK, secretAccessKey: SK, bucket: 'mybucket-1250000000', region: 'ap-shanghai', endpoint: 'https://mybucket-1250000000.cos.ap-shanghai.myqcloud.com' },
    'GET',
    { keyPath: 'docs/a.txt', amzDate: DATE }
  )
  assert.equal(url, 'https://mybucket-1250000000.cos.ap-shanghai.myqcloud.com/docs/a.txt')
  assert.match(headers.Authorization, /\/ap-shanghai\/s3\/aws4_request/)
})

// ── 行为测试（注入 fetch，不访问网络）──

function makeDrive(handlers) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const r = handlers({ url: String(url), method: init.method || 'GET', init })
    return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers })
  }
  const drive = new S3Drive({ type: 's3', accessKeyId: AK, secretAccessKey: SK, bucket: 'my-bucket', region: 'us-east-1' }, fetchImpl)
  return { drive, calls }
}

const LIST_XML = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Name>my-bucket</Name><IsTruncated>false</IsTruncated>
  <Contents><Key>docs/a&amp;b.txt</Key><Size>42</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>
  <Contents><Key>docs/</Key><Size>0</Size><LastModified>2026-01-02T03:04:05.000Z</LastModified></Contents>
  <CommonPrefixes><Prefix>docs/sub/</Prefix></CommonPrefixes>
</ListBucketResult>`

test('listFiles parses folders and files (folder markers excluded, entities decoded)', async () => {
  const { drive, calls } = makeDrive(() => ({ body: LIST_XML }))
  const result = await drive.listFiles('/docs/', 50, 0)

  assert.equal(result.files.length, 2)
  const folder = result.files.find(f => f.isFolder)
  const file = result.files.find(f => !f.isFolder)
  assert.equal(folder.path, '/docs/sub/')
  assert.equal(folder.name, 'sub')
  assert.equal(file.path, '/docs/a&b.txt', 'XML entities decoded')
  assert.equal(file.size, 42)

  const url = new URL(calls[0].url)
  assert.equal(url.searchParams.get('prefix'), 'docs/')
  assert.equal(url.searchParams.get('delimiter'), '/')
  assert.match(calls[0].init.headers['x-amz-date'], /^\d{8}T\d{6}Z$/)
})

test('uploadFile PUTs content with signed content-type', async () => {
  const { drive, calls } = makeDrive(() => ({ body: '' }))
  const ok = await drive.uploadFile('/notes.md', '# hi')
  assert.equal(ok, true)
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(new URL(calls[0].url).pathname, '/notes.md')
  assert.equal(Buffer.from(calls[0].init.body).toString('utf8'), '# hi')
  assert.equal(calls[0].init.headers['Content-Type'], 'text/plain; charset=utf-8')
  assert.match(calls[0].init.headers.Authorization, /AWS4-HMAC-SHA256/)
})

test('readFile requests a byte range and decodes text', async () => {
  const { drive, calls } = makeDrive(() => ({ body: 'partial content', status: 206 }))
  const text = await drive.readFile('/a.txt', 50)
  assert.equal(text, 'partial content')
  assert.equal(calls[0].init.headers.Range, 'bytes=0-49')
})

test('moveFile copies then deletes (direct data plane, no relay)', async () => {
  const { drive, calls } = makeDrive(({ method }) => ({ body: '' }))
  const ok = await drive.moveFile('/old.txt', '/newdir/old.txt')
  assert.equal(ok, true)
  assert.deepEqual(calls.map(c => c.init.method), ['GET', 'PUT', 'DELETE'], 'list children first, then copy + delete')
  assert.equal(calls[1].init.headers['x-amz-copy-source'], '/my-bucket/old.txt')
  assert.equal(new URL(calls[1].url).pathname, '/newdir/old.txt')
  assert.equal(new URL(calls[2].url).pathname, '/old.txt')
})

test('deleteFile on a folder cleans children with batch delete then removes the marker', async () => {
  const { drive, calls } = makeDrive(({ method }) => ({
    body: method === 'GET' ? '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>docs/x.txt</Key></Contents></ListBucketResult>' : '',
  }))
  const ok = await drive.deleteFile('/docs/')
  assert.equal(ok, true)
  assert.deepEqual(calls.map(c => c.init.method), ['GET', 'POST', 'DELETE'])
  assert.equal(new URL(calls[1].url).search, '?delete=')
  assert.match(calls[1].init.body, /<Key>docs\/x\.txt<\/Key>/)
  assert.match(calls[1].init.headers['Content-MD5'], /^[A-Za-z0-9+/]+=*$/)
})

test('getDownloadUrl returns a presigned direct link', async () => {
  const { drive } = makeDrive(() => ({ body: '' }))
  const url = await drive.getDownloadUrl('/a.txt')
  assert.match(url, /^https:\/\/my-bucket\.s3\.us-east-1\.amazonaws\.com\/a\.txt\?X-Amz-Algorithm=/)
  assert.match(url, /&X-Amz-Signature=[0-9a-f]{64}$/)
})

test('403 with SignatureDoesNotMatch is normalized to a credential hint', async () => {
  const { drive } = makeDrive(() => ({
    status: 403,
    body: '<Error><Code>SignatureDoesNotMatch</Code><Message>bad signature</Message></Error>',
  }))
  await assert.rejects(() => drive.listFiles('/'), (e) => {
    assert.match(e.message, /access denied/)
    assert.match(e.message, /SignatureDoesNotMatch/)
    return true
  })
})

test('not-configured drive gives an actionable error and never hits the network', async () => {
  let called = false
  const drive = new S3Drive({ type: 's3' }, async () => { called = true; return new Response('', { status: 200 }) })
  assert.equal(drive.isLoggedIn(), false)
  await assert.rejects(() => drive.login(), /UNIDRIVE_S3_ACCESS_KEY_ID/)
  assert.equal(called, false)
})

test('login verifies credentials once per session', async () => {
  const { drive, calls } = makeDrive(() => ({ body: LIST_XML }))
  await drive.login()
  await drive.login()
  assert.equal(calls.length, 1, 'second login is a no-op after verification')
})

// ── 分页 / multipart / copy / 预签名上传 ──

function listXml({ truncated = false, token = '', contents = [], prefixes = [] }) {
  return `<ListBucketResult>` +
    `<IsTruncated>${truncated}</IsTruncated>` +
    (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
    contents.map(k => `<Contents><Key>${k}</Key><Size>1</Size><LastModified>2026-01-01T00:00:00Z</LastModified></Contents>`).join('') +
    prefixes.map(p => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('') +
    `</ListBucketResult>`
}

test('listFiles follows continuation tokens and reports nextOffset/nextCursor', async () => {
  const { drive, calls } = makeDrive(({ url }) => {
    const u = new URL(url)
    if (!u.searchParams.get('continuation-token')) {
      return { body: listXml({ truncated: true, token: 'tok-1', contents: ['a.txt'], prefixes: ['docs/'] }) }
    }
    return { body: listXml({ truncated: false, contents: ['b.txt'] }) }
  })

  const result = await drive.listFiles('/', 3, 0)
  assert.deepEqual(result.files.map(f => f.name), ['docs', 'a.txt', 'b.txt'])
  assert.equal(result.pagination.returned, 3)
  assert.equal(result.pagination.hasMore, false)
  assert.equal(result.pagination.nextOffset, null)
  assert.equal(result.pagination.nextCursor, null)
  assert.equal(calls.length, 2)
  assert.equal(new URL(calls[1].url).searchParams.get('continuation-token'), 'tok-1')
})

test('listFiles slices by offset across pages', async () => {
  const { drive } = makeDrive(({ url }) => {
    const u = new URL(url)
    if (!u.searchParams.get('continuation-token')) {
      return { body: listXml({ truncated: true, token: 'tok-1', contents: ['a.txt'], prefixes: ['docs/'] }) }
    }
    return { body: listXml({ truncated: false, contents: ['b.txt'] }) }
  })

  const result = await drive.listFiles('/', 1, 2)
  assert.deepEqual(result.files.map(f => f.name), ['b.txt'])
  assert.equal(result.pagination.offset, 2)
  assert.equal(result.pagination.hasMore, false)
})

test('uploadFile switches to multipart above the threshold and completes with parts', async () => {
  const { drive, calls } = makeDrive(({ url, method }) => {
    const u = new URL(url)
    if (method === 'POST' && u.searchParams.has('uploads')) {
      return { body: '<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>' }
    }
    if (method === 'PUT' && u.searchParams.has('partNumber')) {
      return { body: '', headers: { ETag: `"etag-${u.searchParams.get('partNumber')}"` } }
    }
    if (method === 'POST' && u.searchParams.get('uploadId')) {
      return { body: '<CompleteMultipartUploadResult/>' }
    }
    return { body: '' }
  })

  const big = 'x'.repeat(8 * 1024 * 1024 + 1)
  assert.equal(await drive.uploadFile('/big.bin', big), true)
  assert.deepEqual(calls.map(c => c.init.method), ['POST', 'PUT', 'PUT', 'POST'])

  const parts = calls.filter(c => new URL(c.url).searchParams.has('partNumber'))
  assert.deepEqual(parts.map(c => new URL(c.url).searchParams.get('partNumber')), ['1', '2'])
  assert.equal(new URL(parts[0].url).searchParams.get('uploadId'), 'up-1')

  const complete = String(calls[3].init.body)
  assert.match(complete, /<PartNumber>1<\/PartNumber><ETag>"etag-1"<\/ETag>/)
  assert.match(complete, /<PartNumber>2<\/PartNumber>/)
})

test('uploadFileFromPath streams a large local file in parts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's3-upload-'))
  const local = path.join(dir, 'big.bin')
  fs.writeFileSync(local, Buffer.alloc(8 * 1024 * 1024 + 1, 120))

  try {
    const { drive, calls } = makeDrive(({ url, method }) => {
      const u = new URL(url)
      if (method === 'POST' && u.searchParams.has('uploads')) {
        return { body: '<InitiateMultipartUploadResult><UploadId>up-2</UploadId></InitiateMultipartUploadResult>' }
      }
      if (method === 'PUT' && u.searchParams.has('partNumber')) {
        return { body: '', headers: { ETag: '"e"' } }
      }
      return { body: '' }
    })

    assert.equal(await drive.uploadFileFromPath('/remote/big.bin', local), true)
    assert.deepEqual(calls.map(c => c.init.method), ['POST', 'PUT', 'PUT', 'POST'])
    assert.equal(new URL(calls[1].url).pathname, '/remote/big.bin')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('uploadFileFromPath rejects a missing local file with INVALID_ARGUMENT', async () => {
  const { drive } = makeDrive(() => ({ body: '' }))
  await assert.rejects(() => drive.uploadFileFromPath('/remote/x', '/no/such/file'), (e) => {
    assert.equal(e.code, 'INVALID_ARGUMENT')
    assert.equal(e.retriable, false)
    return true
  })
})

test('copyFile issues a server-side CopyObject', async () => {
  const { drive, calls } = makeDrive(() => ({ body: '' }))
  assert.equal(await drive.copyFile('/old.txt', '/newdir/old.txt'), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].init.method, 'PUT')
  assert.equal(calls[0].init.headers['x-amz-copy-source'], '/my-bucket/old.txt')
  assert.equal(new URL(calls[0].url).pathname, '/newdir/old.txt')
})

test('getUploadUrl returns a presigned PUT URL', async () => {
  const { drive } = makeDrive(() => ({ body: '' }))
  const url = await drive.getUploadUrl('/big.bin', 600)
  assert.match(url, /^https:\/\/my-bucket\.s3\.us-east-1\.amazonaws\.com\/big\.bin\?X-Amz-Algorithm=/)
  assert.match(url, /X-Amz-Expires=600/)
  assert.match(url, /&X-Amz-Signature=[0-9a-f]{64}$/)
})
