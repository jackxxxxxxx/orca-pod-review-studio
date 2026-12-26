import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as https from 'node:https'
import * as path from 'node:path'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import type {
  ArtifactPaths,
  BatchIntel,
  DecisionRecord,
  DedupStats,
  DefectCatalogItem,
  MediaQuality,
  MemoryAnalysis,
  ReviewBatchIntelInput,
  ReviewBatchIntelResponse,
  ReviewDecisionInput,
  ReviewDecisionResponse,
  ReviewExportResponse,
  ReviewHealthResponse,
  ReviewItem,
  ReviewLoadAllResponse,
  ReviewMediaAbortInput,
  ReviewMediaAbortResponse,
  ReviewMediaChunkInput,
  ReviewMediaChunkResponse,
  ReviewProposalStatusInput,
  ReviewProposalStatusResponse,
  ReviewSetStudioUrlInput,
  ReviewSetStudioUrlResponse,
  ReviewTestConnectionInput,
  ScriptPackSummary
} from './protocol'
import {
  inferPlatform,
  inferSku,
  isImageMedia,
  parseDeliveryManifest,
  parseQcReportMarkdown,
  type ParsedManifestResult
} from './studio-logic'

const DEFAULT_STUDIO_URL = 'http://127.0.0.1:8765'
const STUDIO_URL_STORAGE_OVERRIDE_KEY = 'studioUrlOverride'
const MAX_CHUNK_BYTES = 512 * 1024 // 512 KiB raw -> ~683 KiB base64, safely under Orca 1 MiB IPC limit
const MAX_JSON_BYTES = 2 * 1024 * 1024
const MAX_MARKDOWN_CHARS = 180_000
const MAX_INTEL_FILE_BYTES = 512 * 1024

const ALLOWED_MEDIA_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

const VIDEO_MEDIA_EXTS = new Set(['.mp4', '.mov', '.webm'])

function isVideoPath(filePath: string): boolean {
  return VIDEO_MEDIA_EXTS.has(path.extname(filePath).toLowerCase())
}

interface KeepAliveAgentLike {
  keepAlive?: boolean
  maxSockets?: number
  destroy?: () => void
}

interface HttpModuleWithAgent {
  Agent?: new (opts: { keepAlive: boolean; maxSockets: number }) => KeepAliveAgentLike
}

let sharedHttpAgent: KeepAliveAgentLike | null = null
let sharedHttpsAgent: KeepAliveAgentLike | null = null

function getAgentForProtocol(protocol: string): KeepAliveAgentLike | undefined {
  if (protocol === 'https:') {
    if (!sharedHttpsAgent) {
      const AgentCtor = (https as unknown as HttpModuleWithAgent).Agent
      if (AgentCtor) {
        sharedHttpsAgent = new AgentCtor({ keepAlive: true, maxSockets: 8 })
      }
    }
    return sharedHttpsAgent ?? undefined
  }
  if (!sharedHttpAgent) {
    const AgentCtor = (http as unknown as HttpModuleWithAgent).Agent
    if (AgentCtor) {
      sharedHttpAgent = new AgentCtor({ keepAlive: true, maxSockets: 8 })
    }
  }
  return sharedHttpAgent ?? undefined
}

export function getKeepAliveAgents(): {
  httpAgent: KeepAliveAgentLike | null
  httpsAgent: KeepAliveAgentLike | null
} {
  return {
    httpAgent: getAgentForProtocol('http:') ?? null,
    httpsAgent: getAgentForProtocol('https:') ?? null
  }
}

function destroyKeepAliveAgents(): void {
  try {
    sharedHttpAgent?.destroy?.()
  } catch {
    // ignore
  }
  try {
    sharedHttpsAgent?.destroy?.()
  } catch {
    // ignore
  }
  sharedHttpAgent = null
  sharedHttpsAgent = null
}

const disposables: Disposable[] = []
// Read-only allowlists populated strictly from items discovered via 8765 + sibling workspace dirs
const localMediaAllowlist = new Map<string, { realPath: string; contentType: string; rootDir: string }>()
const allowedIntelDirs = new Set<string>()
const allowedWorkspaceRoots = new Set<string>()
const knownRemoteItemPaths = new Map<string, string>()
const activeMediaRequests = new Map<string, Set<AbortController>>()

function abortAllActiveMediaRequests(): void {
  for (const controllers of activeMediaRequests.values()) {
    for (const ac of controllers) {
      ac.abort()
    }
  }
  activeMediaRequests.clear()
}

function isPathInsideDir(targetRealPath: string, rootRealDir: string): boolean {
  const rel = path.relative(rootRealDir, targetRealPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveRealSafe(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

export function validateStudioUrl(
  raw: unknown
): { ok: true; url: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Review Studio URL 必须是字符串' }
  }
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) {
    return { ok: false, error: 'Review Studio URL 不能为空' }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: '仅支持 http:// 或 https:// 地址' }
    }
    if (!parsed.hostname) {
      return { ok: false, error: '缺少有效的主机名或 IP 地址' }
    }
    return { ok: true, url: parsed.origin + parsed.pathname.replace(/\/+$/, '') }
  } catch {
    return { ok: false, error: 'URL 格式无效，例如 http://100.96.177.5:8765' }
  }
}

export function normalizeStudioUrl(raw: unknown): string {
  const checked = validateStudioUrl(raw)
  return checked.ok ? checked.url : DEFAULT_STUDIO_URL
}

export function isLocalStudioUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1'
  } catch {
    return false
  }
}

function normalizeDirKey(dir: string): string {
  if (!dir) return ''
  const norm = dir.replace(/\\/g, '/').replace(/\/+$/, '')
  return norm || '/'
}

function deriveWorkspacePrefixKey(dirKey: string): string {
  const parts = dirKey.split('/')
  const idx = parts.lastIndexOf('outputs')
  if (idx > 0) return parts.slice(0, idx).join('/')
  return ''
}

interface HttpResult {
  statusCode: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

export function httpRequest(
  targetUrl: string,
  options: {
    method?: 'GET' | 'POST'
    headers?: Record<string, string | number>
    body?: string
    timeoutMs?: number
    maxBytes?: number
    signal?: AbortSignal
  } = {}
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Request aborted'))
      return
    }

    const parsed = new URL(targetUrl)
    const mod = parsed.protocol === 'https:' ? https : http
    const method = options.method ?? 'GET'
    const timeoutMs = options.timeoutMs ?? 6000
    const maxBytes = options.maxBytes ?? MAX_JSON_BYTES
    const headers: Record<string, string | number> = {
      Accept: '*/*',
      ...(options.headers ?? {})
    }
    let payload: Buffer | undefined
    if (options.body !== undefined) {
      payload = Buffer.from(options.body, 'utf8')
      headers['Content-Length'] = payload.length
    }

