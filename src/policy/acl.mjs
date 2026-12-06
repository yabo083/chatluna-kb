// 读写删鉴权。所有拒绝都必须与知识库身份无关：
// 错误消息只带动作名，绝不回显被拒库的 id/名称，也不回显跨库 meta 的字段。

import { specIncludes } from './scope.mjs'

const MAX_ASSERT_IDS = 50
const MAX_VISIBLE_NAMES = 20
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class PermissionError extends Error {
  code = 'PERMISSION_DENIED'

  constructor(reason) {
    super(`PERMISSION_DENIED: ${String(reason ?? 'permission denied')}`)
    this.name = 'PermissionError'
  }
}

/** 调用参数缺失/自相矛盾：不是权限拒绝，模型可当场修正后重试。 */
export class InvalidArgumentError extends Error {
  code = 'INVALID_ARGUMENT'

  constructor(reason) {
    super(`INVALID_ARGUMENT: ${String(reason ?? 'invalid argument')}`)
    this.name = 'InvalidArgumentError'
  }
}

/** @returns {InvalidArgumentError} */
export function invalid(reason) {
  return new InvalidArgumentError(reason)
}

/**
 * @param {string} reason 不含知识库名称/ID 的简短原因
 * @returns {PermissionError}
 */
export function denied(reason) {
  return new PermissionError(reason)
}

/**
 * 仅保留 spec 允许的知识库（保持对象引用，不复制）。
 * @param {unknown[]} kbs
 * @param {unknown} spec
 * @returns {any[]}
 */
export function filterKbs(kbs, spec) {
  if (!Array.isArray(kbs)) return []
  return kbs.filter((kb) => specIncludes(spec, kb))
}

/**
 * @param {unknown} spec
 * @param {{ id?: unknown, name?: unknown }} kb
 * @param {string} action
 */
export function assertKb(spec, kb, action) {
  if (!specIncludes(spec, kb)) throw denied(action)
}

/**
 * @param {any} meta 知识库文档元数据；必须含 knowledge_base_id
 * @param {unknown} spec
 * @param {string} action
 */
export function assertKnowledge(meta, spec, action) {
  if (meta === null || typeof meta !== 'object') throw denied('document not accessible')
  const kbId = meta.knowledge_base_id
  if (typeof kbId !== 'string' || kbId.trim() === '') throw denied('document not accessible')
  const kbName = meta.knowledge_base_name ?? meta.kb_name
  assertKb(spec, typeof kbName === 'string' && kbName.trim() !== '' ? { id: kbId, name: kbName } : { id: kbId }, action)
}

/**
 * 批量断言文档归属；任一取不到或越权则整体拒绝。
 * @param {unknown} ids
 * @param {unknown} spec
 * @param {{ getKnowledge: (id: string) => Promise<any> }} client
 * @param {string} action
 * @returns {Promise<any[]>} 与输入顺序一致的 metas
 */
export async function assertKnowledgeIDs(ids, spec, client, action) {
  if (!Array.isArray(ids) || typeof client?.getKnowledge !== 'function') throw denied(action)
  const wanted = ids
    .filter((id) => typeof id === 'string' && id.trim() !== '')
    .slice(0, MAX_ASSERT_IDS)
  if (wanted.length === 0) throw denied('document not accessible')

  const metas = []
  for (const id of wanted) {
    let meta
    try {
      meta = await client.getKnowledge(id)
    } catch {
      throw denied(action)
    }
    assertKnowledge(meta, spec, action)
    metas.push(meta)
  }
  return metas
}

function catalogOf(raw) {
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw?.data)) return raw.data
  if (Array.isArray(raw?.knowledge_bases)) return raw.knowledge_bases
  return []
}

/**
 * 在有权限的目录内解析请求目标库。不可见库既不参与匹配，也不出现在错误消息里。
 * @param {{ requested?: unknown, defaultKb?: unknown, spec: unknown, client: { listKbsRaw: () => Promise<any> } }} options
 * @returns {Promise<any>} 目录中的知识库条目
 */
export async function resolveKbTarget({ requested, defaultKb, spec, client }) {
  if (typeof client?.listKbsRaw !== 'function') throw denied('knowledge base lookup unavailable')
  const raw = String(requested ?? '').trim()
  const target = raw === '' ? String(defaultKb ?? '').trim() : raw
  if (target === '') {
    throw invalid(
      'knowledge_base is required because this scope has no default KB; pass a KB id or name from list_kbs'
    )
  }

  let catalog
  try {
    catalog = catalogOf(await client.listKbsRaw())
  } catch {
    throw denied('knowledge base lookup failed')
  }
  const visible = filterKbs(catalog, spec)

  if (UUID.test(target)) {
    const id = target.toLowerCase()
    const found = visible.find((kb) => String(kb?.id ?? '').trim().toLowerCase() === id)
    if (found !== undefined) return found
  } else {
    const name = target.toLowerCase()
    const found = visible.find((kb) => {
      const kbName = String(kb?.name ?? '').trim().toLowerCase()
      const kbId = String(kb?.id ?? '').trim().toLowerCase()
      return kbName === name || kbId === name
    })
    if (found !== undefined) return found
  }

  const names = visible
    .map((kb) => kb?.name)
    .filter((name) => typeof name === 'string' && name.trim() !== '')
    .slice(0, MAX_VISIBLE_NAMES)
  throw denied(`unknown knowledge base${names.length > 0 ? `; available: ${names.join(', ')}` : ''}`)
}

/**
 * @param {unknown} isDirect
 * @returns {boolean}
 */
export function canDelete(isDirect) {
  return isDirect !== false
}
