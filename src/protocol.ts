export type Verdict = '' | 'Go' | 'Fix' | 'Reject'
export type AssetPlatform = 'Meta' | 'TikTok' | 'Competitor' | 'Static' | 'Other'
export type SafeZonePreset = 'off' | 'tiktok' | 'meta'
export type MediaQuality = 'preview' | 'original'

export interface AudioMetrics {
  lufs?: number | null
  tp?: number | null
  plosives?: number | null
  jumps?: number | null
  wpm?: number | null
  sampleRate?: number | null
  channels?: number | null
  bitRate?: number | null
  aacMaxStep?: number | null
  aacMonoPk?: number | null
  aacClipped?: number | null
}

export interface VideoTechSpec {
  width?: number | null
  height?: number | null
  fps?: string | null
  pixFmt?: string | null
  profile?: string | null
  colorSpace?: string | null
  durationSec?: number | null
}

export interface InheritedDecisionInfo {
  sourceKey: string
  record: DecisionRecord
}

export interface DecisionConflictEntry {
  key: string
  record: DecisionRecord
}

export interface ReviewItem {
  name: string
  batch: string
  relPath: string
  absPath: string
  sizeMB: number
  shaShort?: string | null
  sha256?: string | null
  mediaType?: 'video' | 'image'
  sku?: string
  isCompetitor?: boolean
  duplicateCount?: number
  mergedFiles?: string[]
  mergedRelPaths?: string[]
  mergedCanonicalPaths?: string[]
  legacyRelPaths?: string[]
  mergedLegacyKeys?: string[]
  decisionKey?: string | null
  inheritedDecision?: InheritedDecisionInfo | null
  conflictingDecisions?: DecisionConflictEntry[]
  dedupMethod?: string | null
  durationSec?: number | null
  platform?: AssetPlatform
  source?: 'studio' | 'sibling'
  audio?: AudioMetrics | null
  video?: VideoTechSpec | null
  qcVerdict?: string | null
  track?: string | null
  scp?: string | null
  intelKey?: string | null
}

export interface DedupSkuStat {
  raw: number
  unique: number
  removed: number
}

export interface DedupStats {
  rawCompetitorCount: number
  uniqueCompetitorCount: number
  removedDuplicatesCount: number
  exactHashRemovedCount?: number
  visualHashRemovedCount?: number
  bySku: Record<string, DedupSkuStat>
}

export interface DecisionRecord {
  verdict?: Verdict
  tags?: string[]
  timestampSec?: string
  note?: string
  batch?: string
  sku?: string
  reviewer?: string
  updatedAt?: string
}

export interface DefectCatalogItem {
  id: string
  label: string
  category?: string
  severity: 'P0' | 'P1' | string
  target_skills?: string[]
  avoid_prompt?: string
  skill_patch_hint?: string
}

export interface MemoryExample {
  relPath: string
  verdict: string
  timestampSec?: string
  note?: string
  sku?: string
}

export interface AvoidRule {
  tagId?: string
  severity: string
  label: string
  category?: string
  count: number
  skus: string[]
  targetSkills: string[]
  avoidPrompt: string
  examples: MemoryExample[]
}

export interface SkillProposal {
  id: string
  skill: string
  skillPath: string
  tagId?: string
  tagLabel: string
  category?: string
  severity: string
  priority: 'HIGH' | 'MEDIUM' | 'LOW' | string
  priorityLabel: string
  status: 'pending' | 'adopted' | 'dismissed' | string
  count: number
  avoidRule: string
  patchSuggestion: string
  skus?: string[]
  evidence: MemoryExample[]
}

export interface MemorySummary {
  activeAvoidRulesCount: number
  pendingProposalsCount: number
  highPriorityPendingCount: number
  taggedNegativeCount: number
  negativeCount: number
  untaggedNegativeCount: number
  goCount: number
  totalReviewed: number
}

export interface MemoryAnalysis {
  summary: MemorySummary
  activeAvoidRules: AvoidRule[]
  proposals: SkillProposal[]
}

export interface ArtifactPaths {
  decisionsJson?: string
  negativeMemoryMd?: string
  skillProposalsMd?: string
  decisionsMd?: string
  mirrored?: string[]
}

export interface QcDeliverableRow {
  filename: string
  channelOrType: string
  sha256: string
  track1: string
  track2: string
  track3: string
  verdict: string
  rationale: string
  reportName: string
}

export interface QcReportSummary {
  reportName: string
  reportPath: string
  title: string
  headlineVerdict: string
  openItemsCount: number | null
  rows: QcDeliverableRow[]
}