    let settled = false
    let onAbort: (() => void) | undefined
    const finish = (err: Error | null, result?: HttpResult) => {
      if (settled) return
      settled = true
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort)
      }
      if (err) reject(err)
      else if (result) resolve(result)
    }

    const reqOptions: http.RequestOptions & { agent?: KeepAliveAgentLike } = {
      method,
      headers,
      timeout: timeoutMs,
      agent: getAgentForProtocol(parsed.protocol)
    }
    const req = mod.request(
      parsed,
      reqOptions,
      (res) => {
        const chunks: Uint8Array[] = []
        let total = 0
        res.on('data', (chunk) => {
          total += chunk.length
          if (total > maxBytes) {
            res.destroy()
            req.destroy()
            finish(new Error(`Response exceeded ${maxBytes} bytes`))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          finish(null, {
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks, total)
          })
        })
        res.on('error', (err) => finish(err))
      }
    )

    // Attach error & timeout listeners BEFORE any path that may call req.destroy()
    req.on('error', (err) => {
      finish(err)
    })
    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`))
      finish(new Error(`连接超时 (${timeoutMs}ms)`))
    })

    onAbort = () => {
      req.destroy(new Error('Request aborted'))
      finish(new Error('Request aborted'))
    }
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
    }

    if (payload) {
      req.write(payload)
    }
    req.end()
  })
}

function formatError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: string; message?: string }
    if (rec.code === 'ECONNREFUSED') {
      return 'ECONNREFUSED：服务未启动或端口未监听'
    }
    if (rec.code === 'ETIMEDOUT' || rec.code === 'ECONNRESET') {
      return `${rec.code}：网络连接中断或超时`
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim()
    }
  }
  return String(err || '未知连接错误')
}

function clampMarkdown(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (value.length <= MAX_MARKDOWN_CHARS) return value
  return value.slice(0, MAX_MARKDOWN_CHARS) + '\n\n... [内容过长已截断，请点击「新窗口打开」查看完整原文]'
}

function parseJsonObject<T>(buf: Buffer): T {
  const text = buf.toString('utf8')
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Review Studio 返回了非 JSON 对象响应')
  }
  return parsed as T
}

function headerString(headers: http.IncomingHttpHeaders, name: string): string {
  const val = headers[name.toLowerCase()]
  if (Array.isArray(val)) return val[0] ?? ''
  return typeof val === 'string' ? val : ''
}

async function getStudioUrl(orca: OrcaWorkerApi): Promise<string> {
  // Precedence:
  // 1. Legacy storage fallback override (only written if settings.set was unavailable);
  //    auto-migrate back into declared `studioUrl` setting whenever settings.set succeeds
  //    or settings already match so Orca Settings and the in-panel switcher never desync.
  // 2. Declared Orca setting `studioUrl`
  // 3. Default http://127.0.0.1:8765
  let configuredUrl: string | null = null
  try {
    const configured = await orca.settings.get('studioUrl')
    const checkedCfg = validateStudioUrl(configured)
    if (checkedCfg.ok) {
      configuredUrl = checkedCfg.url
    }
  } catch {
    // Ignore settings read failure
  }

  try {
    const override = await orca.storage.get(STUDIO_URL_STORAGE_OVERRIDE_KEY)
    const checkedOverride = validateStudioUrl(override)
    if (checkedOverride.ok) {
      if (configuredUrl === checkedOverride.url) {
        await orca.storage.delete(STUDIO_URL_STORAGE_OVERRIDE_KEY).catch(() => {})
        return configuredUrl
      }
      try {
        await orca.settings.set('studioUrl', checkedOverride.url)
        await orca.storage.delete(STUDIO_URL_STORAGE_OVERRIDE_KEY).catch(() => {})
        return checkedOverride.url
      } catch {
        // settings.set still unavailable; keep using storage fallback override
        return checkedOverride.url
      }
    }
  } catch {
    // Ignore storage read failure
  }

  return configuredUrl ?? DEFAULT_STUDIO_URL
}

async function setStudioUrl(
  orca: OrcaWorkerApi,
  rawUrl: unknown
): Promise<ReviewSetStudioUrlResponse> {
  const checked = validateStudioUrl(rawUrl)
  if (!checked.ok) {
    return { ok: false, url: typeof rawUrl === 'string' ? rawUrl.trim() : '', error: checked.error }
  }
  try {
    await orca.settings.set('studioUrl', checked.url)
    try {
      await orca.storage.delete(STUDIO_URL_STORAGE_OVERRIDE_KEY)
    } catch {
      // Ignore cleanup failure
    }
    return { ok: true, url: checked.url, persistedIn: 'settings' }
  } catch (settingsErr) {
    try {
      await orca.storage.set(STUDIO_URL_STORAGE_OVERRIDE_KEY, checked.url)
      return { ok: true, url: checked.url, persistedIn: 'storage' }
    } catch (storageErr) {
      return {
        ok: false,
        url: checked.url,
        error: `无法保存 Studio URL：${formatError(settingsErr)} / ${formatError(storageErr)}`
      }
    }
  }
}

interface RemoteIntelFileEntry {
  filename?: string
  absPath?: string
  content?: string
}

interface RemoteBatchIntelPayload {
  batch?: string
  dirPath?: string
  manifests?: RemoteIntelFileEntry[]
  qcReports?: RemoteIntelFileEntry[]
  scriptPacks?: RemoteIntelFileEntry[]
}

export function parseRemoteBatchIntelPayload(
  batch: string,
  raw: RemoteBatchIntelPayload | null | undefined
): {
  intel: BatchIntel | null
  parsedManifest: ParsedManifestResult | null
} {
  if (!raw || typeof raw !== 'object') {
    return { intel: null, parsedManifest: null }
  }

  let parsedManifest: ParsedManifestResult | null = null
  const rawManifests = Array.isArray(raw.manifests) ? raw.manifests : []
  for (const m of rawManifests) {
    if (!m || typeof m.content !== 'string') continue
    const fp = typeof m.absPath === 'string' && m.absPath ? m.absPath : m.filename || 'MANIFEST.json'
    const parsed = parseDeliveryManifest(fp, m.content)
    if (parsed) {
      parsedManifest = parsed
      break
    }
  }

  const qcReports = []
  const rawQcs = Array.isArray(raw.qcReports) ? raw.qcReports : []
  for (const q of rawQcs) {
    if (!q || typeof q.content !== 'string' || typeof q.filename !== 'string') continue
    const fp = typeof q.absPath === 'string' && q.absPath ? q.absPath : q.filename
    qcReports.push(parseQcReportMarkdown(q.filename, fp, q.content))
  }

  const scriptPacks: ScriptPackSummary[] = []
  const rawScripts = Array.isArray(raw.scriptPacks) ? raw.scriptPacks : []
  for (const s of rawScripts) {
    if (!s || typeof s.content !== 'string' || typeof s.filename !== 'string') continue
    scriptPacks.push({
      filename: s.filename,
      absPath: typeof s.absPath === 'string' && s.absPath ? s.absPath : s.filename,
      content: clampMarkdown(s.content)
    })
  }

  if (!parsedManifest && qcReports.length === 0 && scriptPacks.length === 0) {
    return { intel: null, parsedManifest: null }
  }

  const intel: BatchIntel = {
    batch,
    manifest: parsedManifest?.summary ?? null,
    qcReports
  }
  if (scriptPacks.length > 0) {
    intel.scriptPacks = scriptPacks
  }
  return { intel, parsedManifest }
}

async function fetchStudioStatePayload(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<HttpResult> {
  const res = await httpRequest(`${url}/api/items`, { method: 'GET', timeoutMs, signal })
  if (res.statusCode === 404) {
    return httpRequest(`${url}/api/state`, { method: 'GET', timeoutMs, signal })
  }
  return res
}

function deriveWorkspaceRoots(items: ReviewItem[]): string[] {
  const roots = new Set<string>()
  for (const item of items) {
    if (!item.absPath) continue
    const dir = path.dirname(item.absPath)
    const realDir = resolveRealSafe(dir)
    if (realDir) {
      allowedIntelDirs.add(realDir)
      allowedWorkspaceRoots.add(realDir)
    } else {
      allowedIntelDirs.add(dir)
    }
    const parts = (realDir || dir).split(path.sep)
    const outputsIdx = parts.lastIndexOf('outputs')
    if (outputsIdx > 0) {
      const wsCandidate = parts.slice(0, outputsIdx).join(path.sep) || path.sep
      const realWs = resolveRealSafe(wsCandidate)
      if (realWs) {
        roots.add(realWs)
        allowedWorkspaceRoots.add(realWs)
      }
    }
  }
  return Array.from(roots)
}

function computeCanonicalWorkspacePrefix(wsRealRoot: string): string {
  // Strictly self-determined from the workspace's own canonical realpath so the prefix
  // NEVER drifts regardless of how many other workspaces (even with identical basenames)
  // are loaded simultaneously.
  const rawBase = path.basename(wsRealRoot) || 'workspace'
  const safeBase = rawBase.replace(/[\\/`:\x00-\x1f\x7f]+/g, '_').replace(/\.\./g, '_').slice(0, 48) || 'workspace'
  const hash = crypto.createHash('sha256').update(wsRealRoot).digest('hex').slice(0, 8)
  return `${safeBase}__${hash}`
}

