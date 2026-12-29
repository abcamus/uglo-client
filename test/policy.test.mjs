import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DriveRegistry } from '../dist/drives/index.js'
import { executeDataTool } from '../dist/tools/files.js'
import { loadPathPolicy, assertSafePath, assertSafeName } from '../dist/utils/policy.js'

const EMPTY_POLICY = { allowedRoots: [], deniedPrefixes: [] }

function codeOf(fn) {
  try {
    fn()
  } catch (e) {
    return e.code
  }
  return null
}

test('loadPathPolicy parses comma-separated prefixes and normalizes them', () => {
  const policy = loadPathPolicy({ UNIDRIVE_ALLOWED_PATHS: ' /work , docs/sub/ ', UNIDRIVE_DENIED_PATHS: 'work/secret,' })
  assert.deepEqual(policy.allowedRoots, ['/work', '/docs/sub'])
  assert.deepEqual(policy.deniedPrefixes, ['/work/secret'])
  assert.deepEqual(loadPathPolicy({}), EMPTY_POLICY)
})

test('assertSafePath accepts absolute paths and rejects traversal/control chars', () => {
  assert.equal(assertSafePath('/a/b.txt', { policy: EMPTY_POLICY }), '/a/b.txt')
  assert.equal(assertSafePath('/', { policy: EMPTY_POLICY }), '/')
  assert.equal(codeOf(() => assertSafePath('', { policy: EMPTY_POLICY })), 'INVALID_ARGUMENT')
  assert.equal(codeOf(() => assertSafePath('/a/../b', { policy: EMPTY_POLICY })), 'INVALID_ARGUMENT')
  assert.equal(codeOf(() => assertSafePath('/a\u0000b', { policy: EMPTY_POLICY })), 'INVALID_ARGUMENT')
})

test('assertSafePath enforces denied and allowed prefixes with boundary awareness', () => {
  const denied = { allowedRoots: [], deniedPrefixes: ['/secret'] }
  assert.equal(codeOf(() => assertSafePath('/secret/a.txt', { policy: denied })), 'PERMISSION_DENIED')
  assert.equal(codeOf(() => assertSafePath('/secret', { policy: denied })), 'PERMISSION_DENIED')
  assert.equal(assertSafePath('/secrets/a.txt', { policy: denied }), '/secrets/a.txt', 'prefix boundary respected')

  const allowed = { allowedRoots: ['/work'], deniedPrefixes: [] }
  assert.equal(assertSafePath('/work/a/b', { policy: allowed }), '/work/a/b')
  assert.equal(codeOf(() => assertSafePath('/other/a', { policy: allowed })), 'PERMISSION_DENIED')
  assert.equal(codeOf(() => assertSafePath('/workshop/a', { policy: allowed })), 'PERMISSION_DENIED')
})

test('denied prefix wins over an allowed root', () => {
  const policy = { allowedRoots: ['/work'], deniedPrefixes: ['/work/secret'] }
  assert.equal(codeOf(() => assertSafePath('/work/secret/x', { policy })), 'PERMISSION_DENIED')
  assert.equal(assertSafePath('/work/public/x', { policy }), '/work/public/x')
})

test('assertSafeName rejects separators, traversal and control chars', () => {
  assert.equal(assertSafeName('report.md'), 'report.md')
  for (const bad of ['', '  ', '.', '..', 'a/b', 'a\\b', 'a\nb']) {
    assert.equal(codeOf(() => assertSafeName(bad)), 'INVALID_ARGUMENT', `rejects ${JSON.stringify(bad)}`)
  }
})

function makeEnv({ files = [] } = {}) {
  const calls = []
  const drive = {
    type: 's3',
    isLoggedIn: () => true,
    login: async () => {},
    logout: async () => {},
    listFiles: async (path) => {
      calls.push({ op: 'list', path })
      return {
        files,
        pagination: { total: files.length, returned: files.length, limit: 200, offset: 0, hasMore: false, nextOffset: null },
      }
    },
    searchFiles: async () => ({ files: [] }),
    readFile: async () => '',
    getDownloadUrl: async () => '',
    uploadFile: async (path, content) => {
      calls.push({ op: 'upload', path, content })
      return true
    },
    createFolder: async (path) => {
      calls.push({ op: 'createFolder', path })
      return true
    },
    copyFile: async (fromPath, toPath) => {
      calls.push({ op: 'copy', fromPath, toPath })
      return true
    },
    uploadFileFromPath: async (path, localPath) => {
      calls.push({ op: 'uploadFromPath', path, localPath })
      return true
    },
    deleteFile: async (path) => {
      calls.push({ op: 'delete', path })
      return true
    },
    moveFile: async (fromPath, toPath) => {
      calls.push({ op: 'move', fromPath, toPath })
      return true
    },
    renameFile: async (path, newName) => {
      calls.push({ op: 'rename', path, newName })
      return true
    },
    getAccountInfo: async () => ({}),
  }
  const registry = new DriveRegistry()
  registry.addDrive('s3', drive)
  const catalog = {
    types: async () => [{ type: 's3', displayName: 'S3', status: 'live', source: 'local' }],
    hasServerCatalog: () => false,
  }
  return { registry, catalog, calls }
}

async function run(name, args, env = makeEnv()) {
  const apiClient = {}
  const res = await executeDataTool(name, { cloudType: 's3', ...args }, env.registry, {}, apiClient, env.catalog)
  return { res, env, payload: JSON.parse(res.content[0].text) }
}