export interface ManifestFixItem {
  id: string
  severity: string
  action: string
  verification: string
}

export interface ManifestSummary {
  manifestPath: string
  sku: string
  productName: string
  stage: string
  status: string
  generatedAt: string
  fixRoundId: string
  bossReviewFeedback: string
  closedOpenItems: ManifestFixItem[]
  guardrails: Record<string, string | boolean>
}

export interface ScriptPackSummary {
  filename: string
  absPath: string
  content: string
}

export interface BatchIntel {
  batch: string
  dirPath?: string
  manifest: ManifestSummary | null
  qcReports: QcReportSummary[]
  scriptPacks?: ScriptPackSummary[]
}

export interface ReviewHealthResponse {
  online: boolean
  url: string
  itemCount?: number
  latencyMs?: number
  error?: string
}

export interface ReviewTestConnectionInput {
  url: string
}

export interface ReviewSetStudioUrlInput {
  url: string
}

export interface ReviewSetStudioUrlResponse {
  ok: boolean
  url: string
  persistedIn?: 'settings' | 'storage'
  error?: string
}

export interface ReviewLoadAllOnline {
  online: true
  url: string
  items: ReviewItem[]
  decisions: Record<string, DecisionRecord>
  defectCatalog: DefectCatalogItem[]
  memory: MemoryAnalysis | null
  dedupStats?: DedupStats | null
  negativeMemoryMd: string
  skillProposalsMd: string
  paths: ArtifactPaths
  batchIntel: Record<string, BatchIntel>
}

export interface ReviewLoadAllOffline {
  online: false
  url: string
  error: string
}

export type ReviewLoadAllResponse = ReviewLoadAllOnline | ReviewLoadAllOffline

export interface ReviewDecisionInput {
  relPath: string
  verdict: Verdict
  tags: string[]
  timestampSec?: string
  note: string
  batch: string
  sku?: string
  reviewer?: string
  updatedAt?: string
}

export interface ReviewDecisionResponse {
  ok: boolean
  relPath?: string
  migratedFrom?: string
  record?: DecisionRecord
  memory?: MemoryAnalysis | null
  paths?: ArtifactPaths
  error?: string
}

export interface ReviewProposalStatusInput {
  id: string
  status: 'pending' | 'adopted' | 'dismissed'
}

export interface ReviewProposalStatusResponse {
  ok: boolean
  memory?: MemoryAnalysis | null
  negativeMemoryMd?: string
  skillProposalsMd?: string
  paths?: ArtifactPaths
  error?: string
}

export interface ReviewExportResponse {
  ok: boolean
  path?: string
  paths?: ArtifactPaths
  error?: string
}

export interface ReviewMediaChunkInput {
  absPath: string
  offset: number
  length?: number
  quality?: MediaQuality
  requestId?: string
}

export interface ReviewMediaAbortInput {
  requestId: string
}

export interface ReviewMediaAbortResponse {
  ok: boolean
  aborted: number
}

export interface ReviewMediaChunkResponse {
  ok: boolean
  base64?: string
  start?: number
  end?: number
  bytesRead?: number
  totalSize?: number
  contentType?: string
  done?: boolean
  statusCode?: number
  previewActive?: boolean
  error?: string
}

export interface MediaCacheEntry<T> {
  key: string
  value: T
  byteSize: number
  previewActive: boolean
  contentType: string
}

export const MEDIA_LRU_MAX_ITEMS = 12
export const MEDIA_LRU_MAX_BYTES = 40 * 1024 * 1024 // 40 MiB

export function mediaCacheKey(absPath: string, quality: MediaQuality): string {
  return `${absPath}::${quality}`
}

export class MediaLruCache<T> {
  private readonly map = new Map<string, MediaCacheEntry<T>>()
  private totalBytes = 0
  private readonly maxItems: number
  private readonly maxBytes: number
  private readonly onEvict?: (entry: MediaCacheEntry<T>) => void

  constructor(options?: {
    maxItems?: number
    maxBytes?: number
    onEvict?: (entry: MediaCacheEntry<T>) => void
  }) {
    this.maxItems = Math.max(1, options?.maxItems ?? MEDIA_LRU_MAX_ITEMS)
    this.maxBytes = Math.max(1, options?.maxBytes ?? MEDIA_LRU_MAX_BYTES)
    this.onEvict = options?.onEvict
  }