function discoverSiblingMedia(studioItems: ReviewItem[]): ReviewItem[] {
  // Exclude backend items and backend-merged duplicates STRICTLY by canonical realpath
  // so a merged file in workspace A can NEVER hide an unrelated file with the same
  // relative name in workspace B.
  const studioPrimaryRels = new Set<string>(studioItems.map((x) => x.relPath))
  const seenReal = new Set<string>()
  for (const it of studioItems) {
    const realPrimary = resolveRealSafe(it.absPath)
    seenReal.add(realPrimary || it.absPath)
    for (const mergedAbs of it.mergedCanonicalPaths || []) {
      const realMerged = resolveRealSafe(mergedAbs)
      seenReal.add(realMerged || mergedAbs)
    }
  }

  const workspaceRoots = deriveWorkspaceRoots(studioItems)
  const extras: Array<{ item: ReviewItem; legacyCandidates: string[] }> = []

  for (const wsRoot of workspaceRoots) {
    const wsBase = path.basename(wsRoot) || 'workspace'
    const wsPrefix = computeCanonicalWorkspacePrefix(wsRoot)
    const candidates: Array<{
      dir: string
      batch: string
      mediaType: 'image' | 'video'
      platform?: 'Static' | 'Competitor'
      exts: Set<string>
    }> = [
      {
        dir: path.join(wsRoot, 'outputs', 'anchors_v1', 'h4_statics'),
        batch: 'h4_statics',
        mediaType: 'image',
        platform: 'Static',
        exts: new Set(['.png', '.jpg', '.jpeg', '.webp'])
      },
      {
        dir: path.join(wsRoot, 'outputs', 'h4_statics'),
        batch: 'h4_statics',
        mediaType: 'image',
        platform: 'Static',
        exts: new Set(['.png', '.jpg', '.jpeg', '.webp'])
      },
      {
        dir: path.join(wsRoot, 'scratch', 'competitor_videos_for_review'),
        batch: 'competitor_videos_for_review',
        mediaType: 'video',
        platform: 'Competitor',
        exts: new Set(['.mp4', '.mov', '.webm'])
      }
    ]

    for (const spec of candidates) {
      const realSpecDir = resolveRealSafe(spec.dir)
      if (!realSpecDir || !isPathInsideDir(realSpecDir, wsRoot)) continue
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(realSpecDir, { withFileTypes: true })
      } catch {
        continue
      }
      allowedIntelDirs.add(realSpecDir)
      const sortedNames = entries
        .map((e) => e.name)
        .filter((name) => !name.startsWith('.') && !name.startsWith('_'))
        .sort((a, b) => a.localeCompare(b))

      for (const name of sortedNames) {
        const ext = path.extname(name).toLowerCase()
        if (!spec.exts.has(ext)) continue
        const fullPath = path.join(realSpecDir, name)
        let realPath: string
        let st: fs.Stats
        try {
          realPath = fs.realpathSync(fullPath)
          st = fs.statSync(realPath)
        } catch {
          continue
        }
        // Strict workspace boundary guard: reject symlinks or paths resolving outside wsRoot
        if (!st.isFile() || !isPathInsideDir(realPath, wsRoot)) continue
        if (seenReal.has(realPath)) continue
        seenReal.add(realPath)

        // Strictly order-independent, namespace-disjoint canonical key including the full
        // workspace-relative path: sibling::<wsBase>__<sha8>::<relPathFromWorkspaceRoot>
        const relFromWsRoot = path.relative(wsRoot, fullPath).split(path.sep).join('/')
        const relPath = `sibling::${wsPrefix}::${relFromWsRoot}`
        const bareRel = `${spec.batch}/${name}`

        const contentType = ALLOWED_MEDIA_MIME[ext] || 'application/octet-stream'
        localMediaAllowlist.set(fullPath, { realPath, contentType, rootDir: wsRoot })
        localMediaAllowlist.set(realPath, { realPath, contentType, rootDir: wsRoot })

        const baseItem: ReviewItem = {
          name,
          batch: spec.batch,
          relPath,
          absPath: fullPath,
          sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
          mediaType: spec.mediaType,
          isCompetitor: spec.platform === 'Competitor',
          duplicateCount: 1,
          mergedFiles: [],
          mergedRelPaths: [],
          mergedCanonicalPaths: [],
          legacyRelPaths: [],
          mergedLegacyKeys: [],
          platform: spec.platform,
          source: 'sibling',
          audio: null,
          qcVerdict: null
        }
        baseItem.sku = inferSku(baseItem)
        const legacyCandidates = Array.from(
          new Set([`${wsPrefix}/${bareRel}`, `${wsBase}/${bareRel}`, bareRel])
        )
        extras.push({ item: baseItem, legacyCandidates })
      }
    }
  }

  // Attach legacy keys (<wsPrefix>/<batch>/<name>, <wsBase>/<batch>/<name>, <batch>/<name>)
  // ONLY when globally unique and unambiguous across all backend and sibling items,
  // and ensure escaped backend:: keys and sibling:: keys NEVER inherit each other's legacyRelPaths.
  const allPrimaryRels = new Set<string>(studioPrimaryRels)
  const siblingPrimaryRels = new Set<string>()
  const siblingLegacyPool = new Set<string>()
  for (const entry of extras) {
    allPrimaryRels.add(entry.item.relPath)
    siblingPrimaryRels.add(entry.item.relPath)
    for (const lk of entry.legacyCandidates) siblingLegacyPool.add(lk)
  }

  const legacyCounts = new Map<string, number>()
  const bump = (k: string) => legacyCounts.set(k, (legacyCounts.get(k) || 0) + 1)
  for (const it of studioItems) {
    bump(it.relPath)
    if (it.relPath.startsWith('backend::')) {
      const inner = it.relPath.slice('backend::'.length)
      bump(inner)
      bump(inner.trim())
    }
    for (const k of it.legacyRelPaths || []) bump(k)
    for (const k of it.mergedRelPaths || []) bump(k)
    for (const k of it.mergedLegacyKeys || []) bump(k)
  }
  for (const entry of extras) {
    for (const lk of entry.legacyCandidates) bump(lk)
  }

  const isReservedOrPaddedLegacy = (k: string): boolean => {
    const trimmedLeft = k.trimStart()
    return (
      trimmedLeft.startsWith('sibling::') ||
      trimmedLeft.startsWith('backend::') ||
      k !== k.trim()
    )
  }

  for (const it of studioItems) {
    const isEscapedBackend = it.relPath.startsWith('backend::')
    const filterBackendLegacy = (keys: string[] | undefined): string[] =>
      (keys || []).filter(
        (k) =>
          !k.trimStart().startsWith('sibling::') &&
          !siblingPrimaryRels.has(k) &&
          !(isEscapedBackend && siblingLegacyPool.has(k))
      )
    it.legacyRelPaths = filterBackendLegacy(it.legacyRelPaths)
    it.mergedLegacyKeys = filterBackendLegacy(it.mergedLegacyKeys)
  }

  return extras.map(({ item, legacyCandidates }) => {
    item.legacyRelPaths = legacyCandidates.filter(
      (lk) =>
        !isReservedOrPaddedLegacy(lk) &&
        lk !== item.relPath &&
        !allPrimaryRels.has(lk) &&
        (legacyCounts.get(lk) || 0) === 1
    )
    return item
  })
}

