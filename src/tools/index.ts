import { DriveRegistry } from '../drives/index.js'
import { CredentialStore } from '../store.js'
import { UgloApiClient } from '../api-client.js'
import { DriveCatalog } from '../catalog.js'
import { createLogger } from '../utils/logger.js'
import { buildCredentialToolDefinitions, executeCredentialTool } from './credentials.js'
import { buildDataToolDefinitions, executeDataTool } from './files.js'

const logger = createLogger('tools')

/**
 * 由目录快照动态构建工具定义。cloudType 枚举随服务端目录自动扩充
 * （服务端上线新 provider 后 tools/list 直接可见），schema 保持增量兼容。
 */
export async function buildToolDefinitions(catalog: DriveCatalog) {
  const entries = await catalog.types(1500)
  const all = entries.map(e => e.type)
  const oauth = entries.filter(e => e.authType === 'oauth').map(e => e.type)
  const nonOauth = entries.filter(e => e.authType !== 'oauth').map(e => e.type)
  return [
    ...buildCredentialToolDefinitions({ all, oauth, nonOauth }),
    ...buildDataToolDefinitions(all),
  ]
}

export async function executeTool(
  name: string,
  args: any,
  registry: DriveRegistry,
  store: CredentialStore,
  apiClient: UgloApiClient,
  catalog: DriveCatalog
) {
  logger.info(`Executing tool: ${name}`)

  try {
    const isCredentialTool = ['list_cloud_drives', 'login', 'save_cloud_credentials', 'list_cloud_credentials', 'remove_cloud_credentials'].includes(name)

    // 数据工具内部已返回 MCP content 结构，直接透传，避免双层 JSON
    if (!isCredentialTool) {
      return await executeDataTool(name, args, registry, store, apiClient, catalog)
    }

    const result = await executeCredentialTool(name, args, store, apiClient, catalog)
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (e: any) {
    logger.error(`Tool ${name} failed:`, e.message)
    return {
      content: [{ type: 'text', text: JSON.stringify({ error: e.message }, null, 2) }],
      isError: true,
    }
  }
}