  get size(): number {
    return this.map.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  has(key: string): boolean {
    return this.map.has(key)
  }

  hasValue(value: T): boolean {
    for (const entry of this.map.values()) {
      if (entry.value === value) return true
    }
    return false
  }

  peek(key: string): MediaCacheEntry<T> | undefined {
    return this.map.get(key)
  }

  get(key: string): MediaCacheEntry<T> | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    // Refresh MRU position
    this.map.delete(key)
    this.map.set(key, entry)
    return entry
  }

  set(
    key: string,
    value: T,
    byteSize: number,
    meta: { previewActive: boolean; contentType: string },
    protectedKeys?: ReadonlySet<string>
  ): boolean {
    const safeBytes = Math.max(0, Math.floor(byteSize) || 0)
    const existing = this.map.get(key)
    if (existing) {
      this.map.delete(key)
      this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize)
      if (existing.value !== value) {
        this.onEvict?.(existing)
      }
    }

    // Never exceed maxBytes cap (e.g. 40 MiB): skip caching oversized items cleanly.
    if (safeBytes > this.maxBytes) {
      return false
    }

    // Evict LRU unprotected entries until both maxItems and maxBytes caps can be satisfied.
    while (this.map.size >= this.maxItems || this.totalBytes + safeBytes > this.maxBytes) {
      let victim: MediaCacheEntry<T> | undefined
      for (const candidate of this.map.values()) {
        if (protectedKeys?.has(candidate.key)) continue
        victim = candidate
        break
      }
      if (!victim) {
        // Remaining entries are protected and cannot fit new item within strict cap -> skip caching.
        return false
      }
      this.map.delete(victim.key)
      this.totalBytes = Math.max(0, this.totalBytes - victim.byteSize)
      this.onEvict?.(victim)
    }

    const nextEntry: MediaCacheEntry<T> = {
      key,
      value,
      byteSize: safeBytes,
      previewActive: meta.previewActive,
      contentType: meta.contentType
    }
    this.map.set(key, nextEntry)
    this.totalBytes += safeBytes
    return true
  }

  delete(key: string): boolean {
    const existing = this.map.get(key)
    if (!existing) return false
    this.map.delete(key)
    this.totalBytes = Math.max(0, this.totalBytes - existing.byteSize)
    this.onEvict?.(existing)
    return true
  }

  clear(): void {
    for (const entry of this.map.values()) {
      this.onEvict?.(entry)
    }
    this.map.clear()
    this.totalBytes = 0
  }

  keys(): string[] {
    return Array.from(this.map.keys())
  }
}

export class BlobUrlSlotTracker<Slot extends string = string> {
  private readonly slots = new Map<Slot, { key: string; url: string }>()
  private readonly leases = new Map<string, number>()
  private readonly onRevoke: (url: string) => void
  private readonly isCached: (url: string) => boolean

  constructor(options: { onRevoke: (url: string) => void; isCached: (url: string) => boolean }) {
    this.onRevoke = options.onRevoke
    this.isCached = options.isCached
  }

  retain(url: string, count = 1): void {
    if (!url || count <= 0) return
    this.leases.set(url, (this.leases.get(url) ?? 0) + count)
  }

  release(url: string): boolean {
    if (!url) return false
    const cur = this.leases.get(url) ?? 0
    if (cur <= 1) {
      this.leases.delete(url)
    } else {
      this.leases.set(url, cur - 1)
    }
    return this.releaseIfUnused(url)
  }

  createLease(url: string): () => void {
    this.retain(url, 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(url)
    }
  }

  makeOneShotRelease(url: string): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.release(url)
    }
  }

  refCount(url: string): number {
    if (!url) return 0
    let count = this.leases.get(url) ?? 0
    for (const entry of this.slots.values()) {
      if (entry.url === url) count += 1
    }
    return count
  }

  isUrlBound(url: string): boolean {
    return this.refCount(url) > 0
  }

  getProtectedKeys(): Set<string> {
    const out = new Set<string>()
    for (const entry of this.slots.values()) {
      if (entry.key) out.add(entry.key)
    }
    return out
  }

  bindSlot(slot: Slot, key: string, url: string): void {
    const prev = this.slots.get(slot)
    if (prev && prev.key === key && prev.url === url) return
    this.slots.set(slot, { key, url })
    if (prev && prev.url && prev.url !== url) {
      this.releaseIfUnused(prev.url)
    }
  }

  unbindSlot(slot: Slot): void {
    const prev = this.slots.get(slot)
    if (!prev) return
    this.slots.delete(slot)
    if (prev.url) {
      this.releaseIfUnused(prev.url)
    }
  }

  releaseIfUnused(url: string): boolean {
    if (!url) return false
    if (this.isUrlBound(url) || this.isCached(url)) {
      return false
    }
    this.onRevoke(url)
    return true
  }

  clearAll(): void {
    const urls = new Set<string>()
    for (const entry of this.slots.values()) {
      if (entry.url) urls.add(entry.url)
    }
    this.slots.clear()
    for (const url of urls) {
      this.releaseIfUnused(url)
    }
  }
}

