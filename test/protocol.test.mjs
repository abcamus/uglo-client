import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(ROOT, 'dist', 'index.js')

function spawnAgent() {
  const store = mkdtempSync(join(tmpdir(), 'unidrive-proto-'))
  const child = spawn(
    process.execPath,
    [ENTRY, '--api-key', 'sk-protocol-test', '--api-url', 'http://127.0.0.1:1', '--store-path', store],
    {
      cwd: ROOT,
      env: { ...process.env, UNIDRIVE_LOG_LEVEL: 'info', UNIDRIVE_ALLOWED_PATHS: '', UNIDRIVE_DENIED_PATHS: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
  const ready = new Promise((resolve) => {
    const timer = setInterval(() => {
      if (/Agent ready/.test(stderr) || child.exitCode !== null) {
        clearInterval(timer)
        resolve()
      }
    }, 10)
  })
  return { child, store, ready, stderr: () => stderr }
}

async function stop(child) {
  if (child.exitCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill()
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))])
}

function writeFramed(child, msg) {
  const body = JSON.stringify(msg)
  child.stdin.write(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`)
}

function writeRaw(child, msg) {
  child.stdin.write(JSON.stringify(msg) + '\n')
}

/** 严格按 Content-Length 帧解析 stdout；任何裸字节都会导致测试失败。 */
function framedReader(child) {
  let buf = Buffer.alloc(0)
  const queue = []
  const waiters = []

  function drain() {
    for (;;) {
      const sep = buf.indexOf('\r\n\r\n')
      if (sep === -1) return
      const header = buf.subarray(0, sep).toString('ascii')
      const match = /^Content-Length:\s*(\d+)$/im.exec(header)
      assert.ok(match, `stdout must be Content-Length framed, got header: ${JSON.stringify(header.slice(0, 120))}`)
      const length = Number(match[1])
      if (buf.length < sep + 4 + length) return
      const body = buf.subarray(sep + 4, sep + 4 + length).toString('utf8')
      buf = buf.subarray(sep + 4 + length)
      const msg = JSON.parse(body)
      const waiter = waiters.shift()
      if (waiter) waiter(msg)
      else queue.push(msg)
    }
  }

  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    drain()
  })

  return {
    next(timeoutMs = 10000) {
      if (queue.length) return Promise.resolve(queue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for a protocol frame')), timeoutMs)
        waiters.push((msg) => { clearTimeout(timer); resolve(msg) })
      })
    },
    pending() {
      return queue.length
    },
  }
}

/** raw JSON 模式：每行一条 JSON-RPC 消息，不允许出现 Content-Length。 */
function rawReader(child) {
  let buf = ''
  const queue = []
  const waiters = []
  let raw = ''
  child.stdout.on('data', (chunk) => {
    raw += chunk.toString('utf8')
    buf += chunk.toString('utf8')
    let idx
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      assert.ok(!/^Content-Length:/i.test(line), 'raw mode must not emit Content-Length frames')
      const msg = JSON.parse(line)
      const waiter = waiters.shift()
      if (waiter) waiter(msg)
      else queue.push(msg)
    }
  })
  return {
    next(timeoutMs = 10000) {
      if (queue.length) return Promise.resolve(queue.shift())
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for a raw JSON response')), timeoutMs)
        waiters.push((msg) => { clearTimeout(timer); resolve(msg) })
      })
    },
    raw: () => raw,
  }
}

async function listTools(reader, child) {
  writeFramed(child, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
  const res = await reader.next()
  assert.equal(res.id, 3)
  return res.result.tools
}

test('Content-Length framed session: initialize, ping, tools/list, tools/call', async () => {
  const { child, store, ready } = spawnAgent()
  try {
    await ready
    const reader = framedReader(child)

    // 同一 chunk 内两帧，验证流式拆帧
    writeFramed(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'protocol-test' } } })
    writeFramed(child, { jsonrpc: '2.0', method: 'notifications/initialized' })
    writeFramed(child, { jsonrpc: '2.0', id: 2, method: 'ping' })

    const init = await reader.next()
    assert.equal(init.jsonrpc, '2.0')
    assert.equal(init.id, 1)
    assert.ok(init.result.protocolVersion)
    assert.ok(init.result.capabilities.tools)
    assert.equal(init.result.serverInfo.name, 'uglo')

    const pong = await reader.next()
    assert.equal(pong.id, 2, 'notification must not produce a response')
    assert.deepEqual(pong.result, {})

    const tools = await listTools(reader, child)
    const names = tools.map((t) => t.name)
    for (const expected of [
      'list_cloud_drives',
      'list_cloud_files',
      'read_cloud_file',
      'create_cloud_file',
      'delete_cloud_file',
      'copy_cloud_file',
      'get_cloud_upload_url',
      'request_cloud_lease',
      'upload_cloud_file_from_path',
    ]) {
      assert.ok(names.includes(expected), `tools/list includes ${expected}`)
    }

    const remove = tools.find((t) => t.name === 'delete_cloud_file')
    assert.equal(remove.inputSchema.properties.confirm.type, 'boolean', 'destructive tool exposes confirm')

    writeFramed(child, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_cloud_drives', arguments: {} } })
    const call = await reader.next()
    assert.equal(call.id, 4)
    assert.ok(Array.isArray(call.result.content), 'tools/call returns MCP content')
    assert.equal(call.result.content[0].type, 'text')
    const catalog = JSON.parse(call.result.content[0].text)
    assert.ok(Array.isArray(catalog.drives), 'list_cloud_drives returns a drives array')
    const statuses = catalog.drives.map((d) => d.status)
    assert.ok(statuses.every((s) => ['live', 'coming_soon', 'unsupported'].includes(s)), 'catalog statuses are normalized')

    assert.equal(reader.pending(), 0, 'no unsolicited frames on stdout')
  } finally {
    await stop(child)
    rmSync(store, { recursive: true, force: true })
  }
})

test('raw JSON (NDJSON) session keeps stdout pure and emits one line per response', async () => {
  const { child, store, ready } = spawnAgent()
  try {
    await ready
    const reader = rawReader(child)

    writeRaw(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'protocol-test' } } })
    writeRaw(child, { jsonrpc: '2.0', method: 'notifications/initialized' })
    writeRaw(child, { jsonrpc: '2.0', id: 2, method: 'ping' })

    const init = await reader.next()
    assert.equal(init.id, 1)
    assert.ok(init.result.serverInfo)

    const pong = await reader.next()
    assert.equal(pong.id, 2)

    writeRaw(child, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const list = await reader.next()
    assert.equal(list.id, 3)
    assert.ok(list.result.tools.length > 0)

    const lines = reader.raw().split('\n').filter((l) => l.trim())
    for (const line of lines) {
      const msg = JSON.parse(line)
      assert.equal(msg.jsonrpc, '2.0')
      assert.ok(msg.id === 1 || msg.id === 2 || msg.id === 3)
    }
    assert.ok(!/Content-Length/i.test(reader.raw()), 'raw mode output has no framing headers')
  } finally {
    await stop(child)
    rmSync(store, { recursive: true, force: true })
  }
})

test('unknown method returns a JSON-RPC error and the process stays usable', async () => {
  const { child, store, ready } = spawnAgent()
  try {
    await ready
    const reader = framedReader(child)

    writeFramed(child, { jsonrpc: '2.0', id: 10, method: 'does/not/exist' })
    const err = await reader.next()
    assert.equal(err.id, 10)
    assert.equal(err.jsonrpc, '2.0')
    assert.ok(err.error)
    assert.equal(typeof err.error.code, 'number')

    writeFramed(child, { jsonrpc: '2.0', id: 11, method: 'ping' })
    const pong = await reader.next()
    assert.equal(pong.id, 11)
    assert.deepEqual(pong.result, {})
  } finally {
    await stop(child)
    rmSync(store, { recursive: true, force: true })
  }
})

test('agent refuses to start without an API key', async () => {
  const store = mkdtempSync(join(tmpdir(), 'unidrive-proto-'))
  const child = spawn(process.execPath, [ENTRY, '--store-path', store], {
    cwd: ROOT,
    env: { ...process.env, UNIDRIVE_API_KEY: '', UNIDRIVE_LOG_LEVEL: 'warn' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
  const code = await new Promise((resolve) => child.once('exit', resolve))
  try {
    assert.notEqual(code, 0)
    assert.match(stderr, /api-key is required/)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})
