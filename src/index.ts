#!/usr/bin/env node

import { createLogger } from './utils/logger.js'
import { loadConfig, parseArgs } from './config.js'
import { CredentialStore } from './store.js'
import { UgloApiClient } from './api-client.js'
import { DriveCatalog } from './catalog.js'
import { DriveRegistry } from './drives/index.js'
import { driveProviderRegistry } from './drives/registry.js'
import { buildToolDefinitions, executeTool } from './tools/index.js'
import { accountFromStored, syncServerInstances } from './instances.js'

const logger = createLogger()
const config = { ...loadConfig(), ...parseArgs() }

if (!config.apiKey) {
  console.error('Error: --api-key is required. Usage: uglo start --api-key sk-xxx')
  process.exit(1)
}

logger.info('━ Uglo Agent ━')
logger.info(`Gateway: ${config.apiUrl}`)

let store: CredentialStore
let apiClient: UgloApiClient
let registry: DriveRegistry
let catalog: DriveCatalog

let readBuffer = ''
let contentLength = -1
let useRawJson = false // false = Content-Length headers (std MCP), true = raw JSON (opencode)

process.stdin.on('data', (chunk: any) => {
  const str = typeof chunk === 'string' ? chunk : chunk.toString('utf-8')
  readBuffer += str
  processBuffer()
})

// Don't exit on stdin end - parent may close/reopen.
// The process stays alive until explicitly killed.

async function main() {
  store = new CredentialStore(config.storePath)
  apiClient = new UgloApiClient(config.apiUrl, config.apiKey)
  registry = new DriveRegistry()
  catalog = new DriveCatalog(apiClient)

  // best-effort 预取服务端云盘目录（新 provider 自动发现），失败时只保留本地 keys 类型
  catalog.prefetch()

  // 本地 keys 直连凭证（S3/WebDAV）：环境变量优先于加密库
  for (const driveType of driveProviderRegistry.getTypes()) {
    let account: any = driveProviderRegistry.loadFromEnv(driveType)
    if (!account) {
      const creds = await store.load(driveType)
      if (creds) account = accountFromStored(creds)
    }
    if (!account) continue
    try {
      const drive = driveProviderRegistry.createDrive(driveType, account)
      registry.addDrive(driveType, drive)
      logger.info(`Loaded local drive: ${driveType}`)
    } catch (e: any) {
      logger.warn(`Failed to load drive ${driveType}: ${e.message}`)
    }
  }

  // 多实例：先预热本地已缓存的实例，再后台同步服务端 keys 实例（S3/WebDAV）
  for (const creds of await store.loadAll()) {
    const key = creds.driveId || creds.cloudType
    if (registry.has(key)) continue
    if (!driveProviderRegistry.hasType(creds.cloudType)) continue
    try {
      registry.addDrive(key, driveProviderRegistry.createDrive(creds.cloudType, accountFromStored(creds)))
      logger.info(`Loaded storage instance: ${creds.cloudType} (${key})`)
    } catch (e: any) {
      logger.warn(`Failed to load instance ${key}: ${e.message}`)
    }
  }

  void syncServerInstances(apiClient, store)
    .then(drives => {
      const keys = drives.filter(d => d.authType === 'keys')
      if (keys.length) logger.info(`Server storage instances: ${keys.map(d => `${d.cloudType}/${d.name}`).join(', ')}`)
    })
    .catch((e: any) => logger.warn(`Storage instance sync failed: ${e.message}`))

  logger.info('Agent ready')
}

function processBuffer() {
  while (true) {
    if (contentLength === -1) {
      const headerEnd = readBuffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) {
        // 空缓冲（帧已消费完）或半截 Content-Length 头：等待更多数据。
        // 两者都不能进入 raw 分支，否则 useRawJson 被永久置位，
        // 之后 framed 主机会收到 raw 输出、framed 请求也无法解析。
        if (!readBuffer.trim() || /^\s*Content-Length:/i.test(readBuffer)) return
        // No Content-Length header — raw JSON / NDJSON format (opencode)
        useRawJson = true
        const lines = readBuffer.split('\n')
        const remaining = lines.pop() || ''
        let handled = false
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          try {
            const request = JSON.parse(trimmed)
            handled = true
            handleRequest(request, registry, store, apiClient, catalog)
          } catch {}
        }
        if (handled) {
          readBuffer = remaining
          continue
        }
        // Try parsing the full buffer as a single JSON (might be incomplete)
        try {
          const request = JSON.parse(readBuffer)
          readBuffer = ''
          handleRequest(request, registry, store, apiClient, catalog)
          continue
        } catch {
          return
        }
      }
      const header = readBuffer.slice(0, headerEnd)
      const lengthMatch = header.match(/Content-Length:\s*(\d+)/i)
      if (!lengthMatch) {
        readBuffer = readBuffer.slice(headerEnd + 4)
        continue
      }
      contentLength = parseInt(lengthMatch[1], 10)
      readBuffer = readBuffer.slice(headerEnd + 4)
    }

    if (Buffer.byteLength(readBuffer, 'utf-8') < contentLength) return

    const body = readBuffer.slice(0, contentLength)
    readBuffer = readBuffer.slice(contentLength)
    contentLength = -1

    try {
      const request = JSON.parse(body)
      handleRequest(request, registry, store, apiClient, catalog)
    } catch (e: any) {
      logger.error('Failed to parse request:', e.message)
    }
  }
}

async function handleRequest(request: any, registry: DriveRegistry, store: CredentialStore, apiClient: UgloApiClient, catalog: DriveCatalog) {
  const { method, params, id } = request
  const responseId = id ?? null

  try {
    let result: any

    switch (method) {
      case 'initialize':
        logger.info('Received initialize')
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'uglo', version: '0.3.0' },
        }
        break

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return

      case 'tools/list':
        result = { tools: await buildToolDefinitions(catalog) }
        break

      case 'tools/call':
        if (!params?.name) throw new Error('Missing tool name')
        result = await executeTool(params.name, params.arguments || {}, registry, store, apiClient, catalog)
        break

      case 'prompts/list':
        result = { prompts: [] }
        break

      case 'resources/list':
        result = { resources: [] }
        break

      case 'ping':
        result = {}
        break

      default:
        throw new Error(`Method not found: ${method}`)
    }

    writeResponse({ jsonrpc: '2.0', result, id: responseId })
  } catch (e: any) {
    logger.error(`handleRequest error: ${e.message}`)
    writeResponse({
      jsonrpc: '2.0',
      error: { code: -32603, message: e.message },
      id: responseId,
    })
  }
}

function writeResponse(msg: any) {
  const text = JSON.stringify(msg)
  if (useRawJson) {
    process.stdout.write(text + '\n')
  } else {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(text, 'utf-8')}\r\n\r\n${text}`)
  }
}

main().catch((e) => {
  logger.error('Fatal error:', e.message)
  process.exit(1)
})