export interface LeasedMediaEntry {
  entry: MediaCacheEntry<string>
  releaseLease: () => void
}

export interface SharedInflightRecord {
  promise: Promise<MediaCacheEntry<string>>
  controller: AbortController
  requestId: string
  waiters: number
}

/**
 * Coordinates deduplicated concurrent loads for the same cacheKey so that when an uncached
 * Blob URL finishes loading, synchronous ref-counted leases are acquired for EVERY waiter
 * BEFORE the shared promise resolves — guaranteeing a stale consumer cannot revoke the URL
 * before a concurrent active consumer binds it.
 */
export async function runSharedLeasedBlobLoad(
  inflight: Map<string, SharedInflightRecord>,
  tracker: BlobUrlSlotTracker<string>,
  cacheKey: string,
  createRecord: (
    onEntryReady: (entry: MediaCacheEntry<string>) => void
  ) => SharedInflightRecord
): Promise<LeasedMediaEntry> {
  const existing = inflight.get(cacheKey)
  if (existing && !existing.controller.signal.aborted) {
    existing.waiters += 1
    const entry = await existing.promise
    return {
      entry,
      releaseLease: tracker.makeOneShotRelease(entry.value)
    }
  }

  let record!: SharedInflightRecord
  const onEntryReady = (entry: MediaCacheEntry<string>) => {
    // Lock waiter count & remove from inflight synchronously BEFORE resolving the promise,
    // then retain one lease per waiter so zero race window exists across microtask handoffs.
    if (inflight.get(cacheKey) === record) {
      inflight.delete(cacheKey)
    }
    tracker.retain(entry.value, Math.max(1, record.waiters))
  }

  record = createRecord(onEntryReady)
  inflight.set(cacheKey, record)
  try {
    const entry = await record.promise
    return {
      entry,
      releaseLease: tracker.makeOneShotRelease(entry.value)
    }
  } finally {
    if (inflight.get(cacheKey) === record) {
      inflight.delete(cacheKey)
    }
  }
}

export class MediaLoadAbortedError extends Error {
  constructor(message = '已取消过期加载') {
    super(message)
    this.name = 'MediaLoadAbortedError'
  }
}

export interface ParallelChunkFetchOptions {
  absPath: string
  quality: MediaQuality
  chunkBytes: number
  concurrency?: number
  defaultContentType?: string
  requestId?: string
  fetchChunk: (input: ReviewMediaChunkInput) => Promise<ReviewMediaChunkResponse>
  decodeBase64: (b64: string) => Uint8Array
  abortSignal?: AbortSignal
  shouldAbort?: () => boolean
  onAbortRequest?: (requestId: string) => void
  onProgress?: (loadedBytes: number, totalBytes: number, previewActive: boolean) => void
}

export interface ParallelChunkFetchResult {
  chunks: Uint8Array[]
  totalBytes: number
  contentType: string
  previewActive: boolean
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signals: Array<AbortSignal | undefined>,
  shouldAbort?: () => boolean
): Promise<T> {
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s))
  if (shouldAbort?.() || activeSignals.some((s) => s.aborted)) {
    promise.catch(() => {})
    return Promise.reject(new MediaLoadAbortedError())
  }
  if (activeSignals.length === 0) {
    return promise
  }
  return new Promise<T>((resolve, reject) => {
    let done = false
    const cleanup = () => {
      for (const s of activeSignals) {
        s.removeEventListener('abort', onAbort)
      }
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      promise.catch(() => {})
      reject(new MediaLoadAbortedError())
    }
    for (const s of activeSignals) {
      s.addEventListener('abort', onAbort, { once: true })
    }
    promise.then(
      (val) => {
        if (done) return
        done = true
        cleanup()
        if (shouldAbort?.() || activeSignals.some((s) => s.aborted)) {
          reject(new MediaLoadAbortedError())
        } else {
          resolve(val)
        }
      },
      (err) => {
        if (done) return
        done = true
        cleanup()
        reject(err)
      }
    )
  })
}