export function readBatchIntelFromDir(batch: string, dirPath: string): {
  intel: BatchIntel | null
  parsedManifest: ParsedManifestResult | null
} {
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { intel: null, parsedManifest: null }
  }
  let names: string[]
  try {
    names = fs.readdirSync(dirPath)
  } catch {
    return { intel: null, parsedManifest: null }
  }

  let parsedManifest: ParsedManifestResult | null = null
  const manifestCandidates = names
    .filter((n) => /^MANIFEST.*DELIVERY.*\.json$/i.test(n) || /^MANIFEST.*\.json$/i.test(n))
    .sort((a, b) => {
      const aDel = /DELIVERY/i.test(a) ? 0 : 1
      const bDel = /DELIVERY/i.test(b) ? 0 : 1
      return aDel - bDel || a.localeCompare(b)
    })

  for (const fn of manifestCandidates) {
    const fp = path.join(dirPath, fn)
    try {
      const st = fs.statSync(fp)
      if (!st.isFile() || st.size > MAX_INTEL_FILE_BYTES) continue
      const raw = fs.readFileSync(fp, 'utf8')
      const parsed = parseDeliveryManifest(fp, raw)
      if (parsed) {
        parsedManifest = parsed
        break
      }
    } catch {
      continue
    }
  }

  const qcFiles = names
    .filter((n) => /QC.*REVIEW.*\.md$/i.test(n) || /^QC_.*\.md$/i.test(n))
    .sort((a, b) => {
      // Prioritize R2 / newer revision reports first
      const rA = /R(\d+)/i.exec(a)?.[1]
      const rB = /R(\d+)/i.exec(b)?.[1]
      const nA = rA ? Number(rA) : 1
      const nB = rB ? Number(rB) : 1
      if (nA !== nB) return nB - nA
      return b.localeCompare(a)
    })

  const qcReports = []
  for (const fn of qcFiles) {
    const fp = path.join(dirPath, fn)
    try {
      const st = fs.statSync(fp)
      if (!st.isFile() || st.size > MAX_INTEL_FILE_BYTES) continue
      const md = fs.readFileSync(fp, 'utf8')
      qcReports.push(parseQcReportMarkdown(fn, fp, md))
    } catch {
      continue
    }
  }

  if (!parsedManifest && qcReports.length === 0) {
    return { intel: null, parsedManifest: null }
  }

  return {
    intel: {
      batch,
      manifest: parsedManifest?.summary ?? null,
      qcReports
    },
    parsedManifest
  }
}

