#!/usr/bin/env node

import { createInterface } from 'node:readline'
import { createLogger } from './utils/logger.js'
import { loadCliConfig, saveCliConfig, CONFIG_PATH } from './cli-config.js'
import type { AgentCliConfig } from './cli-config.js'

const logger = createLogger('cli')

const DEFAULT_API_URL = 'https://api.uglohub.com'

let prompter: ReturnType<typeof createInterface> | null = null
let promptLines: AsyncIterator<string> | null = null

function question(query: string): Promise<string> {
  if (!promptLines) {
    prompter = createInterface({ input: process.stdin })
    promptLines = prompter[Symbol.asyncIterator]()
  }
  process.stdout.write(query)
  return promptLines.next().then(({ value, done }) => (done ? '' : String(value).trim()))
}

function closePrompter(): void {
  prompter?.close()
  prompter = null
  promptLines = null
}

async function cmdInit() {
  try {
    await runInit()
  } finally {
    closePrompter()
  }
}

async function runInit() {
  console.log('\n Uglo Agent 初始化\n')

  const existing = loadCliConfig()
  if (existing) {
    console.log(`当前配置: ${existing.apiUrl} (API Key: 已配置，已隐藏)`)
    const ans = await question('是否重新配置? (y/N): ')
    if (ans.toLowerCase() !== 'y') {
      console.log('已保留现有配置.')
      return
    }
  }

  const apiUrl = await question(`Uglo API 地址 [${DEFAULT_API_URL}]: `) || DEFAULT_API_URL

  const apiKey = await question('API Key (在 Uglo 控制台生成): ')
  if (!apiKey) {
    console.error('错误: API Key 不能为空')
    process.exit(1)
  }

  const config: AgentCliConfig = { apiKey, apiUrl }
  saveCliConfig(config)
  console.log('\n✅ 配置已保存到:', CONFIG_PATH)
  console.log('\n云盘连接由 Uglo 控制台统一管理，Agent 会自动读取服务端目录。')
  console.log('\n生成 MCP 配置 (用于 Cursor / Claude Code / VS Code Continue):')
  console.log('')
  console.log(JSON.stringify({
    mcpServers: {
      uglo: {
        command: 'uglo',
        args: ['start'],
        env: {},
      },
    },
  }, null, 2))
  console.log('')
}

function cmdStart() {
  const config = loadCliConfig()
  if (config) {
    process.env.UNIDRIVE_API_KEY = process.env.UNIDRIVE_API_KEY || config.apiKey
    process.env.UNIDRIVE_API_URL = process.env.UNIDRIVE_API_URL || config.apiUrl
  }

  if (!process.env.UNIDRIVE_API_KEY) {
    console.error('错误: 未配置 API Key。运行 uglo init 进行配置')
    process.exit(1)
  }

  import('./index.js')
}

async function cmdTools() {
  const jsonFlag = process.argv.includes('--json')

  const { credentialToolDefinitions } = await import('./tools/credentials.js')
  const { dataToolDefinitions } = await import('./tools/files.js')
  const all = [...credentialToolDefinitions, ...dataToolDefinitions]

  if (jsonFlag) {
    console.log(JSON.stringify(all, null, 2))
    return
  }

  console.log('\n  Uglo Agent 工具列表\n')
  for (const t of all) {
    const params = Object.entries(t.inputSchema?.properties || {})
      .map(([k, v]: [string, any]) => {
        const req = t.inputSchema?.required?.includes(k) ? '*' : '?'
        const type = v.type || 'any'
        const enums = v.enum ? v.enum.join('|') : ''
        return `${k}${req}:${type}${enums ? '(' + enums + ')' : ''}`
      })
      .join(', ')
    console.log(`  ${t.name}(${params})`)
    if (t.description) {
      console.log(`    → ${t.description}\n`)
    }
  }
}

function main() {
  const cmd = process.argv[2]

  if (cmd === 'init') {
    cmdInit().catch(e => {
      console.error('初始化失败:', e.message)
      process.exit(1)
    })
  } else if (cmd === 'tools') {
    cmdTools()
  } else if (cmd === 'start' || !cmd) {
    cmdStart()
  } else {
    console.error(`未知命令: ${cmd}`)
    console.error('用法: uglo [init|start|tools|tools --json]')
    process.exit(1)
  }
}

main()