export async function fetchMediaChunksParallel(
  options: ParallelChunkFetchOptions
): Promise<ParallelChunkFetchResult> {
  const {
    absPath,
    quality,
    chunkBytes,
    requestId,
    fetchChunk,
    decodeBase64,
    abortSignal,
    shouldAbort,
    onAbortRequest,
    onProgress
  } = options
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4))
  let contentType = options.defaultContentType ?? 'video/mp4'
  const internalAbort = typeof AbortController !== 'undefined' ? new AbortController() : null
  let abortNotified = false
  const notifyWorkerAbort = () => {
    if (abortNotified || !requestId) return
    abortNotified = true
    onAbortRequest?.(requestId)
  }
  const onExternalSignalAbort = () => {
    notifyWorkerAbort()
  }
  if (abortSignal) {
    if (abortSignal.aborted) {
      notifyWorkerAbort()
      throw new MediaLoadAbortedError()
    }
    abortSignal.addEventListener('abort', onExternalSignalAbort, { once: true })
  }
  const isAborted = (): boolean =>
    Boolean(abortSignal?.aborted || internalAbort?.signal.aborted || shouldAbort?.())

  try {
    if (isAborted()) {
      notifyWorkerAbort()
      throw new MediaLoadAbortedError()
    }

    // Chunk 0 first to discover exact totalSize, contentType, and previewActive
    const first = await raceWithAbort(
      fetchChunk({
        absPath,
        offset: 0,
        length: chunkBytes,
        quality,
        ...(requestId ? { requestId } : {})
      }),
      [abortSignal, internalAbort?.signal],
      shouldAbort
    )
    if (isAborted()) {
      notifyWorkerAbort()
      throw new MediaLoadAbortedError()
    }
    if (!first.ok) {
      throw new Error(first.error || `HTTP ${first.statusCode ?? 'error'}`)
    }
    if (typeof first.start === 'number' && first.start !== 0) {
      throw new Error(`Unexpected chunk 0 start offset: ${first.start}`)
    }
    if (first.contentType) contentType = first.contentType
    const previewActive = Boolean(first.previewActive)
    const firstB64 = first.base64 ?? ''
    const firstBytes = firstB64.length > 0 ? decodeBase64(firstB64) : new Uint8Array(0)
    const declaredTotal =
      typeof first.totalSize === 'number' && first.totalSize >= 0 ? first.totalSize : firstBytes.length
    const totalSize = declaredTotal > 0 ? declaredTotal : firstBytes.length

    if (declaredTotal > 0 && firstBytes.length === 0) {
      throw new Error(`Truncated chunk 0: expected up to ${declaredTotal} bytes, got 0`)
    }
    if (first.done && declaredTotal > 0 && firstBytes.length !== declaredTotal) {
      throw new Error(
        `Truncated media chunk 0: expected ${declaredTotal} bytes, got ${firstBytes.length}`
      )
    }

    let loadedBytes = firstBytes.length
    onProgress?.(loadedBytes, totalSize || loadedBytes, previewActive)

    if (first.done || totalSize === 0 || firstBytes.length >= totalSize) {
      if (totalSize > 0 && firstBytes.length !== totalSize) {
        throw new Error(
          `Assembled media size mismatch: expected ${totalSize} bytes, got ${firstBytes.length}`
        )
      }
      return {
        chunks: firstBytes.length > 0 ? [firstBytes] : [],
        totalBytes: firstBytes.length,
        contentType,
        previewActive
      }
    }

    const step = Math.max(1024, Math.min(chunkBytes, firstBytes.length))
    const remainingOffsets: number[] = []
    for (let off = firstBytes.length; off < totalSize; off += step) {
      remainingOffsets.push(off)
    }

    const orderedChunks: Uint8Array[] = new Array(1 + remainingOffsets.length)
    orderedChunks[0] = firstBytes

    let cursor = 0
    let firstError: unknown = null
    const workerCount = Math.min(concurrency, remainingOffsets.length)

    const failAll = (err: unknown) => {
      if (firstError === null) firstError = err
      notifyWorkerAbort()
      internalAbort?.abort()
    }

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (firstError !== null) return
        if (isAborted()) {
          failAll(new MediaLoadAbortedError())
          return
        }
        const taskIdx = cursor
        if (taskIdx >= remainingOffsets.length) return
        cursor += 1
        const offset = remainingOffsets[taskIdx]
        const reqLen = Math.min(step, totalSize - offset)

        try {
          const res = await raceWithAbort(
            fetchChunk({
              absPath,
              offset,
              length: reqLen,
              quality,
              ...(requestId ? { requestId } : {})
            }),
            [abortSignal, internalAbort?.signal],
            shouldAbort
          )
          if (isAborted()) {
            failAll(new MediaLoadAbortedError())
            return
          }
          if (!res.ok) {
            throw new Error(res.error || `HTTP ${res.statusCode ?? 'error'}`)
          }
          if (typeof res.start === 'number' && res.start !== offset) {
            throw new Error(`Chunk offset mismatch: expected ${offset}, got ${res.start}`)
          }
          if (typeof res.totalSize === 'number' && res.totalSize > 0 && res.totalSize !== totalSize) {
            throw new Error(
              `Media size changed mid-transfer: expected ${totalSize}, got ${res.totalSize}`
            )
          }
          const b64 = res.base64 ?? ''
          const bytes = b64.length > 0 ? decodeBase64(b64) : new Uint8Array(0)
          if (bytes.length !== reqLen) {
            throw new Error(
              `Truncated media chunk at offset ${offset}: expected ${reqLen} bytes, got ${bytes.length}`
            )
          }
          orderedChunks[1 + taskIdx] = bytes
          loadedBytes += bytes.length
          onProgress?.(Math.min(loadedBytes, totalSize), totalSize, previewActive)
        } catch (err) {
          failAll(err)
          return
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()))

    if (firstError !== null) {
      throw firstError
    }
    if (isAborted()) {
      notifyWorkerAbort()
      throw new MediaLoadAbortedError()
    }

    const nonEmpty = orderedChunks.filter((c): c is Uint8Array => Boolean(c && c.length > 0))
    const assembledBytes = nonEmpty.reduce((acc, c) => acc + c.length, 0)
    if (totalSize > 0 && assembledBytes !== totalSize) {
      throw new Error(
        `Assembled media truncated: expected ${totalSize} bytes, got ${assembledBytes}`
      )
    }
    return {
      chunks: nonEmpty,
      totalBytes: assembledBytes,
      contentType,
      previewActive
    }
  } finally {
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onExternalSignalAbort)
    }
  }
}