async function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key]
    process.env[key] = vars[key]
  }
  try {
    return await fn()
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

test('destructive tools require confirm: true and do not touch the drive otherwise', async () => {
  for (const name of ['delete_cloud_file', 'move_cloud_file', 'rename_cloud_file']) {
    const env = makeEnv()
    const args = name === 'delete_cloud_file'
      ? { path: '/a.txt' }
      : name === 'move_cloud_file'
        ? { fromPath: '/a.txt', toPath: '/b.txt' }
        : { path: '/a.txt', newName: 'b.txt' }
    const { res, payload } = await run(name, args, env)
    assert.equal(res.isError, true, `${name} blocked`)
    assert.equal(payload.code, 'INVALID_ARGUMENT')
    assert.match(payload.error, /confirm: true/)
    assert.deepEqual(env.calls, [])
  }

  const { res, env } = await run('delete_cloud_file', { path: '/a.txt', confirm: true })
  assert.equal(res.isError, undefined)
  assert.deepEqual(env.calls, [{ op: 'delete', path: '/a.txt' }])
})

test('write tools validate paths before any drive call', async () => {
  const traversal = await run('create_cloud_file', { path: '/a/../etc/passwd', type: 'file', content: 'x' })
  assert.equal(traversal.res.isError, true)
  assert.equal(traversal.payload.code, 'INVALID_ARGUMENT')
  assert.deepEqual(traversal.env.calls, [])

  const control = await run('read_cloud_file', { path: '/a\u0007b' })
  assert.equal(control.payload.code, 'INVALID_ARGUMENT')
  assert.deepEqual(control.env.calls, [])

  const badName = await run('rename_cloud_file', { path: '/a.txt', newName: '../b.txt', confirm: true })
  assert.equal(badName.payload.code, 'INVALID_ARGUMENT')
  assert.deepEqual(badName.env.calls, [])
})

test('UNIDRIVE_DENIED_PATHS blocks matching writes', async () => {
  await withEnv({ UNIDRIVE_DENIED_PATHS: '/secret' }, async () => {
    const { res, payload, env } = await run('create_cloud_file', { path: '/secret/a.txt', type: 'file', content: 'x' })
    assert.equal(res.isError, true)
    assert.equal(payload.code, 'PERMISSION_DENIED')
    assert.deepEqual(env.calls, [])
  })
})

test('UNIDRIVE_ALLOWED_PATHS restricts writes outside allowed roots', async () => {
  await withEnv({ UNIDRIVE_ALLOWED_PATHS: '/work' }, async () => {
    const denied = await run('create_cloud_file', { path: '/other/a.txt', type: 'file', content: 'x' })
    assert.equal(denied.payload.code, 'PERMISSION_DENIED')

    const allowed = await run('create_cloud_file', { path: '/work/a.txt', type: 'file', content: 'x' })
    assert.equal(allowed.res.isError, undefined)
    assert.deepEqual(allowed.env.calls.map(c => c.op), ['list', 'upload'])
  })
})

test('existing destinations are not silently overwritten', async () => {
  const env = makeEnv({ files: [{ id: '1', path: '/a.txt', name: 'a.txt', type: 'file', isFolder: false, size: 1, modified: '' }] })
  const { res, payload } = await run('create_cloud_file', { path: '/a.txt', type: 'file', content: 'new' }, env)
  assert.equal(res.isError, true)
  assert.equal(payload.code, 'CONFLICT')
  assert.deepEqual(env.calls.map(c => c.op), ['list'], 'upload skipped after conflict')

  const { res: forced, env: forcedEnv } = await run(
    'create_cloud_file',
    { path: '/a.txt', type: 'file', content: 'new', overwrite: true },
    env,
  )
  assert.equal(forced.isError, undefined)
  assert.deepEqual(forcedEnv.calls.map(c => c.op), ['list', 'upload'])
})

test('copy and upload-from-path honor the overwrite guard', async () => {
  const env = makeEnv({ files: [{ id: '1', path: '/dst.md', name: 'dst.md', type: 'file', isFolder: false, size: 1, modified: '' }] })

  const copy = await run('copy_cloud_file', { fromPath: '/src.md', toPath: '/dst.md' }, env)
  assert.equal(copy.payload.code, 'CONFLICT')
  assert.ok(!env.calls.some(c => c.op === 'copy'))

  const upload = await run('upload_cloud_file_from_path', { remotePath: '/dst.md', localPath: '/tmp/x' }, env)
  assert.equal(upload.payload.code, 'CONFLICT')
  assert.ok(!env.calls.some(c => c.op === 'uploadFromPath'))

  const forced = await run('copy_cloud_file', { fromPath: '/src.md', toPath: '/dst.md', overwrite: true }, env)
  assert.equal(forced.res.isError, undefined)
  assert.ok(env.calls.some(c => c.op === 'copy'))
})

test('overwrite check fails open when listing is unavailable', async () => {
  const env = makeEnv()
  const original = env.registry.get('s3').listFiles
  env.registry.get('s3').listFiles = async () => { throw new Error('listing not supported') }
  const { res } = await run('create_cloud_file', { path: '/a.txt', type: 'file', content: 'x' }, env)
  assert.equal(res.isError, undefined, 'write proceeds when existence cannot be checked')
  env.registry.get('s3').listFiles = original
})