async function readLocalMediaChunk(
  entry: { realPath: string; contentType: string; rootDir: string },
  offset: number,
  chunkLen: number
): Promise<ReviewMediaChunkResponse> {
  // Re-verify canonical realpath stays strictly inside its authorized root before opening
  let verifiedRealPath: string
  try {
    verifiedRealPath = await fs.promises.realpath(entry.realPath)
  } catch {
    return { ok: false, statusCode: 404, error: 'Media file not found' }
  }
  if (!isPathInsideDir(verifiedRealPath, entry.rootDir)) {
    return { ok: false, statusCode: 403, error: 'Path escapes authorized workspace root' }
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  const fh = await fs.promises.open(verifiedRealPath, openFlags)
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      return { ok: false, statusCode: 404, error: 'Not a regular file' }
    }
    const totalSize = st.size
    if (totalSize === 0 || offset >= totalSize) {
      return {
        ok: true,
        base64: '',
        start: offset,
        end: offset,
        bytesRead: 0,
        totalSize,
        contentType: entry.contentType,
        done: true,
        statusCode: offset >= totalSize && totalSize > 0 ? 416 : 200,
        previewActive: false
      }
    }

    const toRead = Math.min(chunkLen, totalSize - offset)
    const buf = Buffer.alloc(toRead)
    let totalRead = 0
    while (totalRead < toRead) {
      const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, offset + totalRead)
      if (bytesRead <= 0) {
        return {
          ok: false,
          statusCode: 502,
          error: `本地媒体读取不完整（short read）：预期 ${toRead} 字节，实际 ${totalRead} 字节`
        }
      }
      totalRead += bytesRead
    }
    const done = offset + totalRead >= totalSize
    return {
      ok: true,
      base64: buf.toString('base64'),
      start: offset,
      end: offset + Math.max(0, totalRead - 1),
      bytesRead: totalRead,
      totalSize,
      contentType: entry.contentType,
      done,
      statusCode: 206,
      previewActive: false
    }
  } finally {
    await fh.close()
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  disposables.length = 0
  localMediaAllowlist.clear()
  allowedIntelDirs.clear()
  allowedWorkspaceRoots.clear()
  knownRemoteItemPaths.clear()

  disposables.push(
    orca.settings.onDidChange(({ key }) => {
      if (key === 'studioUrl') {
        void orca.storage.delete(STUDIO_URL_STORAGE_OVERRIDE_KEY).catch(() => {})
      }
    })
  )

  disposables.push(
    orca.panels.handle('review.health', async (_input, { signal }): Promise<ReviewHealthResponse> => {
      const url = await getStudioUrl(orca)
      const t0 = Date.now()
      try {
        const res = await fetchStudioStatePayload(url, 5000, signal)
        const latencyMs = Date.now() - t0
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return { online: false, url, latencyMs, error: `HTTP ${res.statusCode}` }
        }
        const parsed = parseJsonObject<{ items?: unknown[] }>(res.body)
        return {
          online: true,
          url,
          latencyMs,
          itemCount: Array.isArray(parsed.items) ? parsed.items.length : 0
        }
      } catch (err) {
        return { online: false, url, latencyMs: Date.now() - t0, error: formatError(err) }
      }
    })
  )

  disposables.push(
    orca.panels.handle(
      'review.testConnection',
      async (input: ReviewTestConnectionInput, { signal }): Promise<ReviewHealthResponse> => {
        const checked = validateStudioUrl(input?.url)
        if (!checked.ok) {
          return {
            online: false,
            url: typeof input?.url === 'string' ? input.url.trim() : '',
            error: checked.error
          }
        }
        const t0 = Date.now()
        try {
          const res = await fetchStudioStatePayload(checked.url, 5000, signal)
          const latencyMs = Date.now() - t0
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return { online: false, url: checked.url, latencyMs, error: `HTTP ${res.statusCode}` }
          }
          const parsed = parseJsonObject<{ items?: unknown[] }>(res.body)
          return {
            online: true,
            url: checked.url,
            latencyMs,
            itemCount: Array.isArray(parsed.items) ? parsed.items.length : 0
          }
        } catch (err) {
          return { online: false, url: checked.url, latencyMs: Date.now() - t0, error: formatError(err) }
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'review.setStudioUrl',
      async (input: ReviewSetStudioUrlInput): Promise<ReviewSetStudioUrlResponse> => {
        return await setStudioUrl(orca, input?.url)
      }
    )
  )

  disposables.push(
    orca.panels.handle('review.loadAll', async (_input, { signal }): Promise<ReviewLoadAllResponse> => {
      const url = await getStudioUrl(orca)
      try {
        const [itemsRes, memoryRes] = await Promise.all([
          fetchStudioStatePayload(url, 15000, signal),
          httpRequest(`${url}/api/memory`, { method: 'GET', timeoutMs: 6000, signal }).catch(
            (): HttpResult => ({ statusCode: 404, headers: {}, body: Buffer.from('', 'utf8') })
          )
        ])

        if (itemsRes.statusCode < 200 || itemsRes.statusCode >= 300) {
          return {
            online: false,
            url,
            error: `GET /api/items 返回 HTTP ${itemsRes.statusCode}`
          }
        }

        const itemsJson = parseJsonObject<{
          items?: ReviewItem[]
          decisions?: Record<string, DecisionRecord>
          defectCatalog?: DefectCatalogItem[]
          memory?: MemoryAnalysis | null
          dedupStats?: DedupStats | null
          paths?: ArtifactPaths
        }>(itemsRes.body)

        let memoryAnalysis: MemoryAnalysis | null = itemsJson.memory ?? null
        let negativeMemoryMd = ''
        let skillProposalsMd = ''
        let paths: ArtifactPaths = itemsJson.paths ?? {}

        if (memoryRes.statusCode >= 200 && memoryRes.statusCode < 300) {
          try {
            const memJson = parseJsonObject<{
              analysis?: MemoryAnalysis | null
              negativeMemoryMd?: string
              skillProposalsMd?: string
              paths?: ArtifactPaths
            }>(memoryRes.body)
            if (memJson.analysis) memoryAnalysis = memJson.analysis
            negativeMemoryMd = clampMarkdown(memJson.negativeMemoryMd)
            skillProposalsMd = clampMarkdown(memJson.skillProposalsMd)
            if (memJson.paths) paths = memJson.paths
          } catch (memErr) {
            orca.log(`review.loadAll: /api/memory parse warning: ${formatError(memErr)}`)
          }
        }

        localMediaAllowlist.clear()
        allowedIntelDirs.clear()
        allowedWorkspaceRoots.clear()
        knownRemoteItemPaths.clear()

        const studioItems: ReviewItem[] = (Array.isArray(itemsJson.items) ? itemsJson.items : []).map(
          (raw) => {
            const item: ReviewItem = {
              ...raw,
              mediaType: isImageMedia(raw) ? 'image' : 'video',
              duplicateCount:
                typeof raw.duplicateCount === 'number' && raw.duplicateCount >= 1
                  ? raw.duplicateCount
                  : 1,
              mergedFiles: Array.isArray(raw.mergedFiles) ? raw.mergedFiles : [],
              mergedRelPaths: Array.isArray(raw.mergedRelPaths) ? raw.mergedRelPaths : [],
              mergedCanonicalPaths: Array.isArray(raw.mergedCanonicalPaths)
                ? raw.mergedCanonicalPaths
                : [],
              legacyRelPaths: Array.isArray(raw.legacyRelPaths) ? raw.legacyRelPaths : [],
              mergedLegacyKeys: Array.isArray(raw.mergedLegacyKeys) ? raw.mergedLegacyKeys : [],
              source: 'studio'
            }
            item.sku = inferSku(item)
            item.platform = inferPlatform(item)
            if (item.isCompetitor === undefined) {
              item.isCompetitor = item.platform === 'Competitor'
            }
            if (typeof raw.durationSec === 'number' && raw.durationSec > 0) {
              item.video = {
                ...(item.video ?? {}),
                durationSec: item.video?.durationSec ?? raw.durationSec
              }
            }
            return item
          }
        )

        const localMode = isLocalStudioUrl(url)
        if (localMode) {
          for (const item of studioItems) {
            if (!item.absPath) continue
            const ext = path.extname(item.absPath).toLowerCase()
            const contentType = ALLOWED_MEDIA_MIME[ext]
            if (!contentType) continue
            const realPath = resolveRealSafe(item.absPath)
            if (!realPath) continue
            try {
              const st = fs.statSync(realPath)
              if (!st.isFile()) continue
              const rootDir = path.dirname(realPath)
              localMediaAllowlist.set(item.absPath, { realPath, contentType, rootDir })
              localMediaAllowlist.set(realPath, { realPath, contentType, rootDir })
            } catch {
              // Skip unreadable paths
            }
          }
        }
        const localSiblingItems = localMode ? discoverSiblingMedia(studioItems) : []
        const hasMissingLocalStudioFiles = localMode
          ? studioItems.some((it) => Boolean(it.absPath) && !fs.existsSync(it.absPath))
          : true

        const remoteSiblingItems: ReviewItem[] = []
        if (!localMode || localSiblingItems.length === 0 || hasMissingLocalStudioFiles) {
          try {
            const sibRes = await httpRequest(`${url}/api/siblings`, {
              method: 'GET',
              timeoutMs: 10_000,
              signal
            })
            if (sibRes.statusCode >= 200 && sibRes.statusCode < 300) {
              const sibJson = parseJsonObject<{ ok?: boolean; items?: ReviewItem[] }>(sibRes.body)
              const existingRels = new Set<string>([
                ...studioItems.map((x) => x.relPath),
                ...localSiblingItems.map((x) => x.relPath)
              ])
              const existingAbs = new Set<string>([
                ...studioItems.map((x) => x.absPath),
                ...localSiblingItems.map((x) => x.absPath)
              ])
              for (const raw of Array.isArray(sibJson.items) ? sibJson.items : []) {
                if (!raw || !raw.relPath || !raw.absPath) continue
                if (existingRels.has(raw.relPath) || existingAbs.has(raw.absPath)) continue
                existingRels.add(raw.relPath)
                existingAbs.add(raw.absPath)
                const item: ReviewItem = {
                  ...raw,
                  mediaType: isImageMedia(raw) ? 'image' : 'video',
                  duplicateCount:
                    typeof raw.duplicateCount === 'number' && raw.duplicateCount >= 1
                      ? raw.duplicateCount
                      : 1,
                  mergedFiles: Array.isArray(raw.mergedFiles) ? raw.mergedFiles : [],
                  mergedRelPaths: Array.isArray(raw.mergedRelPaths) ? raw.mergedRelPaths : [],
                  mergedCanonicalPaths: Array.isArray(raw.mergedCanonicalPaths)
                    ? raw.mergedCanonicalPaths
                    : [],
                  legacyRelPaths: Array.isArray(raw.legacyRelPaths) ? raw.legacyRelPaths : [],
                  mergedLegacyKeys: Array.isArray(raw.mergedLegacyKeys) ? raw.mergedLegacyKeys : [],
                  source: 'sibling'
                }
                item.sku = inferSku(item)
                item.platform = inferPlatform(item)
                if (item.isCompetitor === undefined) {
                  item.isCompetitor = item.platform === 'Competitor'
                }
                remoteSiblingItems.push(item)
              }
            }
          } catch (sibErr) {
            orca.log(`review.loadAll: /api/siblings fallback warning: ${formatError(sibErr)}`)
          }
        }

        const allItems = [...studioItems, ...localSiblingItems, ...remoteSiblingItems]
        for (const item of allItems) {
          if (item.absPath) {
            knownRemoteItemPaths.set(item.absPath, item.batch)
          }
        }

        // Collect read-only batch intel (MANIFEST + QC reports) keyed by canonical directory path
        // so multiple workspaces with the same leaf batch name (e.g. 14x phase3b_final) never collide.
        // In remote mode (!localMode), skip local FS completely and rely strictly on HTTP.
        const batchIntel: Record<string, BatchIntel> = {}
        const manifestByDir = new Map<string, ParsedManifestResult['byFilename']>()
        const manifestByWorkspace = new Map<string, ParsedManifestResult['byFilename']>()
        const qcVerdictByDir = new Map<string, Record<string, string>>()
        const uniqueDirs = new Map<string, { batch: string; rawDir: string }>()
        const batchDirCounts = new Map<string, number>()

        for (const item of allItems) {
          const rawDir = path.dirname(item.absPath)
          const dirKey = localMode
            ? normalizeDirKey(resolveRealSafe(rawDir) || rawDir)
            : normalizeDirKey(rawDir)
          item.intelKey = dirKey
          if (!uniqueDirs.has(dirKey)) {
            uniqueDirs.set(dirKey, { batch: item.batch, rawDir })
            batchDirCounts.set(item.batch, (batchDirCounts.get(item.batch) || 0) + 1)
          }
        }

        const applyIntelForDir = (
          dirKey: string,
          batch: string,
          intel: BatchIntel | null,
          parsedManifest: ParsedManifestResult | null
        ) => {
          if (!intel) return
          const normalizedIntel: BatchIntel = { ...intel, batch, dirPath: dirKey }
          batchIntel[dirKey] = normalizedIntel
          if (parsedManifest) {
            manifestByDir.set(dirKey, {
              ...(manifestByDir.get(dirKey) ?? {}),
              ...parsedManifest.byFilename
            })
            const wsPrefix = deriveWorkspacePrefixKey(dirKey)
            if (wsPrefix) {
              manifestByWorkspace.set(wsPrefix, {
                ...(manifestByWorkspace.get(wsPrefix) ?? {}),
                ...parsedManifest.byFilename
              })
            }
          }
          const verdictMap = qcVerdictByDir.get(dirKey) ?? {}
          for (const rep of intel.qcReports) {
            for (const row of rep.rows) {
              if (!verdictMap[row.filename] && row.verdict) {
                verdictMap[row.filename] = row.verdict.replace(/^[^\w\u4e00-\u9fa5]+/, '').trim()
              }
            }
          }
          qcVerdictByDir.set(dirKey, verdictMap)
        }

        const missingLocalDirs = new Set<string>()
        for (const [dirKey, { batch, rawDir }] of uniqueDirs.entries()) {
          if (localMode && rawDir && fs.existsSync(rawDir)) {
            const { intel, parsedManifest } = readBatchIntelFromDir(batch, rawDir)
            applyIntelForDir(dirKey, batch, intel, parsedManifest)
          } else {
            missingLocalDirs.add(dirKey)
          }
        }

        if (missingLocalDirs.size > 0) {
          try {
            const intelRes = await httpRequest(`${url}/api/batch-intel`, {
              method: 'GET',
              timeoutMs: 10_000,
              signal
            })
            if (intelRes.statusCode >= 200 && intelRes.statusCode < 300) {
              const intelJson = parseJsonObject<{
                ok?: boolean
                byDir?: Record<string, RemoteBatchIntelPayload>
                batches?: Record<string, RemoteBatchIntelPayload>
              }>(intelRes.body)

              const remoteByDirRaw =
                intelJson.byDir && typeof intelJson.byDir === 'object' ? intelJson.byDir : null
              const remoteByDir = new Map<string, RemoteBatchIntelPayload>()
              if (remoteByDirRaw) {
                for (const [k, v] of Object.entries(remoteByDirRaw)) {
                  remoteByDir.set(normalizeDirKey(k), v)
                }
              }
              const remoteBatches =
                intelJson.batches && typeof intelJson.batches === 'object' ? intelJson.batches : {}

              for (const dirKey of missingLocalDirs) {
                const info = uniqueDirs.get(dirKey)
                if (!info) continue
                const { batch } = info
                let rawPayload = remoteByDir.get(dirKey)
                if (!rawPayload && (!remoteByDirRaw || remoteByDir.size === 0)) {
                  if ((batchDirCounts.get(batch) || 0) === 1) {
                    rawPayload = remoteBatches[batch]
                  }
                }
                if (rawPayload) {
                  const { intel, parsedManifest } = parseRemoteBatchIntelPayload(batch, rawPayload)
                  applyIntelForDir(dirKey, batch, intel, parsedManifest)
                }
              }
            }
          } catch (intelErr) {
            orca.log(`review.loadAll: /api/batch-intel fallback warning: ${formatError(intelErr)}`)
          }
        }

        // Share phase3b_final intel with sibling h4_statics ONLY within the SAME workspace root
        for (const [dirKey, { batch }] of uniqueDirs.entries()) {
          if (batch !== 'h4_statics' || batchIntel[dirKey]) continue
          const wsPrefix = deriveWorkspacePrefixKey(dirKey)
          if (!wsPrefix) continue
          const sameWsPrimary = Object.entries(batchIntel).find(
            ([k, b]) =>
              k !== dirKey &&
              deriveWorkspacePrefixKey(k) === wsPrefix &&
              (b.manifest || b.qcReports.length > 0)
          )?.[1]
          if (sameWsPrimary) {
            batchIntel[dirKey] = {
              ...sameWsPrimary,
              batch: 'h4_statics',
              dirPath: dirKey
            }
          }
        }

        // Backward-compatible bare batch aliases ONLY when a batch name maps to a single unique dir
        for (const [dirKey, intel] of Object.entries(batchIntel)) {
          if (
            dirKey.includes('/') &&
            (batchDirCounts.get(intel.batch) || 0) === 1 &&
            !batchIntel[intel.batch]
          ) {
            batchIntel[intel.batch] = intel
          }
        }

        // Enrich items strictly from their own directory's manifest & QC details (plus same-workspace manifest for H4 statics)
        for (const item of allItems) {
          const dirKey = item.intelKey || normalizeDirKey(path.dirname(item.absPath))
          const wsPrefix = deriveWorkspacePrefixKey(dirKey)
          const m =
            manifestByDir.get(dirKey)?.[item.name] ??
            (wsPrefix ? manifestByWorkspace.get(wsPrefix)?.[item.name] : undefined)
          if (m) {
            if (m.sha256) {
              item.sha256 = m.sha256
              if (!item.shaShort) item.shaShort = m.sha256.slice(0, 10)
            }
            if (m.width || m.height || m.durationSec || m.fps) {
              item.video = {
                width: m.width ?? item.video?.width ?? null,
                height: m.height ?? item.video?.height ?? null,
                fps: m.fps ?? item.video?.fps ?? null,
                pixFmt: m.pixFmt ?? item.video?.pixFmt ?? null,
                profile: m.profile ?? item.video?.profile ?? null,
                colorSpace: m.colorSpace ?? item.video?.colorSpace ?? null,
                durationSec: m.durationSec ?? item.video?.durationSec ?? null
              }
            }
            if (m.sampleRate || m.aacMaxStep !== undefined) {
              item.audio = {
                ...(item.audio ?? {}),
                sampleRate: m.sampleRate ?? item.audio?.sampleRate ?? null,
                channels: m.channels ?? item.audio?.channels ?? null,
                bitRate: m.bitRate ?? item.audio?.bitRate ?? null,
                aacMaxStep: m.aacMaxStep ?? item.audio?.aacMaxStep ?? null,
                aacMonoPk: m.aacMonoPk ?? item.audio?.aacMonoPk ?? null,
                aacClipped: m.aacClipped ?? item.audio?.aacClipped ?? null
              }
            }
            if (m.track) item.track = m.track
            if (m.scp) item.scp = m.scp
          }
          const dirVerdict = qcVerdictByDir.get(dirKey)?.[item.name]
          if (!item.qcVerdict && dirVerdict) {
            item.qcVerdict = dirVerdict
          }
        }

        return {
          online: true,
          url,
          items: allItems,
          decisions:
            itemsJson.decisions && typeof itemsJson.decisions === 'object' ? itemsJson.decisions : {},
          defectCatalog: Array.isArray(itemsJson.defectCatalog) ? itemsJson.defectCatalog : [],
          memory: memoryAnalysis,
          dedupStats: itemsJson.dedupStats ?? null,
          negativeMemoryMd,
          skillProposalsMd,
          paths,
          batchIntel
        }
      } catch (err) {
        return { online: false, url, error: formatError(err) }
      }
    })
  )

  disposables.push(
    orca.panels.handle(
      'review.batchIntel',
      async (input: ReviewBatchIntelInput, { signal }): Promise<ReviewBatchIntelResponse> => {
        const absPath = typeof input?.absPath === 'string' ? input.absPath.trim() : ''
        if (!absPath) {
          return { ok: false, error: 'Missing absPath' }
        }
        const url = await getStudioUrl(orca)
        const localMode = isLocalStudioUrl(url)
        if (localMode) {
          const dir = path.dirname(absPath)
          const realDir = resolveRealSafe(dir)
          if (realDir && allowedIntelDirs.has(realDir)) {
            const batch = path.basename(realDir)
            const { intel } = readBatchIntelFromDir(batch, realDir)
            return { ok: true, intel: intel ? { ...intel, dirPath: normalizeDirKey(realDir) } : null }
          }
        }
        // Remote HTTP fallback strictly for items discovered in the active review studio
        const knownBatch = knownRemoteItemPaths.get(absPath)
        if (knownBatch) {
          try {
            const res = await httpRequest(
              `${url}/api/batch-intel?p=${encodeURIComponent(absPath)}`,
              { method: 'GET', timeoutMs: 8000, signal }
            )
            if (res.statusCode >= 200 && res.statusCode < 300) {
              const parsed = parseJsonObject<{
                ok?: boolean
                batch?: string
                dirPath?: string
                intel?: RemoteBatchIntelPayload | null
                error?: string
              }>(res.body)
              if (parsed.ok) {
                const { intel } = parseRemoteBatchIntelPayload(
                  parsed.batch || knownBatch,
                  parsed.intel
                )
                return {
                  ok: true,
                  intel: intel
                    ? { ...intel, dirPath: parsed.dirPath || normalizeDirKey(path.dirname(absPath)) }
                    : null
                }
              }
              return { ok: false, error: parsed.error || 'Remote batch intel error' }
            }
            return { ok: false, error: `HTTP ${res.statusCode}` }
          } catch (err) {
            return { ok: false, error: formatError(err) }
          }
        }
        return { ok: false, error: 'Directory not in active review batch' }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'review.decision',
      async (input: ReviewDecisionInput, { signal }): Promise<ReviewDecisionResponse> => {
        const url = await getStudioUrl(orca)
        try {
          const res = await httpRequest(`${url}/api/decision`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(input),
            timeoutMs: 8000,
            signal
          })
          const parsed = parseJsonObject<ReviewDecisionResponse>(res.body)
          if (res.statusCode < 200 || res.statusCode >= 300 || !parsed.ok) {
            return {
              ok: false,
              error: parsed.error || `HTTP ${res.statusCode}`
            }
          }
          return parsed
        } catch (err) {
          return { ok: false, error: formatError(err) }
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'review.proposalStatus',
      async (
        input: ReviewProposalStatusInput,
        { signal }
      ): Promise<ReviewProposalStatusResponse> => {
        const url = await getStudioUrl(orca)
        try {
          const res = await httpRequest(`${url}/api/proposal-status`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(input),
            timeoutMs: 8000,
            signal
          })
          const parsed = parseJsonObject<ReviewProposalStatusResponse>(res.body)
          if (res.statusCode < 200 || res.statusCode >= 300 || !parsed.ok) {
            return { ok: false, error: parsed.error || `HTTP ${res.statusCode}` }
          }
          return {
            ...parsed,
            negativeMemoryMd: clampMarkdown(parsed.negativeMemoryMd),
            skillProposalsMd: clampMarkdown(parsed.skillProposalsMd)
          }
        } catch (err) {
          return { ok: false, error: formatError(err) }
        }
      }
    )
  )

  disposables.push(
    orca.panels.handle('review.exportMd', async (_input, { signal }): Promise<ReviewExportResponse> => {
      const url = await getStudioUrl(orca)
      try {
        const res = await httpRequest(`${url}/api/export-md`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: '{}',
          timeoutMs: 8000,
          signal
        })
        const parsed = parseJsonObject<ReviewExportResponse>(res.body)
        if (res.statusCode < 200 || res.statusCode >= 300 || !parsed.ok) {
          return { ok: false, error: parsed.error || `HTTP ${res.statusCode}` }
        }
        return parsed
      } catch (err) {
        return { ok: false, error: formatError(err) }
      }
    })
  )

  disposables.push(
    orca.panels.handle(
      'review.mediaAbort',
      async (input: ReviewMediaAbortInput): Promise<ReviewMediaAbortResponse> => {
        const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : ''
        if (!requestId) {
          return { ok: true, aborted: 0 }
        }
        const controllers = activeMediaRequests.get(requestId)
        if (!controllers || controllers.size === 0) {
          return { ok: true, aborted: 0 }
        }
        activeMediaRequests.delete(requestId)
        let aborted = 0
        for (const ac of controllers) {
          if (!ac.signal.aborted) {
            ac.abort()
            aborted += 1
          }
        }
        return { ok: true, aborted }
      }
    )
  )

  disposables.push(
    orca.panels.handle(
      'review.mediaChunk',
      async (input: ReviewMediaChunkInput, { signal }): Promise<ReviewMediaChunkResponse> => {
        const absPath = typeof input?.absPath === 'string' ? input.absPath : ''
        if (!absPath) {
          return { ok: false, statusCode: 400, error: 'Missing absPath' }
        }
        const offset = Math.max(0, Math.floor(Number(input.offset) || 0))
        const requestedLen = Math.floor(Number(input.length) || MAX_CHUNK_BYTES)
        const chunkLen = Math.min(MAX_CHUNK_BYTES, Math.max(1024, requestedLen))
        const endReq = offset + chunkLen - 1
        const quality: MediaQuality = input.quality === 'preview' ? 'preview' : 'original'
        const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : ''

        // Register requestId -> AbortController SYNCHRONOUSLY before awaiting settings so a
        // review.mediaAbort arriving during settings resolution cancels cleanly before any I/O.
        const chunkAbort = new AbortController()
        const onHostAbort = () => chunkAbort.abort()
        if (signal) {
          if (signal.aborted) {
            return { ok: false, statusCode: 499, error: 'Request aborted' }
          }
          signal.addEventListener('abort', onHostAbort, { once: true })
        }
        let reqSet: Set<AbortController> | undefined
        if (requestId) {
          reqSet = activeMediaRequests.get(requestId)
          if (!reqSet) {
            reqSet = new Set<AbortController>()
            activeMediaRequests.set(requestId, reqSet)
          }
          reqSet.add(chunkAbort)
        }

        let localEntry: { realPath: string; contentType: string; rootDir: string } | undefined
        try {
          const url = await getStudioUrl(orca)
          if (chunkAbort.signal.aborted) {
            return { ok: false, statusCode: 499, error: 'Request aborted' }
          }
          const localMode = isLocalStudioUrl(url)

          // In local loopback mode, read allowlisted disk files directly (instant, zero HTTP hops).
          localEntry = localMode ? localMediaAllowlist.get(absPath) : undefined
          if (localMode && localEntry) {
            try {
              return await readLocalMediaChunk(localEntry, offset, chunkLen)
            } catch {
              // Fall through to HTTP if local direct read unexpectedly fails
            }
          }

          const encodedPath = encodeURIComponent(absPath)
          const candidateUrls: string[] =
            !localMode && quality === 'preview' && isVideoPath(absPath)
              ? [
                  `${url}/api/preview?path=${encodedPath}`,
                  `${url}/api/media?path=${encodedPath}`,
                  `${url}/media?p=${encodedPath}`
                ]
              : [
                  `${url}/api/media?path=${encodedPath}`,
                  `${url}/media?p=${encodedPath}`
                ]

          let res: HttpResult | null = null
          for (let i = 0; i < candidateUrls.length; i += 1) {
            if (chunkAbort.signal.aborted) {
              return { ok: false, statusCode: 499, error: 'Request aborted' }
            }
            const targetUrl = candidateUrls[i]
            const isPreviewEndpoint = targetUrl.includes('/api/preview?')
            res = await httpRequest(targetUrl, {
              method: 'GET',
              headers: { Range: `bytes=${offset}-${endReq}` },
              timeoutMs: isPreviewEndpoint ? 30_000 : 15_000,
              maxBytes: MAX_CHUNK_BYTES + 128 * 1024,
              signal: chunkAbort.signal
            })
            if (res.statusCode !== 404 || i === candidateUrls.length - 1) {
              break
            }
          }

          if (!res) {
            return { ok: false, statusCode: 500, error: '媒体请求未返回响应' }
          }

          if (res.statusCode === 404 && localEntry) {
            return await readLocalMediaChunk(localEntry, offset, chunkLen)
          }

          const previewActive = headerString(res.headers, 'x-review-preview').trim() === '1'

          if (res.statusCode === 416) {
            return {
              ok: true,
              base64: '',
              start: offset,
              end: offset,
              bytesRead: 0,
              totalSize: offset,
              contentType: 'application/octet-stream',
              done: true,
              statusCode: 416,
              previewActive
            }
          }

          if (res.statusCode !== 200 && res.statusCode !== 206) {
            return {
              ok: false,
              statusCode: res.statusCode,
              error: `媒体请求失败 (HTTP ${res.statusCode})`
            }
          }

          const contentType = headerString(res.headers, 'content-type') || 'application/octet-stream'
          let start = offset
          let end = offset + res.body.length - 1
          let totalSize = res.body.length
          let bodySlice = res.body

          const contentRange = headerString(res.headers, 'content-range')
          const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(contentRange.trim())
          if (res.statusCode === 206) {
            if (!rangeMatch) {
              return {
                ok: false,
                statusCode: 502,
                error: `HTTP 206 缺少有效的有限 Content-Range 响应头 (${contentRange || 'empty'})`
              }
            }
            start = Number(rangeMatch[1])
            end = Number(rangeMatch[2])
            totalSize = Number(rangeMatch[3])
            const expectedSliceEnd = Math.min(endReq, totalSize - 1)
            const expectedSliceLen =
              expectedSliceEnd >= offset ? expectedSliceEnd - offset + 1 : -1
            const declaredSpan = end >= start ? end - start + 1 : -1
            if (
              !Number.isSafeInteger(totalSize) ||
              totalSize <= 0 ||
              start !== offset ||
              end < start ||
              end >= totalSize ||
              declaredSpan !== expectedSliceLen ||
              bodySlice.length > chunkLen ||
              bodySlice.length !== expectedSliceLen
            ) {
              return {
                ok: false,
                statusCode: 502,
                error: `媒体分片范围或长度不匹配：requested=${offset}-${endReq}, Content-Range=${contentRange}, body=${bodySlice.length}, expected=${expectedSliceLen}`
              }
            }
          } else {
            const rawCl = headerString(res.headers, 'content-length').trim()
            const cl = rawCl ? Number(rawCl) : NaN
            if (rawCl && (!Number.isFinite(cl) || cl < 0 || res.body.length !== cl)) {
              return {
                ok: false,
                statusCode: 502,
                error: `媒体响应长度不匹配：预期 ${rawCl} 字节，实际 ${res.body.length} 字节`
              }
            }
            totalSize = Number.isFinite(cl) && cl > 0 ? cl : res.body.length
            if (offset > 0 && offset < res.body.length) {
              bodySlice = res.body.subarray(offset, Math.min(res.body.length, offset + chunkLen))
              start = offset
              end = offset + bodySlice.length - 1
            } else {
              start = 0
              end = Math.max(0, bodySlice.length - 1)
            }
          }

          const done = totalSize === 0 || start + bodySlice.length >= totalSize
          return {
            ok: true,
            base64: bodySlice.toString('base64'),
            start,
            end,
            bytesRead: bodySlice.length,
            totalSize,
            contentType,
            done,
            statusCode: res.statusCode,
            previewActive
          }
        } catch (err) {
          if (chunkAbort.signal.aborted) {
            return { ok: false, statusCode: 499, error: 'Request aborted' }
          }
          if (localEntry) {
            try {
              return await readLocalMediaChunk(localEntry, offset, chunkLen)
            } catch {
              // fall through to original error
            }
          }
          return { ok: false, error: formatError(err) }
        } finally {
          if (signal) {
            signal.removeEventListener('abort', onHostAbort)
          }
          if (reqSet) {
            reqSet.delete(chunkAbort)
            if (reqSet.size === 0 && activeMediaRequests.get(requestId) === reqSet) {
              activeMediaRequests.delete(requestId)
            }
          }
        }
      }
    )
  )
}

export function deactivate(): void {
  abortAllActiveMediaRequests()
  localMediaAllowlist.clear()
  allowedIntelDirs.clear()
  allowedWorkspaceRoots.clear()
  knownRemoteItemPaths.clear()
  destroyKeepAliveAgents()
  while (disposables.length > 0) {
    disposables.pop()?.dispose()
  }
}