const PREFETCH_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

export function pickNextPrefetchVideos(
  flatItems: readonly ReviewItem[],
  activeRelPath: string | null,
  count = 3
): ReviewItem[] {
  if (flatItems.length === 0 || count <= 0) return []
  const activeIdx = activeRelPath
    ? flatItems.findIndex((it) => it.relPath === activeRelPath)
    : -1
  const startIdx = activeIdx >= 0 ? activeIdx + 1 : 0
  const activeAbsPath = activeIdx >= 0 ? flatItems[activeIdx]?.absPath : null
  const seenAbs = new Set<string>()
  if (activeAbsPath) seenAbs.add(activeAbsPath)

  const targets: ReviewItem[] = []
  for (let i = startIdx; i < flatItems.length && targets.length < count; i += 1) {
    const it = flatItems[i]
    if (!it || !it.absPath) continue
    if (it.mediaType === 'image' || PREFETCH_IMAGE_EXT_RE.test(it.name || it.absPath)) continue
    if (seenAbs.has(it.absPath)) continue
    seenAbs.add(it.absPath)
    targets.push(it)
  }
  return targets
}

export interface ReviewBatchIntelInput {
  absPath: string
}

export interface ReviewBatchIntelResponse {
  ok: boolean
  intel?: BatchIntel | null
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'review.health': {
      input: undefined
      output: ReviewHealthResponse
    }
    'review.loadAll': {
      input: undefined
      output: ReviewLoadAllResponse
    }
    'review.decision': {
      input: ReviewDecisionInput
      output: ReviewDecisionResponse
    }
    'review.proposalStatus': {
      input: ReviewProposalStatusInput
      output: ReviewProposalStatusResponse
    }
    'review.exportMd': {
      input: undefined
      output: ReviewExportResponse
    }
    'review.mediaChunk': {
      input: ReviewMediaChunkInput
      output: ReviewMediaChunkResponse
    }
    'review.mediaAbort': {
      input: ReviewMediaAbortInput
      output: ReviewMediaAbortResponse
    }
    'review.batchIntel': {
      input: ReviewBatchIntelInput
      output: ReviewBatchIntelResponse
    }
    'review.testConnection': {
      input: ReviewTestConnectionInput
      output: ReviewHealthResponse
    }
    'review.setStudioUrl': {
      input: ReviewSetStudioUrlInput
      output: ReviewSetStudioUrlResponse
    }
  }
}
