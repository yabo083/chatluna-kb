// chatluna-kb — WeKnora 知识库的 ChatLuna v2 接入点（REST，无 MCP）。
//
// 工具面（3 个工具，按风险分层）：
//   kb_read   常驻 deferred:false，effect=read   list_kbs / list_docs / search / toc / read
//   kb_write  按需 deferred:true， effect=write  ingest_file / ingest_text / ingest_url
//   kb_manage 按需 deferred:true， effect=write  reparse / delete
//
// 权限不变量（改代码前先读）：
// - 每次 run(input, call) 第一步 `scopeFor(call)`：先 resolveScope，再用 60s 缓存的库目录把
//   三类白名单归一到知识库 ID（WeKnora 文档 meta 的 knowledge_base_name 为空），后续访问均以该 scope 为准。
// - list_kbs 只返回 filterKbs 后的可见库，连不可见库的名称/数量都不暴露。
// - 传入的 knowledge_base 必须经 resolveKbTarget + assertKb；knowledge_id 必须先 getKnowledge
//   再按 meta.knowledge_base_id 做 assertKnowledge，杜绝跨库 IDOR 越权。
// - search 的 knowledge_ids 先经 assertKnowledgeIDs 整体校验，任一越权即整次拒绝。
// - 群聊 delete 一律先 canDelete 拒绝，再进行文档级鉴权。
// - PermissionError 原样向上抛，绝不吞掉或改写为普通错误。
// - 工具输出有界：list_kbs ≤50；其余上限由 client 层统一保证（search ≤30/≤700 字，read ≤8000 字）。
//
// 运行模式（Phase 3；schema 默认 managed-lite）：
// - managed-lite（默认）：插件托管 weknora-lite 子进程（仅 127.0.0.1:port）。启动在 ctx.effect 里异步执行，
//   不阻塞插件加载；任何启动/引导失败只写 runtime.lastError，绝不向 apply 抛出。
// - external：只连 config.baseUrl，绝不 spawn 子进程；WebUI 反代与写权限规则文件仍可用。
// - 客户端惰性构造（getClient）：baseUrl / apiKeyFile / kbId 每次变化后重建，external 用配置值，
//   managed 用 ensureBootstrap 的结果（baseUrl + 凭据文件 + 默认知识库）。
// - 规则单一真源：<dataDir>/rules.json 存在即优先，缺失/损坏回退 config.rules；saveRules 原子写 0600。
//
// 检索重排（kb_read search）：
// - 重排服务是软引用 `ctx.get('chatluna').rerank`，绝不写进 inject；服务缺失、超时、熔断或分数
//   不合契约时一律回退 WeKnora RRF，检索永不因此失败，插件加载也永不被阻塞。
// - 权限（scopeFor → target/assertKb/assertKnowledgeIDs）全部先于 client.search 执行；
//   PermissionError 在重排之前抛出，绝不被降级或吞掉。
//
// 安装向导（Phase 4，仅 managed-lite）：
// - 安装器 createInstaller 负责下载/校验/解包到 <dataDir>/weknora-lite；未安装时 bootEngine 不 spawn。
// - /kb-admin/* 提供上传与状态端点，鉴权与 /kb-proxy 一致（cookie 或 bearer）。
// - Embedding 由向导测试并写入 <dataDir>/embedding.json（0600，密钥单独 0600 文件），重启生效。
import { randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { access, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { Schema } from '@chatluna/schema'
import { defineTool } from '@chatluna/tool'
import { createClient } from './src/client.mjs'
import { createReranker } from './src/rerank.mjs'
import { createEngineManager } from './src/engine/manager.mjs'
import { createSystemdController } from './src/engine/systemd.mjs'
import { ensureBootstrap } from './src/engine/bootstrap.mjs'
import { registerKbProxy } from './src/proxy/webui-proxy.mjs'
import { registerKbWebUI } from './src/webui/server.mjs'
import { registerInstallRoutes, createInstallStatusBridge } from './src/webui/install-routes.mjs'
import { registerModelRoutes } from './src/webui/model-routes.mjs'
import { createModelBridge } from './src/webui/models.mjs'
import { createInstaller, DEFAULT_RELEASE_MANIFEST_URL, engineBinaryName, platformInfo } from './src/engine/installer.mjs'
import { detectEnvironment } from './src/engine/runtime-probe.mjs'
import { createOcrPackManager, DEFAULT_OCR_MANIFEST_URL } from './src/engine/ocr-pack.mjs'
import { resolveScope } from './src/policy/scope.mjs'
import {
  denied,
  filterKbs,
  assertKb,
  assertKnowledge,
  assertKnowledgeIDs,
  resolveKbTarget,
  canDelete
} from './src/policy/acl.mjs'

export const name = 'chatluna-kb'
export const inject = ['tools', 'permissions']

const LIST_MAX = 50
const CATALOG_TTL_MS = 60_000
// Windows 没有 /root：默认数据根优先 LOCALAPPDATA，其次 APPDATA，最后用户目录。
// 其余平台保持历史上的 /root/chatluna/data 不变。
function platformDataRoot(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return '/root/chatluna/data'
  const appData = String(env.LOCALAPPDATA ?? '').trim() || String(env.APPDATA ?? '').trim()
  if (appData !== '') return appData
  const home = String(env.USERPROFILE ?? '').trim() || homedir()
  return join(home, 'AppData', 'Local')
}

export function resolveDataDir(platform = process.platform, env = process.env) {
  return join(platformDataRoot(platform, env), 'chatluna-kb')
}

// systemd 只存在于 Linux：Windows 上显式 mode=systemd 一律回退到插件托管的 managed-lite。
export function resolveMode(requested, platform = process.platform) {
  const mode = requested === 'external' || requested === 'systemd' || requested === 'managed-lite'
    ? requested
    : 'managed-lite'
  return mode === 'systemd' && platform === 'win32' ? 'managed-lite' : mode
}

const DEFAULT_DATA_DIR = resolveDataDir()
const DEFAULT_MEDIA_DIR = join(platformDataRoot(), 'chatluna', 'platform-media')
const DEFAULT_BINARY_PATH = join(DEFAULT_DATA_DIR, 'weknora-lite', engineBinaryName())
// chatluna.yml 残留的旧 8891 时代默认值：只有配置仍等于这些历史值时才允许 dataDir 覆盖。
const HISTORICAL_API_KEY_FILE = '/root/.weknora-ingest-key'
const HISTORICAL_KB_ID = '711dabcf-90e5-4b40-bf81-62c26b7eccf3'
const HEALTH_TTL_MS = 5_000
const HEALTH_TIMEOUT_MS = 2_000
const LOG_MAX = 200
const RULES_TTL_MS = 5_000
/** 安装进度事件；安装器状态变化时 emit，WebUI 状态订阅据此重推。 */
const INSTALL_EVENT = 'chatluna-kb/install'
/** 离线包上传上限（流式落盘，超过即拒绝）。 */
const INSTALL_UPLOAD_MAX = 512 * 1024 * 1024
/** Embedding 连通性测试超时。 */
const EMBEDDING_TEST_TIMEOUT_MS = 15_000
/** 默认 OCR 组件发布清单的 Ed25519 公钥（base64 SPKI DER）。私钥绝不入库。 */
const OCR_PUBLIC_KEY = 'MCowBQYDK2VwAyEAEc+SyRMRrVTE7fMZuvc9ZQFeFx7cxQeEZLX6C/9733k='

const oneLine = (err) => {
  const text = (err instanceof Error ? err.message : String(err ?? '')).replace(/\s+/g, ' ').trim()
  return text.length <= LOG_MAX ? text : text.slice(0, LOG_MAX - 1) + '…'
}
const normalizeBaseUrl = (value) => String(value ?? '').trim().replace(/\/+$/, '')

const clip = (text, max) => {
  const value = typeof text === 'string' ? text : ''
  return value.length <= max ? value : value.slice(0, max) + '…'
}

function headerOf(req, name) {
  const headers = req?.headers
  if (headers === undefined || headers === null) return null
  if (typeof headers.get === 'function') return headers.get(name)
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) return headers[key]
  return null
}

// 复用 WebUI 登录判定（与 /kb-proxy 一致）：cookie 会话优先，其次 access token。
// 只返回布尔值；token/cookie 绝不写日志。
function isWebuiAuthorized(context, req, logger) {
  const server = context?.chatluna_server
  if (server === undefined || server === null) return false
  try {
    if (server.verifyCookie(req)) return true
  } catch {
    // 畸形 cookie 回退到 bearer 判定
  }
  const authorization = headerOf(req, 'authorization')
  if (typeof authorization !== 'string') return false
  const match = /^bearer\s+(.+)$/i.exec(authorization.trim())
  if (match === null) return false
  const token = match[1].trim()
  if (token === '') return false
  const from = req?._req?.socket?.remoteAddress ?? ''
  try {
    if (server.auth.verify(token)) return true
  } catch {}
  try {
    if (server.auth.check(token, from)) return true
  } catch (err) {
    logger?.warn?.(`kb-admin: access token rejected (${err?.code ?? 'invalid-token'})`)
  }
  return false
}

// 阶段错误只回一行、≤200 字；显式擦除密钥与常见 sk- 形态。
function sanitizeError(err, secret) {
  let text = oneLine(err)
  if (typeof secret === 'string' && secret !== '') text = text.split(secret).join('***')
  text = text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
  return clip(text, 200)
}

// WeKnora returns knowledge_base_name="" on document metadata, so a rule written
// with a KB name can never match meta.knowledge_base_id. Canonicalize every spec
// to catalog IDs before it reaches filterKbs/assert*: '*' stays '*', IDs survive,
// names become the matching ID, anything absent from the catalog is dropped.
// Catalog caching is 60s: a KB created after a load stays invisible for at most
// one minute (and resolveKbTarget re-lists, so writes resolve fresh).
function canonicalizeSpec(spec, catalog) {
  const list = Array.isArray(catalog) ? catalog : []
  const entries = Array.isArray(spec) ? spec : spec === undefined || spec === null ? [] : [spec]
  const out = []
  const seen = new Set()
  for (const entry of entries) {
    const text = String(entry ?? '').trim()
    if (text === '') continue
    if (text === '*') return ['*']
    let kb = list.find((item) => String(item?.id ?? '').trim() === text)
    if (kb === undefined) {
      const lower = text.toLowerCase()
      kb = list.find((item) => String(item?.name ?? '').trim().toLowerCase() === lower)
    }
    if (kb === undefined) continue
    const id = String(kb.id ?? '').trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

// ---- Embedding 覆盖配置：<dataDir>/embedding.json 由安装向导写入，优先于 chatluna.yml ----
function normalizeEmbedding(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out = {}
  for (const key of ['baseUrl', 'model', 'apiKeyFile']) {
    const text = String(value[key] ?? '').trim()
    if (text !== '') out[key] = text
  }
  const dimension = Number(value.dimension)
  if (Number.isFinite(dimension) && dimension > 0) out.dimension = Math.trunc(dimension)
  return Object.keys(out).length === 0 ? undefined : out
}

function readEmbeddingOverride(dataDir) {
  try {
    return normalizeEmbedding(JSON.parse(readFileSync(join(dataDir, 'embedding.json'), 'utf8')))
  } catch {
    return undefined
  }
}

/** 只读探测：文件可读才视为可用凭据，不跟随写入，也不改变权限。 */
function isReadableFile(path) {
  try {
    accessSync(path, constants.R_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** 读取 install/bootstrap 产物；缺失或损坏一律返回 null，不抛给 apply。 */
function readBootstrapRecord(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export const Config = Schema.object({
  mode: Schema.union([Schema.const('external'), Schema.const('managed-lite'), Schema.const('systemd')])
    .default('managed-lite')
    .label('运行模式（external 连已有 WeKnora；managed-lite 由插件托管；systemd 由独立 systemd 服务托管）'),
  systemdUnit: Schema.string()
    .default('weknora-lite-kb.service')
    .label('systemd 独立服务 unit（仅 mode=systemd，必须为白名单内的 *.service）'),
  releaseManifestUrl: Schema.string()
    .default(DEFAULT_RELEASE_MANIFEST_URL)
    .label('安装包发布清单 URL（release.json；默认 GitHub releases latest）'),
  installMirrors: Schema.array(Schema.string())
    .default([])
    .label('安装包/清单镜像列表（可含 {url} 占位符）'),
  ocrManifestUrl: Schema.string()
    .default(DEFAULT_OCR_MANIFEST_URL)
    .label('OCR 组件签名发布清单 URL（默认 GitHub releases latest；仅 managed-lite 使用）'),
  pluginVersion: Schema.string()
    .default('')
    .label('插件版本（可选；用于校验发布清单 minPluginVersion）'),
  tessdataDir: Schema.string()
    .default('')
    .label('Tesseract 语言包目录（可选；留空使用 tesseract 自身默认，不再自动搜索引擎目录）'),
  engine: Schema.object({
    binaryPath: Schema.string().default(DEFAULT_BINARY_PATH).label('Lite 二进制路径（默认取 dataDir 下的安装产物）'),
    cwd: Schema.string().label('Lite 子进程工作目录（可选，默认继承插件进程）'),
    dataDir: Schema.string().default(DEFAULT_DATA_DIR).label('Lite 数据目录'),
    port: Schema.natural().default(18891).label('Lite 监听端口（仅 127.0.0.1）'),
    startupTimeoutMs: Schema.natural().default(60_000).label('启动就绪超时 ms'),
    shutdownTimeoutMs: Schema.natural().default(15_000).label('优雅退出超时 ms'),
    restartBaseMs: Schema.natural().default(1_000).label('崩溃重启退避基数 ms'),
    restartMaxMs: Schema.natural().default(30_000).label('崩溃重启退避上限 ms')
  }).default({
    binaryPath: DEFAULT_BINARY_PATH,
    dataDir: DEFAULT_DATA_DIR,
    port: 18891,
    startupTimeoutMs: 60_000,
    shutdownTimeoutMs: 15_000,
    restartBaseMs: 1_000,
    restartMaxMs: 30_000
  }).label('Lite 引擎托管参数'),
  embedding: Schema.object({
    baseUrl: Schema.string().label('Embedding Base URL'),
    model: Schema.string().label('Embedding 模型名'),
    apiKeyFile: Schema.string().role('secret').label('Embedding API key 文件'),
    dimension: Schema.natural().label('Embedding 维度')
  }).label('托管模式 bootstrap 使用的 Embedding 模型（全可选）'),
  setupTokenFile: Schema.string().role('secret').label('Lite setup token 文件（可选，默认从数据目录推断）'),
  externalSessionTokenFile: Schema.string().role('secret').label('external 模式 WebUI 免登 token 文件（可选）'),
  baseUrl: Schema.string().default('http://127.0.0.1:8891').label('WeKnora 后端'),
  knowledgeBaseId: Schema.string().default('711dabcf-90e5-4b40-bf81-62c26b7eccf3').label('默认知识库 ID'),
  apiKeyFile: Schema.string().default('/root/.weknora-ingest-key').label('API key 文件').role('secret'),
  mediaDir: Schema.string().default(DEFAULT_MEDIA_DIR).label('媒体目录'),
  extraRoots: Schema.array(Schema.string()).default([]).label('额外允许目录'),
  maxMb: Schema.natural().default(50).label('单文件上限 MB'),
  folder: Schema.string().default('bot').label('入库子目录'),
  timeoutMs: Schema.natural().default(15_000).label('请求超时 ms'),
  connectTimeoutMs: Schema.natural().default(3000).label('连接超时 ms'),
  uploadTimeoutMs: Schema.natural().default(180_000).label('上传超时 ms'),
  publicKbs: Schema.array(Schema.string()).default([]).label('公开知识库（无规则时的默认可读白名单）'),
  rules: Schema.array(
    Schema.object({
      id: Schema.string().description('规则标识，仅用于匹配结果回显'),
      match: Schema.object({
        scene: Schema.union([Schema.const('all'), Schema.const('direct'), Schema.const('group')]).description('会话场景'),
        platform: Schema.string().description('平台名，如 onebot / discord'),
        guildId: Schema.string().description('群号'),
        userId: Schema.string().description('用户 ID'),
        minLevel: Schema.natural().description('最低权限等级 0-5')
      }),
      defaultKb: Schema.string().description('该场景的默认知识库（名称或 ID）'),
      readableKbs: Schema.array(Schema.string()).default([]).description('可读库白名单，* 表示全部'),
      writableKbs: Schema.array(Schema.string()).default([]).description('可写库白名单，空数组=只读'),
      manageableKbs: Schema.array(Schema.string()).default([]).description('可管理（重解析/删除）库白名单')
    })
  ).default([]).label('路由级权限分流规则'),
  rerank: Schema.object({
    enabled: Schema.boolean().default(true).description('是否在 kb_read 检索中启用二次重排'),
    model: Schema.string().default('@rerank').description('ChatLuna 重排模型地址（如 @rerank、xfyun-rerank:xop3qwen8breranker）'),
    candidateMultiplier: Schema.natural().default(3).description('重排前候选过采样倍数（1-6）'),
    minCandidates: Schema.natural().default(20).description('重排前最小候选数（5-50）'),
    maxCandidates: Schema.natural().default(50).description('单次送入重排的最大候选数（10-60）'),
    maxDocChars: Schema.natural().default(1200).description('单条候选送入重排的文本截断长度（200-4000）'),
    timeoutMs: Schema.natural().default(3500).description('单次重排超时毫秒（500-15000），超时自动回退 RRF'),
    maxConcurrency: Schema.natural().default(2).description('最大并发重排请求数（1-8），超出直通 RRF'),
    failureThreshold: Schema.natural().default(3).description('连续失败触发熔断阈值（1-10）'),
    cooldownMs: Schema.natural().default(60000).description('熔断冷却时间毫秒（5000-600000）')
  }).default({}).label('检索重排（可选；失败自动回退 WeKnora RRF）')
})

const kbArg = Schema.string().description(
  'knowledge base name or id. Must be inside the caller\'s allowed whitelist; omitted falls back to the route default.'
)

const readArgs = Schema.object({
  action: Schema.union([
    Schema.const('list_kbs').description('list accessible knowledge bases'),
    Schema.const('list_docs').description('list documents of a KB (page/page_size/keyword/parse_status)'),
    Schema.const('search').description('retrieve chunks in a KB (query_text, mode, limit, knowledge_ids)'),
    Schema.const('toc').description('outline a document by knowledge_id (headings and chunk ranges)'),
    Schema.const('read').description('read one document by knowledge_id (section or offset/limit, optional query)')
  ]).required().description('Which read operation to run.'),
  knowledge_base: kbArg,
  knowledge_id: Schema.string().description('toc/read: document id from list_docs or search.'),
  query_text: Schema.string().description('search: retrieval text (required there).'),
  query: Schema.string().description('read: in-document keyword filter; degrades to retrieval, not a full scan.'),
  mode: Schema.union([Schema.const('hybrid'), Schema.const('semantic'), Schema.const('keyword')]).description('search: retrieval mode, default hybrid.'),
  limit: Schema.natural().description('search: 1-30 hits; read: 1-20 chunks.'),
  offset: Schema.natural().description('read: chunk offset, default 0.'),
  section: Schema.string().description('read: heading title to read exactly that section (falls back to offset when omitted).'),
  knowledge_ids: Schema.array(Schema.string()).description('search: restrict to these document ids (each must be readable).'),
  rerank: Schema.boolean().description('search: false skips reranking for this call; true cannot override a plugin-level disabled setting.'),
  keyword: Schema.string().description('list_docs: filename/title filter.'),
  parse_status: Schema.union([Schema.const('pending'), Schema.const('processing'), Schema.const('completed'), Schema.const('failed')]).description('list_docs: parse status filter.'),
  page: Schema.natural().description('list_docs: 1-based page, default 1.'),
  page_size: Schema.natural().description('list_docs: 1-50 per page, default 20.')
})

const writeArgs = Schema.object({
  action: Schema.union([
    Schema.const('ingest_file').description('store an attachment/local document (file/title/folder)'),
    Schema.const('ingest_text').description('store Markdown text verbatim (title/content)'),
    Schema.const('ingest_url').description('import a web page or direct file URL (url/title)')
  ]).required().description('Which write operation to run.'),
  file: Schema.string().description('ingest_file: attachment name from the current message (/api/platform/media/<hash>.pdf or <hash>.pdf) or an absolute path inside the allowed roots.'),
  title: Schema.string().description('ingest_file/text/url: title or filename to store.'),
  folder: Schema.string().description('ingest_file: folder under the KB root, max 3 levels.'),
  content: Schema.string().description('ingest_text: Markdown body, stored verbatim.'),
  url: Schema.string().description('ingest_url: http(s) URL to import.'),
  knowledge_base: kbArg
})

const manageArgs = Schema.object({
  action: Schema.union([
    Schema.const('reparse').description('re-run parsing for one or more documents'),
    Schema.const('delete').description('delete a document (irreversible, async)'),
    Schema.const('create_kb').description('create a knowledge base (direct chat owner only: name, description)')
  ]).required().description('Which management operation to run.'),
  knowledge_id: Schema.string().description('reparse/delete: single document id.'),
  knowledge_ids: Schema.array(Schema.string()).description('reparse: batch document ids (max 200).'),
  name: Schema.string().description('create_kb: knowledge base name (required).'),
  description: Schema.string().description('create_kb: optional description.'),
  knowledge_base: kbArg
})

const need = (action, value, field) => {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  throw new Error(`action=${action} 需要 ${field}`)
}

export function apply(ctx, config) {
  const logger = typeof ctx.logger === 'function' ? ctx.logger('chatluna-kb') : (ctx.logger ?? console)
  // Windows 没有 systemd：mode=systemd 回退为插件托管的 managed-lite，绝不构造 systemd 控制器。
  const mode = resolveMode(config.mode, process.platform)
  if (config.mode === 'systemd' && mode !== 'systemd') {
    try {
      logger.warn?.('mode=systemd 在 Windows 上不可用，已回退为 managed-lite（不启动 systemd 单元）')
    } catch {
      // 日志失败不影响加载
    }
  }
  const managed = mode === 'managed-lite'
  const systemd = mode === 'systemd'
  const dataDir = String(config.engine?.dataDir ?? '').trim() || DEFAULT_DATA_DIR
  const runtime = {
    mode: systemd ? 'systemd' : managed ? 'managed-lite' : 'external',
    baseUrl: managed ? '' : normalizeBaseUrl(config.baseUrl),
    kbId: String(config.knowledgeBaseId ?? '').trim(),
    apiKeyFile: managed ? '' : String(config.apiKeyFile ?? '').trim(),
    embeddingModelId: '',
    tenantId: '',
    lastError: '',
    readyAt: 0
  }

  // bootstrap 读扁平键（dataDir/setupTokenFile/embedding/...），与 manager 共用同一份合并配置。
  const enginePort = Number(config.engine?.port) > 0 ? Math.trunc(Number(config.engine.port)) : 18891
  // systemd 单元固定监听 enginePort（默认 18891）；schema 的历史默认 8891 是旧 WeKnora 服务，
  // 未显式覆盖时不能沿用到独立单元模式。
  const configuredBaseUrl = normalizeBaseUrl(config.baseUrl)
  const systemdBaseUrl =
    configuredBaseUrl === '' || configuredBaseUrl === 'http://127.0.0.1:8891'
      ? `http://127.0.0.1:${enginePort}`
      : configuredBaseUrl
  if (systemd) runtime.baseUrl = systemdBaseUrl
  // systemd 独立服务的凭据与引导产物落在 <dataDir>：初始化与 bootSystemd 各同步一次。
  // 只读文件，绝不 spawn/systemctl start；显式新配置（非历史默认）一律优先，不覆盖。
  function resolveSystemdRuntime() {
    if (!systemd) return
    const keyFile = join(dataDir, 'api-key')
    if (
      (runtime.apiKeyFile === '' || runtime.apiKeyFile === HISTORICAL_API_KEY_FILE) &&
      isReadableFile(keyFile)
    ) {
      runtime.apiKeyFile = keyFile
    }
    const boot = readBootstrapRecord(join(dataDir, 'bootstrap.json'))
    if (boot === null) return
    const bootKbId = String(boot.kbId ?? '').trim()
    if (bootKbId !== '' && (runtime.kbId === '' || runtime.kbId === HISTORICAL_KB_ID)) {
      runtime.kbId = bootKbId
    }
    const bootEmbedding = String(boot.embeddingModelId ?? '').trim()
    if (bootEmbedding !== '' && runtime.embeddingModelId === '') runtime.embeddingModelId = bootEmbedding
    const bootTenant = String(boot.tenantId ?? '').trim()
    if (bootTenant !== '' && runtime.tenantId === '') runtime.tenantId = bootTenant
  }
  resolveSystemdRuntime()
  // 默认二进制跟随 dataDir（安装器目标）；显式配置（含历史上的 dist 路径）一律优先。
  const configuredBinary = String(config.engine?.binaryPath ?? '').trim()
  const binaryPath = configuredBinary !== '' && configuredBinary !== DEFAULT_BINARY_PATH
    ? configuredBinary
    : join(dataDir, 'weknora-lite', engineBinaryName())
  const engineConfig = { ...config, ...(config.engine ?? {}), binaryPath }
  // 安装向导写出的 <dataDir>/embedding.json 优先于 chatluna.yml 的 config.embedding，
  // 只有重启（restartManaged 重新 ensureBootstrap）才会读取新值。
  let embeddingOverride = readEmbeddingOverride(dataDir)
  const currentEmbedding = () => embeddingOverride ?? normalizeEmbedding(config.embedding)
  let bootConfig = { ...engineConfig, embedding: currentEmbedding() }

  let manager = null
  let startPromise = null
  let clientCache = null
  let rulesCache = { at: 0, mtimeMs: -1, rules: null }

  // 所有错误只落一行、截断 200 字；调用方不得传入 key/token 或响应体。
  const logError = (scope, err) => {
    const line = oneLine(err)
    try {
      if (typeof logger?.error === 'function') logger.error(`[${scope}] ${line}`)
      else console.error(`[chatluna-kb:${scope}] ${line}`)
    } catch {}
    return line
  }

  // 软引用 ChatLuna 重排服务：未安装/未配置时 reranker 会直接失败并回退 RRF，
  // 绝不加入强 inject，也不阻塞插件加载。
  const reranker = createReranker({
    config: config.rerank,
    logger,
    callRerank: async (query, documents, options) => {
      const chatluna = typeof ctx.get === 'function' ? ctx.get('chatluna') : undefined
      if (chatluna === undefined || typeof chatluna.rerank !== 'function') {
        // Message must match the reranker's deterministic classification so a missing
        // service opens the long circuit instead of retrying every search.
        const error = new Error('ChatLuna rerank model unavailable: service not installed')
        error.code = 'NoModelError'
        throw error
      }
      return chatluna.rerank(query, documents, options)
    }
  })
  ctx.effect(() => () => reranker.dispose())

  const emitStatus = () => {
    try {
      ctx.emit('chatluna-kb/status')
    } catch {}
  }

  const emitInstall = () => {
    try {
      ctx.emit(INSTALL_EVENT)
    } catch {}
  }

  // 安装器快照 → 事件桥：进度只推 install；进入终态（installed/failed/cancelled）或
  // installed 翻转时补推 status，同一结论只发一次，三条安装路径（一键/URL/离线上传）共用。
  const installEvents = createInstallStatusBridge({
    emitInstall,
    emitStatus,
    isInstalled: () => existsSync(binaryPath)
  })

  // ---- 可选签名 OCR 组件包（仅 managed：默认不安装任何系统 OCR 依赖） ----
  // 不在插件加载时联网；status()/resolveEnv() 只读 state.json，安装由 kb.install.deps 触发。
  let ocrPack = null
  if (managed) {
    try {
      ocrPack = createOcrPackManager({
        dataDir,
        manifestUrl: String(config.ocrManifestUrl ?? '').trim() || DEFAULT_OCR_MANIFEST_URL,
        mirrors: Array.isArray(config.installMirrors) ? config.installMirrors : [],
        publicKey: OCR_PUBLIC_KEY,
        logger,
        platform: process.platform,
        arch: process.arch
      })
    } catch (err) {
      ocrPack = null
      runtime.lastError = logError('ocr-pack', err)
    }
  }

  // 只读快照：绝不抛，供探测/状态/WebUI 共用。
  function ocrPackStatus() {
    if (ocrPack === null) {
      return {
        installed: false,
        mode: 'system',
        activeVersion: null,
        binDir: '',
        tessdataDir: '',
        languages: [],
        source: 'none'
      }
    }
    try {
      return ocrPack.status()
    } catch {
      return {
        installed: false,
        mode: 'system',
        activeVersion: null,
        binDir: '',
        tessdataDir: '',
        languages: [],
        source: 'none'
      }
    }
  }

  // 托管子进程 env：liteEnv 已合并 OCR 包变量；这里额外允许 engine.env 覆盖（端口仍固定）。
  function buildEngineEnv() {
    return {
      ...liteEnv(),
      ...(config.engine?.env && typeof config.engine.env === 'object' ? config.engine.env : {}),
      SERVER_PORT: String(enginePort)
    }
  }

  // ---- 安装器（仅 managed：负责下载/校验/解包到 <dataDir>/weknora-lite） ----
  let installer = null
  if (managed) {
    try {
      installer = createInstaller({
        dataDir,
        binaryDir: dirname(binaryPath),
        maxBytes: INSTALL_UPLOAD_MAX,
        releaseManifestUrl: config.releaseManifestUrl || DEFAULT_RELEASE_MANIFEST_URL,
        mirrors: Array.isArray(config.installMirrors) ? config.installMirrors : [],
        pluginVersion: String(config.pluginVersion ?? '').trim(),
        onStatus: (snap) => {
          installEvents.handleStatus(snap)
        },
        logger
      })
    } catch (err) {
      installer = null
      runtime.lastError = logError('installer', err)
    }
  }
  const installStatus = () =>
    installer !== null
      ? installer.status()
      : { supported: false, state: 'unavailable', installed: existsSync(binaryPath) }

  // OCR component changes can replace or delete the active version directory.
  // Windows cannot delete/replace a running executable, so stop the managed
  // child before touching the pack and start a fresh manager afterwards.
  async function stopEngineForOcr() {
    if (!managed || manager === null) return false
    if (startPromise !== null) {
      try {
        await startPromise
      } catch {}
    }
    let running = false
    try {
      running = manager.status?.()?.running === true
    } catch {}
    if (!running) return false
    try {
      await manager.stop()
    } catch {}
    runtime.baseUrl = ''
    runtime.readyAt = 0
    healthCache.at = 0
    return true
  }

  async function restartEngineForOcr(wasRunning) {
    if (!managed || manager === null) return false
    // 若正好在启动窗口内，先等它结束，避免两套管理器同时持有子进程。
    if (startPromise !== null) {
      try {
        await startPromise
      } catch {}
    }
    const previous = manager
    manager = createEngineManager(ctx, { ...engineConfig, env: buildEngineEnv() })
    try {
      await previous.stop()
    } catch {}
    if (wasRunning !== true) return false
    runtime.baseUrl = ''
    runtime.readyAt = 0
    await startEngine()
    return true
  }

  // 安装/移除 OCR 组件包：非阻塞失败只会让 OCR 保持未就绪，绝不影响核心引擎。
  async function installDeps() {
    if (ocrPack === null) {
      return {
        ok: false,
        installed: false,
        mode: ocrPackStatus().mode,
        code: 'NOT_MANAGED',
        message: '当前模式不支持 OCR 组件包安装（仅 managed-lite）'
      }
    }
    const wasRunning = await stopEngineForOcr()
    let result
    try {
      result = await ocrPack.installFromRelease()
    } catch (err) {
      invalidateEnvProbe()
      emitStatus()
      try {
        await restartEngineForOcr(wasRunning)
      } catch (restartErr) {
        runtime.lastError = logError('ocr-restart', restartErr)
      }
      return {
        ok: false,
        installed: false,
        mode: ocrPackStatus().mode,
        code: typeof err?.code === 'string' ? err.code : 'INSTALL_FAILED',
        message: `OCR 组件安装失败：${sanitizeError(err)}`
      }
    }
    invalidateEnvProbe()
    emitStatus()
    try {
      await restartEngineForOcr(wasRunning)
    } catch (err) {
      runtime.lastError = logError('ocr-restart', err)
    }
    return { ...result, ok: result?.ok !== false }
  }

  async function removeOcr() {
    if (ocrPack === null) {
      return {
        ok: false,
        installed: false,
        mode: ocrPackStatus().mode,
        code: 'NOT_MANAGED',
        message: '当前模式不支持 OCR 组件包移除（仅 managed-lite）'
      }
    }
    const wasRunning = await stopEngineForOcr()
    let result
    try {
      result = await ocrPack.remove()
    } catch (err) {
      invalidateEnvProbe()
      emitStatus()
      try {
        await restartEngineForOcr(wasRunning)
      } catch (restartErr) {
        runtime.lastError = logError('ocr-restart', restartErr)
      }
      return {
        ok: false,
        installed: false,
        mode: ocrPackStatus().mode,
        code: typeof err?.code === 'string' ? err.code : 'REMOVE_FAILED',
        message: `OCR 组件移除失败：${sanitizeError(err)}`
      }
    }
    invalidateEnvProbe()
    emitStatus()
    try {
      await restartEngineForOcr(wasRunning)
    } catch (err) {
      runtime.lastError = logError('ocr-restart', err)
    }
    return { ...result, ok: result?.ok !== false }
  }

  // ---- 运行环境探测（只读、60s 缓存；状态快照与 kb.detect 共用） ----------
  const ENV_PROBE_TTL_MS = 60_000
  const envProbe = { key: '', at: 0, promise: null }
  const tessdataConfig = String(config.tessdataDir ?? '').trim()

  function invalidateEnvProbe() {
    envProbe.key = ''
    envProbe.at = 0
    envProbe.promise = null
  }

  function probeEnvironment() {
    const pack = ocrPackStatus()
    const packMode = pack.mode === 'pack' && pack.installed === true ? 'pack' : 'system'
    const effectiveTessdata = packMode === 'pack' ? pack.tessdataDir : tessdataConfig
    const key = [
      binaryPath,
      dataDir,
      tessdataConfig,
      packMode,
      pack.activeVersion ?? '',
      pack.binDir ?? '',
      pack.tessdataDir ?? ''
    ].join('|')
    if (envProbe.promise !== null && envProbe.key === key && Date.now() - envProbe.at < ENV_PROBE_TTL_MS) {
      return envProbe.promise
    }
    const pending = detectEnvironment({
      binaryPath,
      dataDir,
      tessdataDir: effectiveTessdata,
      ocrBinDir: packMode === 'pack' ? pack.binDir : undefined,
      ocrMode: packMode,
      ocrSource: packMode === 'pack' ? 'pack' : undefined
    }).catch((err) => {
      // 探测失败只降级为未知字段，绝不影响状态/安装动作。
      runtime.lastError = runtime.lastError || logError('probe', err)
      const fallback = platformInfo(process.platform, process.arch)
      return {
        platform: process.platform,
        arch: process.arch,
        platformKey: fallback.key,
        supported: fallback.supported,
        binary: { path: binaryPath, installed: existsSync(binaryPath), executable: false, version: null },
        engineInstalled: existsSync(binaryPath),
        tesseractFound: false,
        pdftoppmFound: false,
        tessdataDir: effectiveTessdata,
        tessdataReady: false,
        tessdataLanguages: [],
        ocr: {
          ready: false,
          engine: 'tesseract',
          mode: packMode,
          source: packMode === 'pack' ? 'pack' : 'none',
          state: 'not_installed',
          binDir: '',
          tessdataDir: effectiveTessdata,
          tesseractFound: false,
          pdftoppmFound: false,
          tesseractPath: null,
          pdftoppmPath: null,
          languages: [],
          missingLanguages: ['chi_sim', 'eng']
        }
      }
    })
    envProbe.key = key
    envProbe.at = Date.now()
    envProbe.promise = pending
    return pending
  }

  // ---- 独立 systemd 单元控制器（仅 systemd：不 spawn，只做白名单 systemctl/journalctl） ----
  let systemdController = null
  if (systemd) {
    const unit = String(config.systemdUnit ?? '').trim() || 'weknora-lite-kb.service'
    try {
      systemdController = createSystemdController(
        { unit, baseUrl: systemdBaseUrl, allowedUnits: [unit], healthTimeoutMs: 3_000, logsLimit: 100 },
        { logger }
      )
    } catch (err) {
      systemdController = null
      runtime.lastError = logError('systemd', err)
    }
  }

  // ---- 惰性客户端：baseUrl / 凭据文件 / 默认库变化时才重建 ---------------
  function getClient() {
    if (runtime.baseUrl === '') {
      throw new Error(`知识库引擎尚未就绪${runtime.lastError ? `：${runtime.lastError}` : ''}`)
    }
    const keyFile = runtime.apiKeyFile || config.apiKeyFile
    const kbId = runtime.kbId || config.knowledgeBaseId
    if (
      clientCache !== null &&
      clientCache.baseUrl === runtime.baseUrl &&
      clientCache.apiKeyFile === keyFile &&
      clientCache.kbId === kbId
    ) {
      return clientCache.client
    }
    clientCache = {
      baseUrl: runtime.baseUrl,
      apiKeyFile: keyFile,
      kbId,
      client: createClient(ctx, {
        ...config,
        baseUrl: runtime.baseUrl,
        apiKeyFile: keyFile,
        knowledgeBaseId: kbId,
        reranker
      })
    }
    return clientCache.client
  }
  // 工具里直接调 client.<method>；Proxy 保证真实客户端只在第一次使用时构造。
  const client = new Proxy({}, { get: (_target, prop) => getClient()[prop] })

  // ---- 权限规则：rules.json 为唯一真源，缺失/损坏回退 config.rules --------
  // 规则文件恒落在 dataDir（两种模式一致），首次保存时懒创建目录。
  const rulesFile = () => join(dataDir, 'rules.json')
  const fallbackRules = () => (Array.isArray(config.rules) ? config.rules : [])

  function readRules() {
    const file = rulesFile()
    let stat = null
    try {
      stat = statSync(file)
    } catch {}
    if (stat === null) {
      rulesCache = { at: 0, mtimeMs: -1, rules: null }
      return fallbackRules()
    }
    if (
      rulesCache.rules !== null &&
      rulesCache.mtimeMs === stat.mtimeMs &&
      Date.now() - rulesCache.at < RULES_TTL_MS
    ) {
      return rulesCache.rules
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rules) ? parsed.rules : null
      if (list === null) throw new Error('rules.json 顶层必须是数组或 { rules: [] }')
      rulesCache = { at: Date.now(), mtimeMs: stat.mtimeMs, rules: list }
      return list
    } catch (err) {
      logError('rules', new Error(`读取 ${file} 失败，回退 config.rules：${oneLine(err)}`))
      rulesCache = { at: 0, mtimeMs: -1, rules: null }
      return fallbackRules()
    }
  }

  async function saveRules(next) {
    if (!Array.isArray(next)) throw new Error('rules 必须是数组')
    const file = rulesFile()
    await mkdir(dirname(file), { recursive: true })
    const body = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), rules: next }, null, 2) + '\n'
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, body, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, file)
    let mtimeMs = -1
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {}
    rulesCache = { at: Date.now(), mtimeMs, rules: next }
    emitStatus()
    return next
  }

  const scopeConfig = () => ({
    ...config,
    rules: readRules(),
    knowledgeBaseId: runtime.kbId || config.knowledgeBaseId
  })

  // ---- 状态快照：external 的 /health 5 秒缓存，绝不每帧打后端 -------------
  const healthCache = { baseUrl: '', at: 0, value: null }
  async function probeHealth() {
    const base = runtime.baseUrl
    if (base === '') return { ok: false, status: 0, at: Date.now() }
    if (healthCache.baseUrl === base && Date.now() - healthCache.at < HEALTH_TTL_MS) return healthCache.value
    let value
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })
      value = { ok: res.ok, status: res.status, at: Date.now() }
    } catch (err) {
      value = { ok: false, status: 0, at: Date.now(), error: oneLine(err) }
    }
    healthCache.baseUrl = base
    healthCache.at = Date.now()
    healthCache.value = value
    return value
  }

  async function statusSnapshot() {
    const env = await probeEnvironment()
    const pack = ocrPackStatus()
    const shared = {
      mode: runtime.mode,
      managed: managed || systemd,
      baseUrl: runtime.baseUrl,
      kbId: runtime.kbId,
      apiKeyFile: runtime.apiKeyFile,
      embeddingModelId: runtime.embeddingModelId,
      tenantId: runtime.tenantId,
      lastError: runtime.lastError,
      readyAt: runtime.readyAt,
      installed: existsSync(binaryPath),
      install: installStatus(),
      // 运行环境/OCR 只读探测：字段与 kb.detect 保持一致，60s 缓存。
      platform: env.platform,
      arch: env.arch,
      platformKey: env.platformKey,
      tesseractFound: env.tesseractFound,
      pdftoppmFound: env.pdftoppmFound,
      tessdataDir: env.tessdataDir,
      tessdataReady: env.tessdataReady,
      tessdataLanguages: env.tessdataLanguages,
      ocr: { ...env.ocr, pack, version: pack.activeVersion ?? '' },
      ocrPack: pack,
      releaseManifestUrl: String(config.releaseManifestUrl || DEFAULT_RELEASE_MANIFEST_URL),
      // 只读安装器清单缓存（detect/安装后刷新），状态快照本身不发网络请求。
      release: installer !== null
        ? installer.releaseSnapshot()
        : {
            manifestUrl: String(config.releaseManifestUrl || DEFAULT_RELEASE_MANIFEST_URL),
            cached: false,
            ok: null,
            available: null,
            code: 'INSTALLER_UNAVAILABLE'
          },
      // 向导 Embedding 步骤读取；只含 baseUrl/model/apiKeyFile/dimension，无 key 字节。
      embedding: currentEmbedding() ?? null
    }
    if (systemd) {
      const unit = String(config.systemdUnit ?? '').trim() || 'weknora-lite-kb.service'
      let engineStatus
      if (systemdController === null) {
        engineStatus = {
          mode: 'systemd',
          unit,
          running: false,
          healthy: false,
          logs: [],
          lastError: runtime.lastError || 'systemd controller 不可用'
        }
      } else {
        engineStatus = await systemdController.status()
      }
      // 状态来自 systemctl；失败时保留一行脱敏错误供工具与 WebUI 展示。
      if (!engineStatus.running) runtime.lastError = engineStatus.lastError || '独立服务未运行'
      else runtime.lastError = engineStatus.lastError || ''
      return {
        ...shared,
        ...engineStatus,
        mode: 'systemd',
        managed: true,
        baseUrl: runtime.baseUrl || engineStatus.baseUrl || '',
        port: enginePort,
        unit: engineStatus.unit || unit,
        logs: Array.isArray(engineStatus.logs) ? engineStatus.logs : [],
        updatedAt: Date.now()
      }
    }
    if (!managed) {
      const health = await probeHealth()
      return { ...shared, running: health.ok, health, logs: [], updatedAt: Date.now() }
    }
    const engineStatus = typeof manager?.status === 'function' ? (manager.status() ?? {}) : {}
    // 日志尾部给 WebUI 引擎页看；manager 的 ring 本身有上限，50 行是有界视图。
    let logs = []
    try {
      const tail = manager?.logs?.(50)
      if (Array.isArray(tail)) logs = tail
    } catch {}
    return {
      ...engineStatus,
      ...shared,
      baseUrl: runtime.baseUrl || normalizeBaseUrl(engineStatus.baseUrl),
      running: engineStatus.running === true || runtime.baseUrl !== '',
      logs,
      updatedAt: Date.now()
    }
  }

  // ---- 托管生命周期（仅 managed-lite） ----------------------------------
  // weknora-lite 只认环境变量：数据目录、sqlite、本地存储、setup token 与签名密钥都在这里
  // 定死并由 manager 透传。秘密只落 <dataDir>/*.secret 形式的 0600 文件，不写 config、不打印。
  function liteEnv() {
    mkdirSync(dataDir, { recursive: true })
    const readOrCreate = (path, bytes) => {
      try {
        const value = readFileSync(path, 'utf8').trim()
        if (value !== '') return value
      } catch {}
      const value = randomBytes(bytes).toString('hex')
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, value + '\n', { mode: 0o600 })
      try {
        chmodSync(path, 0o600)
      } catch {}
      return value
    }
    const configuredSetupFile = String(config.setupTokenFile ?? '').trim()
    const setupToken = readOrCreate(configuredSetupFile === '' ? join(dataDir, 'setup-token') : configuredSetupFile, 32)
    // OCR 环境只在有效组件包存在时注入；系统模式绝不设置，避免遮蔽 PATH 探测。
    const ocrEnv = ocrPack !== null ? ocrPack.resolveEnv() : {}
    return {
      WEKNORA_KB_ONLY: 'true',
      DB_DRIVER: 'sqlite',
      DB_PATH: join(dataDir, 'weknora.db'),
      RETRIEVE_DRIVER: 'sqlite',
      STORAGE_TYPE: 'local',
      LOCAL_STORAGE_BASE_DIR: join(dataDir, 'files'),
      STREAM_MANAGER_TYPE: 'memory',
      SERVER_HOST: '127.0.0.1',
      SERVER_PORT: String(enginePort),
      WEKNORA_LITE_SETUP_TOKEN: setupToken,
      JWT_SECRET: readOrCreate(join(dataDir, 'jwt-secret'), 32),
      SYSTEM_AES_KEY: readOrCreate(join(dataDir, 'system-aes-key'), 32),
      ...ocrEnv
    }
  }

  function applyBootstrap(boot) {
    const current = typeof manager?.status === 'function' ? (manager.status() ?? {}) : {}
    const base = normalizeBaseUrl(boot?.baseUrl || current.baseUrl || runtime.baseUrl)
    if (base !== '') runtime.baseUrl = base
    const kbId = String(boot?.kbId ?? '').trim()
    if (kbId !== '') runtime.kbId = kbId
    const keyFile = String(boot?.apiKeyFile ?? '').trim()
    if (keyFile !== '') runtime.apiKeyFile = keyFile
    if (boot?.embeddingModelId !== undefined && boot?.embeddingModelId !== null) {
      runtime.embeddingModelId = String(boot.embeddingModelId)
    }
    if (boot?.tenantId !== undefined && boot?.tenantId !== null) runtime.tenantId = String(boot.tenantId)
    runtime.readyAt = Date.now()
  }

  async function bootEngine() {
    // 未安装时绝不 spawn，也不进入 ensureBootstrap：向导装好后再点启动/自动拉起。
    if (!existsSync(binaryPath)) {
      runtime.lastError = '引擎未安装：请在知识库页面完成安装向导'
      emitStatus()
      return
    }
    try {
      await manager.start()
      const boot = await ensureBootstrap({ manager, config: bootConfig, logger })
      applyBootstrap(boot)
      runtime.lastError = ''
      healthCache.at = 0
    } catch (err) {
      // 绝不向 apply 抛出：引擎起不来时插件仍可加载，工具调用给出明确错误。
      runtime.lastError = logError('engine', err)
    } finally {
      emitStatus()
    }
  }

  // systemd 模式：启动时只确认独立服务健康，绝不 systemctl start/stop（生命周期归 systemd）。
  async function bootSystemd() {
    resolveSystemdRuntime()
    if (systemdController === null) {
      runtime.lastError = runtime.lastError || 'systemd controller 不可用'
      emitStatus()
      return
    }
    try {
      const status = await systemdController.status()
      if (status.baseUrl) runtime.baseUrl = normalizeBaseUrl(status.baseUrl) || runtime.baseUrl
      if (status.healthy) {
        runtime.lastError = ''
        runtime.readyAt = Date.now()
      } else if (status.running) {
        runtime.lastError = status.lastError || '独立服务已运行但健康检查失败'
      } else {
        runtime.lastError = status.lastError || `独立服务未运行（${status.unit}）`
      }
    } catch (err) {
      runtime.lastError = logError('systemd', err)
    } finally {
      // bootstrap/api-key 可能由外部引导在启动窗口内补齐，收尾再同步一次。
      resolveSystemdRuntime()
      emitStatus()
    }
  }

  function startEngine() {
    if (!managed || manager === null) return Promise.resolve()
    if (startPromise !== null) return startPromise
    startPromise = bootEngine().finally(() => {
      startPromise = null
    })
    return startPromise
  }

  async function waitReady() {
    if (!managed || runtime.baseUrl !== '') return
    if (startPromise !== null) {
      try {
        await startPromise
      } catch {}
    }
    if (runtime.baseUrl === '') {
      throw new Error(
        `知识库引擎尚未就绪${runtime.lastError ? `：${runtime.lastError}` : '（正在启动，请稍后重试）'}`
      )
    }
  }

  const notManaged = (action) => new Error(`外部模式不支持${action}（mode=external 只连接已有 WeKnora 服务）`)

  function requireSystemd(action) {
    if (systemdController === null) {
      throw new Error(`systemd 控制器不可用，无法${action}${runtime.lastError ? `：${runtime.lastError}` : ''}`)
    }
    return systemdController
  }

  async function startManaged() {
    if (systemd) {
      const result = await requireSystemd('启动引擎').start()
      healthCache.at = 0
      emitStatus()
      return result
    }
    if (!managed) throw notManaged('启动引擎')
    if (runtime.baseUrl !== '' && startPromise === null) return { ok: true }
    await startEngine()
    if (runtime.baseUrl === '') throw new Error(runtime.lastError || '引擎启动失败')
    return { ok: true }
  }

  async function stopManaged() {
    if (systemd) {
      const result = await requireSystemd('停止引擎').stop()
      runtime.readyAt = 0
      healthCache.at = 0
      emitStatus()
      return result
    }
    if (!managed) throw notManaged('停止引擎')
    if (typeof manager?.stop === 'function') await manager.stop()
    runtime.baseUrl = ''
    runtime.readyAt = 0
    healthCache.at = 0
    emitStatus()
    return { ok: true }
  }

  async function restartManaged() {
    if (systemd) {
      const controller = requireSystemd('重启引擎')
      const result = await controller.restart()
      healthCache.at = 0
      const status = await controller.status()
      runtime.lastError = status.running ? '' : status.lastError || '独立服务未运行'
      emitStatus()
      return result
    }
    if (!managed) throw notManaged('重启引擎')
    if (typeof manager?.restart === 'function') {
      await manager.restart()
    } else {
      await manager.stop()
      await manager.start()
    }
    try {
      applyBootstrap(await ensureBootstrap({ manager, config: bootConfig, logger }))
      runtime.lastError = ''
    } catch (err) {
      runtime.lastError = logError('engine', err)
    }
    healthCache.at = 0
    emitStatus()
    if (runtime.baseUrl === '') throw new Error(runtime.lastError || '引擎重启失败')
    return { ok: true }
  }

  // ---- 安装向导依赖 ------------------------------------------------------
  // 安装成功只广播状态，绝不自动启动：向导第 4 步由用户点击 kb.start 拉起并初始化。
  const requireInstaller = (action) => {
    if (!managed || installer === null) throw notManaged(action)
    return installer
  }

  async function detect() {
    const env = await probeEnvironment()
    const pack = ocrPackStatus()
    const manifestUrl = String(config.releaseManifestUrl || DEFAULT_RELEASE_MANIFEST_URL)
    const base = installer !== null
      ? installer.detect()
      : {
          os: process.platform,
          arch: process.arch,
          key: env.platformKey,
          supported: env.supported,
          existing: { installed: existsSync(binaryPath), version: env.binary?.version ?? null },
          manifestUrl,
          pluginVersion: String(config.pluginVersion ?? '').trim() || null
        }
    let release
    if (installer === null) {
      release = {
        manifestUrl,
        platform: base.key,
        platformSupported: base.supported,
        ok: false,
        available: false,
        code: 'INSTALLER_UNAVAILABLE',
        error: `INSTALLER_UNAVAILABLE: ${runtime.mode} 模式不提供安装器`
      }
    } else {
      try {
        release = await installer.releaseStatus({
          manifestUrl: base.manifestUrl,
          platform: base.os,
          arch: base.arch
        })
      } catch (err) {
        release = {
          manifestUrl,
          platform: base.key,
          ok: false,
          available: false,
          code: 'MANIFEST_FETCH_FAILED',
          error: sanitizeError(err)
        }
      }
    }
    return {
      mode: runtime.mode,
      // supported 保持旧语义：可安装 = 有安装器且平台受支持；平台自身能力另有字段。
      supported: installer !== null && base.supported,
      platformSupported: base.supported,
      installSupported: installer !== null,
      platform: base.os,
      arch: base.arch,
      platformKey: base.key,
      installed: base.existing.installed,
      installedVersion: base.existing.version,
      binaryPath,
      release,
      tesseractFound: env.tesseractFound,
      pdftoppmFound: env.pdftoppmFound,
      tessdataDir: env.tessdataDir,
      tessdataReady: env.tessdataReady,
      tessdataLanguages: env.tessdataLanguages,
      ocr: { ...env.ocr, pack, version: pack.activeVersion ?? '' },
      ocrPack: pack
    }
  }

  async function installRelease() {
    const engineInstaller = requireInstaller('自动安装')
    try {
      const result = await engineInstaller.installFromRelease()
      installEvents.handleStatus({ state: 'ready' })
      return result ?? { ok: true }
    } catch (err) {
      installEvents.handleStatus({ state: 'error' })
      throw new Error(sanitizeError(err))
    }
  }

  async function installUrl(input) {
    const engineInstaller = requireInstaller('在线安装')
    const url = String(input?.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('下载地址必须是 http(s) URL')
    try {
      const options = typeof input?.sha256 === 'string' && input.sha256 !== '' ? { sha256: input.sha256 } : {}
      const result = await engineInstaller.installFromUrl(url, options)
      installEvents.handleStatus({ state: 'ready' })
      return result ?? { ok: true }
    } catch (err) {
      installEvents.handleStatus({ state: 'error' })
      throw new Error(sanitizeError(err))
    }
  }

  async function installPath(input) {
    const engineInstaller = requireInstaller('离线安装')
    const path = String(input?.path ?? '').trim()
    if (path === '' || !isAbsolute(path)) throw new Error('离线包必须是绝对路径')
    try {
      await access(path, constants.R_OK)
    } catch {
      throw new Error('离线包不存在或不可读')
    }
    try {
      const options = typeof input?.sha256 === 'string' && input.sha256 !== '' ? { sha256: input.sha256 } : {}
      const result = await engineInstaller.installFromFile(path, options)
      installEvents.handleStatus({ state: 'ready' })
      return result ?? { ok: true }
    } catch (err) {
      installEvents.handleStatus({ state: 'error' })
      throw new Error(sanitizeError(err))
    }
  }

  async function cancelInstall() {
    const engineInstaller = requireInstaller('取消安装')
    return engineInstaller.cancel()
  }

  // 解析测试/保存用的合并配置：显式入参 > embedding.json > chatluna.yml。
  const mergeEmbedding = (input) => ({
    ...(currentEmbedding() ?? {}),
    ...(normalizeEmbedding(input) ?? {})
  })

  async function testEmbedding(input) {
    const raw = input !== null && typeof input === 'object' ? input : {}
    const merged = mergeEmbedding(raw)
    const baseUrl = String(raw.baseUrl ?? merged.baseUrl ?? '').trim().replace(/\/+$/, '')
    const model = String(raw.model ?? merged.model ?? '').trim()
    if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'Embedding baseUrl 必须是 http(s) 地址' }
    if (model === '') return { ok: false, error: '缺少 Embedding 模型名' }
    let apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    const keyFile = String(raw.apiKeyFile ?? merged.apiKeyFile ?? '').trim()
    if (apiKey === '') {
      if (keyFile === '') return { ok: false, error: '缺少 API key 或 apiKeyFile' }
      try {
        apiKey = (await readFile(keyFile, 'utf8')).trim()
      } catch {
        return { ok: false, error: 'API key 文件不可读' }
      }
    }
    if (apiKey === '') return { ok: false, error: 'API key 为空' }
    const startedAt = Date.now()
    try {
      const res = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: 'ping' }),
        signal: AbortSignal.timeout(EMBEDDING_TEST_TIMEOUT_MS)
      })
      const text = await res.text()
      const ms = Date.now() - startedAt
      if (!res.ok) return { ok: false, error: sanitizeError(`HTTP ${res.status} ${clip(text, 160)}`, apiKey), ms }
      let json = null
      try {
        json = JSON.parse(text)
      } catch {}
      const vector = json?.data?.[0]?.embedding
      const declared = Number(json?.dimension)
      const dimension = Array.isArray(vector)
        ? vector.length
        : Number.isFinite(declared) && declared > 0
          ? Math.trunc(declared)
          : 0
      if (dimension <= 0) return { ok: false, error: '响应缺少 embedding 向量', ms }
      return { ok: true, dimension, ms }
    } catch (err) {
      return { ok: false, error: sanitizeError(err, apiKey), ms: Date.now() - startedAt }
    }
  }

  async function saveEmbedding(input) {
    const raw = input !== null && typeof input === 'object' ? input : {}
    const saved = currentEmbedding() ?? {}
    const baseUrl = String(raw.baseUrl ?? '').trim().replace(/\/+$/, '')
    const model = String(raw.model ?? saved.model ?? '').trim()
    if (!/^https?:\/\//i.test(baseUrl)) throw new Error('Embedding baseUrl 必须是 http(s) 地址')
    if (model === '') throw new Error('缺少 Embedding 模型名')
    await mkdir(dataDir, { recursive: true })
    let apiKeyFile = String(raw.apiKeyFile ?? saved.apiKeyFile ?? '').trim()
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    // 向导直接填 key 时落独立 0600 文件；配置与日志永远只出现路径。
    if (apiKey !== '') {
      apiKeyFile = join(dataDir, 'embedding.key')
      await writeFile(apiKeyFile, apiKey + '\n', { mode: 0o600 })
      await chmod(apiKeyFile, 0o600)
    }
    if (apiKeyFile === '') throw new Error('缺少 Embedding API key 或 apiKeyFile')
    try {
      await access(apiKeyFile, constants.R_OK)
    } catch {
      throw new Error('API key 文件不可读')
    }
    const record = { baseUrl, model, apiKeyFile }
    const dimension = Number(raw.dimension ?? saved.dimension)
    if (Number.isFinite(dimension) && dimension > 0) record.dimension = Math.trunc(dimension)
    const file = join(dataDir, 'embedding.json')
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, file)
    embeddingOverride = record
    bootConfig = { ...bootConfig, embedding: currentEmbedding() }
    emitStatus()
    return { ok: true, embedding: record }
  }

  // ---- WebUI 免登桥接：managed 用 setup token 换 JWT，external 读可选 token --
  async function readSetupToken() {
    const files = []
    const configured = String(config.setupTokenFile ?? '').trim()
    if (configured !== '') files.push(configured)
    files.push(
      join(dataDir, 'setup-token'),
      join(dataDir, 'weknora-lite', 'setup-token'),
      join(dataDir, 'lite', 'setup-token')
    )
    for (const file of files) {
      try {
        const token = (await readFile(file, 'utf8')).trim()
        if (token !== '') return token
      } catch {}
    }
    const status = typeof manager?.status === 'function' ? (manager.status() ?? {}) : {}
    const candidate = status.setupToken ?? manager?.setupToken
    return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : ''
  }

  async function session() {
    if (!managed && !systemd) {
      const file = String(config.externalSessionTokenFile ?? '').trim()
      if (file === '') return null
      try {
        const token = (await readFile(file, 'utf8')).trim()
        return token === '' ? null : { success: true, token }
      } catch (err) {
        logError('session', err)
        return null
      }
    }
    const engineStatus = typeof manager?.status === 'function' ? (manager.status() ?? {}) : {}
    const base = runtime.baseUrl || normalizeBaseUrl(engineStatus.baseUrl)
    if (base === '') return null
    const token = await readSetupToken()
    if (token === '') return null
    try {
      const res = await fetch(`${base}/api/v1/auth/auto-setup`, {
        method: 'POST',
        headers: { 'X-WeKnora-Desktop-Token': token, 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10_000)
      })
      if (!res.ok) {
        logError('session', new Error(`auto-setup 失败（HTTP ${res.status}）`))
        return null
      }
      const json = JSON.parse(await res.text())
      return json !== null && typeof json === 'object' ? json : null
    } catch (err) {
      logError('session', err)
      return null
    }
  }

  let catalogCache = null
  // ---- ChatLuna → WeKnora 模型复制桥：列表只读元数据，导入时临时物化密钥 ----
  const modelBridge = createModelBridge({
    ctx,
    bootstrapFile: join(dataDir, 'bootstrap.json'),
    defaultKbId: runtime.kbId,
    baseUrl: () => {
      if (runtime.baseUrl !== '') return runtime.baseUrl
      const engineStatus = typeof manager?.status === 'function' ? (manager.status() ?? {}) : {}
      return normalizeBaseUrl(engineStatus.baseUrl)
    },
    session,
    logger,
    onChange: () => {
      try {
        ctx.emit('chatluna-kb/models')
      } catch {}
    }
  })
  // 命名函数让 WebUI/路由的 deps 保持与契约一致。
  const listChatlunaModels = () => modelBridge.listChatlunaModels()
  const importChatlunaModel = (input) => modelBridge.importChatlunaModel(input)
  const listWeKnoraModels = () => modelBridge.listWeKnoraModels()
  const syncChatlunaModels = (input) => modelBridge.syncChatlunaModels(input)
  async function catalog() {
    if (catalogCache !== null && Date.now() - catalogCache.at < CATALOG_TTL_MS) return catalogCache.list
    const list = await client.listKbsRaw()
    if (!Array.isArray(list)) throw new Error('知识库目录格式异常：listKbsRaw 未返回数组')
    catalogCache = { at: Date.now(), list }
    return list
  }

  // 规则编辑器的候选目录：只读、脱敏、有上限。任何平台/引擎失败都降级为空数组，
  // 前端始终保留手动输入兜底，绝不能因为目录拉取失败而卡住规则编辑。
  async function readRuleOptions() {
    const limit = 200
    const bots = (() => {
      try {
        const satori = typeof ctx.get === 'function' ? ctx.get('satori') : undefined
        const list = satori?.bots ?? ctx.bots
        return list ? [...list].filter((bot) => bot?.hidden !== true).slice(0, 20) : []
      } catch {
        return []
      }
    })()
    const platformOf = (bot) =>
      String(bot?.platform ?? bot?.adapter?.platform ?? '').trim().slice(0, 80)
    const platforms = []
    const seenPlatforms = new Set()
    for (const bot of bots) {
      const platform = platformOf(bot)
      if (platform === '' || seenPlatforms.has(platform)) continue
      seenPlatforms.add(platform)
      platforms.push(platform)
    }

    const collect = async (method) => {
      const out = []
      const seen = new Set()
      for (const bot of bots) {
        if (typeof bot?.[method] !== 'function') continue
        let list
        try {
          const task = Promise.resolve()
            .then(() => bot[method]())
            .catch(() => [])
          list = await Promise.race([
            task,
            new Promise((resolve) => setTimeout(() => resolve([]), 1500))
          ])
        } catch {
          continue
        }
        const rows = Array.isArray(list) ? list : Array.isArray(list?.data) ? list.data : []
        const platform = platformOf(bot)
        for (const item of rows.slice(0, limit)) {
          const id = String(item?.id ?? item?.guildId ?? item?.userId ?? '').trim()
          if (id === '') continue
          const key = `${platform}\u0000${id}`
          if (seen.has(key)) continue
          seen.add(key)
          const name = String(item?.name ?? item?.nick ?? item?.username ?? '').trim().slice(0, 120)
          out.push(name === '' ? { platform, id } : { platform, id, name })
          if (out.length >= limit) return out
        }
      }
      return out
    }

    const [botGuilds, botUsers] = await Promise.all([
      collect('getGuildList'),
      collect('getFriendList')
    ])
    // routing.peers 记录了历史会话里的群/用户（含 QQ openid 映射后的名称）；
    // 适配器不提供 getGuildList/getFriendList 时，这是唯一可靠的候选来源。
    const peersOf = async (kind) => {
      try {
        const service = typeof ctx.get === 'function' ? ctx.get('routing') : undefined
        if (typeof service?.peers?.search !== 'function') return []
        return await service.peers.search({ kind, limit })
      } catch {
        return []
      }
    }
    const mergePeers = (target, rows) => {
      const seen = new Set(target.map((item) => `${item.platform}\u0000${item.id}`))
      for (const row of Array.isArray(rows) ? rows : []) {
        const platform = String(row?.platform ?? '').trim().slice(0, 80)
        const id = String(row?.id ?? '').trim()
        if (id === '' || seen.has(`${platform}\u0000${id}`)) continue
        seen.add(`${platform}\u0000${id}`)
        const name = String(row?.name ?? '').trim().slice(0, 120)
        target.push(name === '' ? { platform, id } : { platform, id, name })
        if (target.length >= limit) break
      }
      return target
    }
    const [guildPeers, userPeers] = await Promise.all([peersOf('guild'), peersOf('user')])
    const guilds = mergePeers(botGuilds, guildPeers)
    const users = mergePeers(botUsers, userPeers)
    for (const item of [...guilds, ...users]) {
      const platform = String(item?.platform ?? '').trim()
      if (platform !== '' && !seenPlatforms.has(platform)) {
        seenPlatforms.add(platform)
        platforms.push(platform)
      }
    }
    let kbs = []
    try {
      const list = await catalog()
      kbs = list.slice(0, limit).map((kb) => {
        const id = String(kb?.id ?? '').trim()
        const name = String(kb?.name ?? '').trim().slice(0, 120)
        return name === '' ? { id } : { id, name }
      }).filter((kb) => kb.id !== '')
    } catch {
      kbs = []
    }
    return { platforms, guilds, users, kbs }
  }

  async function scopeFor(call) {
    await waitReady()
    const scope = await resolveScope(ctx, scopeConfig(), call)
    const list = await catalog()
    return {
      ...scope,
      readableKbs: canonicalizeSpec(scope.readableKbs, list),
      writableKbs: canonicalizeSpec(scope.writableKbs, list),
      manageableKbs: canonicalizeSpec(scope.manageableKbs, list)
    }
  }

  // Resolve a requested KB against the caller's whitelist; resolveKbTarget already
  // searches only visible entries, assertKb re-checks and gives the action name.
  async function target(requested, scope, action) {
    const entry = await resolveKbTarget({
      requested,
      defaultKb: scope.defaultKb,
      spec: scope.readableKbs,
      client
    })
    assertKb(scope.readableKbs, entry, action)
    return entry
  }

  async function writeTarget(requested, scope, action) {
    const entry = await resolveKbTarget({
      requested,
      defaultKb: scope.defaultKb,
      spec: scope.writableKbs,
      client
    })
    assertKb(scope.writableKbs, entry, action)
    return entry
  }

  async function manageTarget(requested, scope, action) {
    const entry = await resolveKbTarget({
      requested,
      defaultKb: scope.defaultKb,
      spec: scope.manageableKbs,
      client
    })
    assertKb(scope.manageableKbs, entry, action)
    return entry
  }

  const readTool = defineTool({
    name: 'kb_read',
    description: 'Read-only knowledge base access, limited to the caller\'s permitted KBs. action=list_kbs lists visible knowledge bases; action=list_docs lists documents of a KB; action=search retrieves chunks (hybrid/semantic/keyword, limit 1-30) with chunk_id, knowledge_id, title, score and a truncated snippet; action=toc returns a document\'s heading tree with chunk ranges; action=read returns a document\'s chunks from `offset` (next_offset included), a named `section`, or, when `query` is set, the best-matching chunks inside that document. Never writes.',
    locales: {
      zh: {
        description:
          '知识库只读入口，仅限当前会话有权限的知识库。action=list_kbs 列出可见知识库（已按权限过滤）；list_docs 列某库文档；search 在库内检索（hybrid/semantic/keyword，limit 1-30），返回 chunk_id、knowledge_id、标题、score 与截断片段；toc 返回文档标题树及分块范围；read 支持 section 按标题读整节、offset/limit 顺序翻页（带 next_offset），或传 query 做文档内关键词召回。不写任何数据。'
      }
    },
    args: readArgs,
    traits: { effect: 'read', deferred: false },
    async run(input, call) {
      const scope = await scopeFor(call)
      switch (input.action) {
        case 'list_kbs': {
          // Same catalog as scopeFor (60s TTL), filtered by the canonical ID spec.
          const kbs = await catalog()
          const visible = filterKbs(kbs, scope.readableKbs)
          return {
            total: visible.length,
            truncated: visible.length > LIST_MAX,
            knowledge_bases: visible.slice(0, LIST_MAX).map((kb) => ({
              id: kb.id,
              name: kb.name,
              description: clip(kb.description, 120)
            }))
          }
        }
        case 'list_docs': {
          const entry = await target(input.knowledge_base, scope, 'list_docs')
          return client.listDocs({ ...input, knowledge_base: entry.id })
        }
        case 'search': {
          const entry = await target(input.knowledge_base, scope, 'search')
          const ids = Array.isArray(input.knowledge_ids)
            ? input.knowledge_ids.map((id) => String(id).trim()).filter((id) => id !== '')
            : []
          if (ids.length > 0) await assertKnowledgeIDs(ids, scope.readableKbs, client, 'search')
          return client.search({ ...input, knowledge_base: entry.id })
        }
        case 'toc': {
          const id = need('toc', input.knowledge_id, 'knowledge_id')
          const meta = await client.getKnowledge(id)
          assertKnowledge(meta, scope.readableKbs, 'toc')
          return client.toc(id)
        }
        case 'read': {
          const id = need('read', input.knowledge_id, 'knowledge_id')
          const meta = await client.getKnowledge(id)
          assertKnowledge(meta, scope.readableKbs, 'read')
          return client.readDoc({ ...input, knowledge_id: id })
        }
        default:
          throw new Error(`未知 action：${input.action}（可用 list_kbs / list_docs / search / toc / read）`)
      }
    }
  })

  const writeTool = defineTool({
    name: 'kb_write',
    description: 'Add content to a knowledge base the caller may write. action=ingest_file stores an attachment/local document (PDF/Office/HTML, images for OCR, .xmind/.mhtml, and source/config files such as .json/.yaml/.py/.js/.go/.sql/.css, duplicates reported as duplicate); action=ingest_text stores Markdown verbatim; action=ingest_url imports a page or direct file URL. Only call it when the user sends a file, pastes text worth keeping, or asks to remember a link.',
    locales: {
      zh: {
        description:
          '往有写权限的知识库里写内容。action=ingest_file 入库附件/本地文档（PDF/Office/HTML、图片 OCR、.xmind/.mhtml，以及 .json/.yaml/.py/.js/.go/.sql/.css 等源码/配置，重复内容返回 duplicate）；ingest_text 原文存 Markdown；ingest_url 导入网页或文件直链。只在用户发来文件、贴出值得留存的内容或要求记住链接时调用；目标库必须在当前会话的可写白名单内。'
      }
    },
    args: writeArgs,
    traits: { effect: 'write', deferred: true },
    async run(input, call) {
      const scope = await scopeFor(call)
      switch (input.action) {
        case 'ingest_file': {
          need('ingest_file', input.file, 'file')
          const entry = await writeTarget(input.knowledge_base, scope, 'ingest_file')
          return client.uploadFile({ ...input, knowledge_base: entry.id })
        }
        case 'ingest_text': {
          need('ingest_text', input.title, 'title')
          need('ingest_text', input.content, 'content')
          const entry = await writeTarget(input.knowledge_base, scope, 'ingest_text')
          return client.ingestText({ ...input, knowledge_base: entry.id })
        }
        case 'ingest_url': {
          need('ingest_url', input.url, 'url')
          const entry = await writeTarget(input.knowledge_base, scope, 'ingest_url')
          return client.ingestUrl({ ...input, knowledge_base: entry.id })
        }
        default:
          throw new Error(`未知 action：${input.action}（可用 ingest_file / ingest_text / ingest_url）`)
      }
    }
  })

  const manageTool = defineTool({
    name: 'kb_manage',
    description: 'Maintenance on knowledge bases the caller may manage. action=reparse re-runs parsing for one document (knowledge_id) or a batch (knowledge_ids + knowledge_base); action=delete removes one document (knowledge_id) asynchronously and irreversibly — group chats cannot delete, and you must confirm the document title with the user first; action=create_kb creates a new knowledge base (name required, description optional) with the engine default embedding/summary models — direct chat with full manage permission only, always refused in groups.',
    locales: {
      zh: {
        description:
          '维护有管理权限的知识库。action=reparse 重新解析单份（knowledge_id）或批量（knowledge_ids + knowledge_base）；action=delete 异步删除单份文档（不可恢复）——群聊一律禁止删除，且必须在用户明确要求并确认标题后才调用；action=create_kb 新建知识库（name 必填，description 可选），自动绑定引擎默认 Embedding/摘要模型，仅限私聊且具备全库管理权限，群聊一律拒绝。目标库必须在当前会话的可管理白名单内。'
      }
    },
    args: manageArgs,
    traits: { effect: 'write', deferred: true },
    async run(input, call) {
      const scope = await scopeFor(call)
      switch (input.action) {
        case 'reparse': {
          const ids = Array.isArray(input.knowledge_ids)
            ? input.knowledge_ids.map((id) => String(id).trim()).filter((id) => id !== '')
            : []
          const single =
            typeof input.knowledge_id === 'string' && input.knowledge_id.trim() !== ''
              ? input.knowledge_id.trim()
              : ''
          if (ids.length === 0 && single === '') throw new Error('action=reparse 需要 knowledge_id 或 knowledge_ids')
          // Single document with no KB hint: derive its KB from metadata and check that.
          if (ids.length === 0 && String(input.knowledge_base ?? '').trim() === '') {
            const meta = await client.getKnowledge(single)
            assertKnowledge(meta, scope.manageableKbs, 'reparse')
            return client.reparse({ ...input, knowledge_id: single })
          }
          const entry = await manageTarget(input.knowledge_base, scope, 'reparse')
          return client.reparse({ ...input, knowledge_base: entry.id })
        }
        case 'delete': {
          const id = need('delete', input.knowledge_id, 'knowledge_id')
          if (!canDelete(scope.isDirect)) throw denied('delete is not allowed in group chats')
          const meta = await client.getKnowledge(id)
          assertKnowledge(meta, scope.manageableKbs, 'delete')
          return client.remove({ knowledge_id: id })
        }
        case 'create_kb': {
          // 高危：仅私聊主人（管理白名单含 '*'）可建库；群聊/受限规则一律拒绝。
          if (scope.isDirect !== true) throw denied('create_kb is not allowed in group chats')
          if (!Array.isArray(scope.manageableKbs) || !scope.manageableKbs.includes('*')) {
            throw denied('create_kb requires manage permission for all knowledge bases')
          }
          const name = need('create_kb', input.name, 'name')
          const created = await client.createKb({
            name,
            description: input.description,
            embedding_model_id: runtime.embeddingModelId
          })
          // 立即失效目录缓存，下一次 list_kbs 必须能看到新库（不等 60s TTL）。
          catalogCache = null
          return created
        }
        default:
          throw new Error(`未知 action：${input.action}（可用 reparse / delete / create_kb）`)
      }
    }
  })

  for (const tool of [readTool, writeTool, manageTool]) {
    ctx.effect(() => ctx.tools.define(tool))
  }

  // ---- 引擎托管（仅 managed-lite）：启动异步、失败不抛出到插件加载 --------
  if (managed) {
    try {
      // manager 读扁平键（binaryPath/dataDir/port/...），engine 子对象原样保留以兼容两种读法。
      // env 由 buildEngineEnv 统一生成（含按需 OCR 组件变量），二进制只监听 127.0.0.1。
      manager = createEngineManager(ctx, { ...engineConfig, env: buildEngineEnv() })
    } catch (err) {
      manager = null
      runtime.lastError = logError('engine', err)
    }
    if (manager !== null) {
      ctx.effect(() => {
        void startEngine()
      })
      if (typeof ctx.on === 'function') {
        ctx.on('dispose', () => {
          try {
            const pending = manager?.stop?.()
            if (pending !== null && typeof pending?.catch === 'function') {
              pending.catch((err) => logError('engine', err))
            }
          } catch (err) {
            logError('engine', err)
          }
        })
      }
    }
  }

  // ---- 独立 systemd 服务（仅 systemd）：只做健康确认与控制器释放 -----------
  // 启动时不 systemctl start，插件退出时不 systemctl stop：服务生命周期完全归 systemd。
  if (systemd) {
    ctx.effect(() => {
      void bootSystemd()
    })
    if (typeof ctx.on === 'function') {
      ctx.on('dispose', () => {
        try {
          systemdController?.dispose()
        } catch (err) {
          logError('systemd', err)
        }
      })
    }
  }

  // ---- 同源反代 /kb-proxy/* 与 WebUI 状态/操作注册 ------------------------
  ctx.effect(() => {
    let dispose
    try {
      dispose = registerKbProxy(ctx, {
        prefix: '/kb-proxy',
        baseUrl: () => runtime.baseUrl,
        session,
        logger
      })
    } catch (err) {
      logError('proxy', err)
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  // ---- 安装路由 /kb-admin/*（仅 managed：上传/下载/取消/校验） --------------
  if (installer !== null) {
    ctx.effect(() => {
      let dispose
      try {
        dispose = registerInstallRoutes(ctx, {
          prefix: '/kb-admin',
          installer,
          authorize: (context, req) => isWebuiAuthorized(context ?? ctx, req, logger),
          onInstalled: (snapshot) => installEvents.handleStatus(snapshot),
          maxBytes: INSTALL_UPLOAD_MAX,
          logger
        })
      } catch (err) {
        logError('install-routes', err)
      }
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    })
  }

  // ---- 模型复制路由 /kb-admin/*（ChatLuna 模型列表 / 一次性导入 / WeKnora 列表） ----
  ctx.effect(() => {
    let dispose
    try {
      dispose = registerModelRoutes(ctx, {
        prefix: '/kb-admin',
        authorize: (context, req) => isWebuiAuthorized(context ?? ctx, req, logger),
        listModels: listChatlunaModels,
        importModel: importChatlunaModel,
        syncModels: syncChatlunaModels,
        listWeKnoraModels,
        logger
      })
    } catch (err) {
      logError('model-routes', err)
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })

  ctx.effect(() => {
    let dispose
    try {
      dispose = registerKbWebUI(ctx, {
        // addEntry 需要字符串根 URL（web/client.js 与 index.mjs 同根目录），不是引擎地址。
        baseUrl: import.meta.url,
        status: statusSnapshot,
        rules: readRules,
        saveRules,
        start: startManaged,
        stop: stopManaged,
        restart: restartManaged,
        isManaged: () => managed || systemd,
        // 安装向导（阶段 4）：external 只有 detect/saveEmbedding 可用，安装动作会抛 notManaged。
        installStatus,
        detect,
        installRelease,
        installUrl,
        installPath,
        cancelInstall,
        testEmbedding,
        saveEmbedding,
        installDeps,
        removeOcr,
        // 模型复制：列表已脱敏；导入返回 WeKnora 模型 id/维度，不含密钥。
        listChatlunaModels,
        importChatlunaModel,
        syncChatlunaModels,
        listWeKnoraModels,
        ruleOptions: readRuleOptions
      })
    } catch (err) {
      logError('webui', err)
    }
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  })
}

