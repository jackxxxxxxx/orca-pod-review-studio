import { iconSvg } from './icons'
import {
  BlobUrlSlotTracker,
  MEDIA_LRU_MAX_BYTES,
  MEDIA_LRU_MAX_ITEMS,
  MediaLoadAbortedError,
  MediaLruCache,
  fetchMediaChunksParallel,
  mediaCacheKey,
  pickNextPrefetchVideos,
  runSharedLeasedBlobLoad,
  type ArtifactPaths,
  type BatchIntel,
  type DecisionRecord,
  type DedupStats,
  type DefectCatalogItem,
  type LeasedMediaEntry,
  type MediaCacheEntry,
  type MediaQuality,
  type MemoryAnalysis,
  type ReviewItem,
  type SafeZonePreset,
  type SharedInflightRecord,
  type SkillProposal,
  type Verdict
} from './protocol'
import {
  QUICK_ISSUE_PRESETS,
  buildCompareTreeGroups,
  canSelectCompareLeft,
  clampPanOffset,
  clampZoom,
  computeContainedRect,
  computeSafeZoneRects,
  computeSyncedTime,
  filterAndGroupAssets,
  formatCompareTriggerLabel,
  formatTimecode,
  getDecisionWriteKey,
  groupDefectCatalog,
  inferPlatform,
  inferSku,
  isImageMedia,
  parseMarkersFromDecision,
  parseTimecodeSec,
  pickDefaultCompareLeft,
  removeMarkerFromNote,
  resolveItemDecision,
  resolveQuickPreset,
  upsertMarkerInNote,
  type FilterPill,
  type TimelineMarker
} from './studio-logic'

const CHUNK_BYTES = 512 * 1024
const ACTIVE_CHUNK_CONCURRENCY = 4
const PREFETCH_NEXT_COUNT = 3
const SPEEDS = [0.5, 1.0, 1.5, 2.0] as const
const SAFE_ZONE_ORDER: SafeZonePreset[] = ['off', 'tiktok', 'meta']
const REVIEWER_STORAGE_KEY = 'reviewerName'
const STUDIO_URL_STORAGE_OVERRIDE_KEY = 'studioUrlOverride'
const NOTE_DEBOUNCE_MS = 450
const FPS_STEP = 1 / 30

interface StudioState {
  url: string
  online: boolean
  loading: boolean
  items: ReviewItem[]
  decisions: Record<string, DecisionRecord>
  defectCatalog: DefectCatalogItem[]
  memory: MemoryAnalysis | null
  dedupStats: DedupStats | null
  negativeMemoryMd: string
  skillProposalsMd: string
  paths: ArtifactPaths
  batchIntel: Record<string, BatchIntel>

  reviewer: string
  filter: FilterPill
  searchQuery: string
  collapsedGroups: Set<string>

  selectedRelPath: string | null
  mode: 'single' | 'compare'
  compareLeftRelPath: string | null
  compareRightRelPath: string | null
  compareLeftUserPinned: boolean
  compareTreeOpen: boolean
  compareTreeQuery: string
  compareExpandedSkus: Set<string>
  compareLastPinnedSku: string

  rightTab: 'review' | 'qc' | 'memory'
  safeZone: SafeZonePreset
  zoom: 1 | 2 | 4
  panX: number
  panY: number
  speedIdx: number
  hookLoop: boolean
  muted: boolean
  compareMutedA: boolean
  compareMutedB: boolean

  loadEpoch: number
  urlPopoverOpen: boolean
  mediaQuality: MediaQuality
  mediaQualityUserOverridden: boolean
  lastUrlWasLocal: boolean | null
}

const state: StudioState = {
  url: 'http://127.0.0.1:8765',
  online: false,
  loading: true,
  items: [],
  decisions: {},
  defectCatalog: [],
  memory: null,
  dedupStats: null,
  negativeMemoryMd: '',
  skillProposalsMd: '',
  paths: {},
  batchIntel: {},

  reviewer: '',
  filter: 'ALL',
  searchQuery: '',
  collapsedGroups: new Set<string>(),

  selectedRelPath: null,
  mode: 'single',
  compareLeftRelPath: null,
  compareRightRelPath: null,
  compareLeftUserPinned: false,
  compareTreeOpen: false,
  compareTreeQuery: '',
  compareExpandedSkus: new Set<string>(),
  compareLastPinnedSku: '',

  rightTab: 'review',
  safeZone: 'off',
  zoom: 1,
  panX: 0,
  panY: 0,
  speedIdx: 1,
  hookLoop: false,
  muted: false,
  compareMutedA: true,
  compareMutedB: false,

  loadEpoch: 0,
  urlPopoverOpen: false,
  mediaQuality: 'original',
  mediaQualityUserOverridden: false,
  lastUrlWasLocal: null
}

// LRU Media blob cache (<= 12 items, <= 40 MiB, keyed by absPath::quality) & refcounted slot tracker
type MediaDeckSlot = 'single' | 'compareA' | 'compareB'

const blobSlotTracker = new BlobUrlSlotTracker<MediaDeckSlot>({
  onRevoke: (url) => {
    URL.revokeObjectURL(url)
  },
  isCached: (url) => mediaLruCache.hasValue(url)
})

const mediaLruCache = new MediaLruCache<string>({
  maxItems: MEDIA_LRU_MAX_ITEMS,
  maxBytes: MEDIA_LRU_MAX_BYTES,
  onEvict: (entry) => {
    blobSlotTracker.releaseIfUnused(entry.value)
  }
})
const inflightActiveMedia = new Map<string, SharedInflightRecord>()
const desiredActiveCacheKeys: { single: string; compareA: string; compareB: string } = {
  single: '',
  compareA: '',
  compareB: ''
}
let mediaRequestSeq = 0
function nextMediaRequestId(prefix: 'active' | 'prefetch'): string {
  mediaRequestSeq += 1
  return `${prefix}_${mediaRequestSeq}_${Date.now()}`
}
function notifyWorkerAbort(requestId: string): void {
  if (!requestId) return
  void orca.plugin.request('review.mediaAbort', { requestId }, { timeoutMs: 2000 }).catch(() => {})
}
function isCacheKeyStillDesired(key: string): boolean {
  return (
    desiredActiveCacheKeys.single === key ||
    desiredActiveCacheKeys.compareA === key ||
    desiredActiveCacheKeys.compareB === key
  )
}
function abortUndesiredInflightActive(): void {
  for (const [k, entry] of inflightActiveMedia.entries()) {
    if (!isCacheKeyStillDesired(k)) {
      entry.controller.abort()
      notifyWorkerAbort(entry.requestId)
      inflightActiveMedia.delete(k)
    }
  }
}
function abortAllInflightActive(): void {
  for (const entry of inflightActiveMedia.values()) {
    entry.controller.abort()
    notifyWorkerAbort(entry.requestId)
  }
  inflightActiveMedia.clear()
}
const measuredMediaDims = new Map<string, { width: number; height: number; duration?: number }>()
const decisionQueues = new Map<string, Promise<void>>()

let noteDebounceTimer: number | undefined
let toastTimer: number | undefined
let suppressUrlReloadUntil = 0
let isScrubbing = false
let isPanning = false
let panStartX = 0
let panStartY = 0
let panOriginX = 0
let panOriginY = 0
let activeMediaLoadToken = 0
let compareLoadTokenA = 0
let compareLoadTokenB = 0
let activeMediaLoadCount = 0
let prefetchGeneration = 0
let prefetchAbortController: AbortController | null = null
let activePrefetchRequestId = ''

function cancelBackgroundPrefetch(): void {
  prefetchGeneration += 1
  if (prefetchAbortController) {
    prefetchAbortController.abort()
    prefetchAbortController = null
  }
  if (activePrefetchRequestId) {
    notifyWorkerAbort(activePrefetchRequestId)
    activePrefetchRequestId = ''
  }
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) throw new Error(`Missing element #${id}`)
  return el as T
}

// DOM refs
const btnToggleBin = byId<HTMLButtonElement>('btnToggleBin')
const brandIcon = byId<HTMLElement>('brandIcon')
const statusPill = byId<HTMLButtonElement>('statusPill')
const statusDot = byId<HTMLElement>('statusDot')
const statusText = byId<HTMLElement>('statusText')
const statusPillCaret = byId<HTMLElement>('statusPillCaret')
const reviewerInput = byId<HTMLInputElement>('reviewerInput')
const btnSyncMemory = byId<HTMLButtonElement>('btnSyncMemory')
const btnRefresh = byId<HTMLButtonElement>('btnRefresh')
const btnOpenExternal = byId<HTMLButtonElement>('btnOpenExternal')

const studioUrlPopover = byId<HTMLElement>('studioUrlPopover')
const studioUrlPopTitle = byId<HTMLElement>('studioUrlPopTitle')
const studioUrlModeBadge = byId<HTMLElement>('studioUrlModeBadge')
const studioUrlPresets = byId<HTMLElement>('studioUrlPresets')
const studioUrlInput = byId<HTMLInputElement>('studioUrlInput')
const studioUrlFeedback = byId<HTMLElement>('studioUrlFeedback')
const btnTestStudioUrl = byId<HTMLButtonElement>('btnTestStudioUrl')
const btnCloseStudioUrl = byId<HTMLButtonElement>('btnCloseStudioUrl')
const btnSaveStudioUrl = byId<HTMLButtonElement>('btnSaveStudioUrl')

const viewLoading = byId<HTMLElement>('viewLoading')
const loadingUrlText = byId<HTMLElement>('loadingUrlText')
const viewOffline = byId<HTMLElement>('viewOffline')
const offlineIcon = byId<HTMLElement>('offlineIcon')
const offlineHostText = byId<HTMLElement>('offlineHostText')
const offlineErrorText = byId<HTMLElement>('offlineErrorText')
const offlineUrlPresets = byId<HTMLElement>('offlineUrlPresets')
const offlineStudioUrlInput = byId<HTMLInputElement>('offlineStudioUrlInput')
const offlineUrlFeedback = byId<HTMLElement>('offlineUrlFeedback')
const btnOfflineTestUrl = byId<HTMLButtonElement>('btnOfflineTestUrl')
const btnOfflineSaveUrl = byId<HTMLButtonElement>('btnOfflineSaveUrl')
const btnRetry = byId<HTMLButtonElement>('btnRetry')
const btnOfflineExternal = byId<HTMLButtonElement>('btnOfflineExternal')
const viewStudio = byId<HTMLElement>('viewStudio')
const drawerBackdrop = byId<HTMLElement>('drawerBackdrop')
const binRail = byId<HTMLElement>('binRail')

const searchIconSlot = byId<HTMLElement>('searchIconSlot')
const searchInput = byId<HTMLInputElement>('searchInput')
const btnClearSearch = byId<HTMLButtonElement>('btnClearSearch')
const filterPills = byId<HTMLElement>('filterPills')
const assetTree = byId<HTMLElement>('assetTree')
const progressSummary = byId<HTMLElement>('progressSummary')
const progSegGo = byId<HTMLElement>('progSegGo')
const progSegFix = byId<HTMLElement>('progSegFix')
const progSegRej = byId<HTMLElement>('progSegRej')
const binTallyRow = byId<HTMLElement>('binTallyRow')

const stageFilename = byId<HTMLElement>('stageFilename')
const stageGroupBadge = byId<HTMLElement>('stageGroupBadge')
const stageSkuBadge = byId<HTMLElement>('stageSkuBadge')
const stagePlatBadge = byId<HTMLElement>('stagePlatBadge')
const stageSpecs = byId<HTMLElement>('stageSpecs')
const btnQualityToggle = byId<HTMLButtonElement>('btnQualityToggle')
const btnModeSingle = byId<HTMLButtonElement>('btnModeSingle')
const btnModeCompare = byId<HTMLButtonElement>('btnModeCompare')

const stageViewport = byId<HTMLElement>('stageViewport')
const singleStage = byId<HTMLElement>('singleStage')
const singleTransformLayer = byId<HTMLElement>('singleTransformLayer')
const mainVideo = byId<HTMLVideoElement>('mainVideo')
const mainImage = byId<HTMLImageElement>('mainImage')
const singleSafeZone = byId<HTMLElement>('singleSafeZone')
const singleLoading = byId<HTMLElement>('singleLoading')
const singleLoadingText = byId<HTMLElement>('singleLoadingText')
const singleLoadTrack = byId<HTMLElement>('singleLoadTrack')
const singleLoadFill = byId<HTMLElement>('singleLoadFill')
const btnSingleRetry = byId<HTMLButtonElement>('btnSingleRetry')
const hudHookPill = byId<HTMLElement>('hudHookPill')
const hudSafePill = byId<HTMLElement>('hudSafePill')
const hudZoomPill = byId<HTMLElement>('hudZoomPill')

const compareStage = byId<HTMLElement>('compareStage')
const compareLeftTreeTrigger = byId<HTMLButtonElement>('compareLeftTreeTrigger')
const compareLeftTreeLabel = byId<HTMLElement>('compareLeftTreeLabel')
const compareLeftTreeDedup = byId<HTMLElement>('compareLeftTreeDedup')
const compareLeftTreeChevron = byId<HTMLElement>('compareLeftTreeChevron')
const compareTreePopover = byId<HTMLElement>('compareTreePopover')
const compareTreeSearchIcon = byId<HTMLElement>('compareTreeSearchIcon')
const compareTreeSearchInput = byId<HTMLInputElement>('compareTreeSearchInput')
const btnCompareTreeClearSearch = byId<HTMLButtonElement>('btnCompareTreeClearSearch')
const compareTreeBody = byId<HTMLElement>('compareTreeBody')
const compareRightSelect = byId<HTMLSelectElement>('compareRightSelect')
const btnCompareMuteA = byId<HTMLButtonElement>('btnCompareMuteA')
const btnCompareMuteB = byId<HTMLButtonElement>('btnCompareMuteB')
const compareScreenA = byId<HTMLElement>('compareScreenA')
const compareScreenB = byId<HTMLElement>('compareScreenB')
const compareVideoA = byId<HTMLVideoElement>('compareVideoA')
const compareVideoB = byId<HTMLVideoElement>('compareVideoB')
const compareSafeZoneA = byId<HTMLElement>('compareSafeZoneA')
const compareSafeZoneB = byId<HTMLElement>('compareSafeZoneB')
const compareTcA = byId<HTMLElement>('compareTcA')
const compareTcB = byId<HTMLElement>('compareTcB')
const compareLoadA = byId<HTMLElement>('compareLoadA')
const compareLoadTextA = byId<HTMLElement>('compareLoadTextA')
const compareLoadFillA = byId<HTMLElement>('compareLoadFillA')
const compareLoadB = byId<HTMLElement>('compareLoadB')
const compareLoadTextB = byId<HTMLElement>('compareLoadTextB')
const compareLoadFillB = byId<HTMLElement>('compareLoadFillB')

const timelineWrap = byId<HTMLElement>('timelineWrap')
const markerRail = byId<HTMLElement>('markerRail')
const markerTooltip = byId<HTMLElement>('markerTooltip')
const scrubberTrack = byId<HTMLElement>('scrubberTrack')
const scrubberHookBand = byId<HTMLElement>('scrubberHookBand')
const scrubberFill = byId<HTMLElement>('scrubberFill')
const scrubberThumb = byId<HTMLElement>('scrubberThumb')
const btnPlayPause = byId<HTMLButtonElement>('btnPlayPause')
const btnSyncReset = byId<HTMLButtonElement>('btnSyncReset')
const btnStepBack = byId<HTMLButtonElement>('btnStepBack')
const btnStepForward = byId<HTMLButtonElement>('btnStepForward')
const tcCurrent = byId<HTMLElement>('tcCurrent')
const tcDuration = byId<HTMLElement>('tcDuration')
const tcFrame = byId<HTMLElement>('tcFrame')
const btnSpeed = byId<HTMLButtonElement>('btnSpeed')
const btnHookLoop = byId<HTMLButtonElement>('btnHookLoop')
const btnMute = byId<HTMLButtonElement>('btnMute')
const btnPinCurrent = byId<HTMLButtonElement>('btnPinCurrent')
const btnSafeZone = byId<HTMLButtonElement>('btnSafeZone')

const itabReview = byId<HTMLButtonElement>('itabReview')
const itabQc = byId<HTMLButtonElement>('itabQc')
const itabMemory = byId<HTMLButtonElement>('itabMemory')
const panelTabReview = byId<HTMLElement>('panelTabReview')
const panelTabQc = byId<HTMLElement>('panelTabQc')
const panelTabMemory = byId<HTMLElement>('panelTabMemory')

const saveStateLabel = byId<HTMLElement>('saveStateLabel')
const btnCaptureSecond = byId<HTMLButtonElement>('btnCaptureSecond')
const markerTcInput = byId<HTMLInputElement>('markerTcInput')
const markerTextInput = byId<HTMLInputElement>('markerTextInput')
const btnAddMarker = byId<HTMLButtonElement>('btnAddMarker')
const markerList = byId<HTMLElement>('markerList')
const selectedTagsCount = byId<HTMLElement>('selectedTagsCount')
const quickPresetsWrap = byId<HTMLElement>('quickPresetsWrap')
const defectGroupsWrap = byId<HTMLElement>('defectGroupsWrap')
const noteTextarea = byId<HTMLTextAreaElement>('noteTextarea')

const qcServerBadge = byId<HTMLElement>('qcServerBadge')
const techSpecGrid = byId<HTMLElement>('techSpecGrid')
const shaBox = byId<HTMLElement>('shaBox')
const shaText = byId<HTMLElement>('shaText')
const btnCopySha = byId<HTMLButtonElement>('btnCopySha')
const qcSourceBadge = byId<HTMLElement>('qcSourceBadge')
const qcSummaryWrap = byId<HTMLElement>('qcSummaryWrap')
const historyCountBadge = byId<HTMLElement>('historyCountBadge')
const reviewHistoryWrap = byId<HTMLElement>('reviewHistoryWrap')

const memoryKpiStrip = byId<HTMLElement>('memoryKpiStrip')
const btnToggleRawMem = byId<HTMLButtonElement>('btnToggleRawMem')
const btnCopyMem = byId<HTMLButtonElement>('btnCopyMem')
const rawMemoryPre = byId<HTMLPreElement>('rawMemoryPre')
const avoidRulesWrap = byId<HTMLElement>('avoidRulesWrap')
const btnToggleRawProp = byId<HTMLButtonElement>('btnToggleRawProp')
const btnCopyAllProps = byId<HTMLButtonElement>('btnCopyAllProps')
const rawProposalsPre = byId<HTMLPreElement>('rawProposalsPre')
const proposalsWrap = byId<HTMLElement>('proposalsWrap')

const toastBar = byId<HTMLElement>('toastBar')

function escapeHtml(str: unknown): string {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function showToast(msg: string): void {
  toastBar.textContent = msg
  toastBar.hidden = false
  if (toastTimer !== undefined) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastBar.hidden = true
  }, 2400)
}

function hostLabel(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url.replace(/^https?:\/\//, '')
  }
}

function formatMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1)
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = window.atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i)
  }
  return out
}

function clearMediaCache(): void {
  cancelBackgroundPrefetch()
  abortAllInflightActive()
  desiredActiveCacheKeys.single = ''
  desiredActiveCacheKeys.compareA = ''
  desiredActiveCacheKeys.compareB = ''
  blobSlotTracker.clearAll()
  mediaLruCache.clear()
}

function getProtectedCacheKeys(): Set<string> {
  return blobSlotTracker.getProtectedKeys()
}

function getEffectiveMediaQuality(item: ReviewItem): MediaQuality {
  return isImageMedia(item) ? 'original' : state.mediaQuality
}

function updateQualityToggleUI(): void {
  const isPreview = state.mediaQuality === 'preview'
  btnQualityToggle.textContent = isPreview ? '⚡ 极速预览' : '🎬 原片画质'
  btnQualityToggle.classList.toggle('quality-preview', isPreview)
  btnQualityToggle.classList.toggle('quality-original', !isPreview)
  btnQualityToggle.setAttribute('aria-pressed', String(isPreview))
  btnQualityToggle.title = isPreview
    ? '当前：⚡ 极速预览（540p 轻量代理，远程秒开）· 点击切回 1080p 原片画质'
    : '当前：🎬 原片画质（1080p 原始母带）· 点击切换 540p 极速预览'
}

function syncDefaultQualityForUrl(url: string): void {
  const isLocal = isLocalStudioUrl(url)
  if (!state.mediaQualityUserOverridden || state.lastUrlWasLocal !== isLocal) {
    state.mediaQuality = isLocal ? 'original' : 'preview'
    state.mediaQualityUserOverridden = false
  }
  state.lastUrlWasLocal = isLocal
  updateQualityToggleUI()
}

function toggleMediaQuality(): void {
  state.mediaQuality = state.mediaQuality === 'preview' ? 'original' : 'preview'
  state.mediaQualityUserOverridden = true
  cancelBackgroundPrefetch()
  updateQualityToggleUI()

  const label =
    state.mediaQuality === 'preview'
      ? '⚡ 极速预览（540p 轻量代理）'
      : '🎬 原片画质（1080p 原始母带）'
  showToast(`已切换：${label}`)

  const active = getActiveItem()
  if (state.mode === 'compare') {
    if (state.compareLeftRelPath) void loadCompareDeck('A', state.compareLeftRelPath)
    if (state.compareRightRelPath) void loadCompareDeck('B', state.compareRightRelPath)
  } else if (active && !isImageMedia(active)) {
    void loadSingleStageMedia(active)
  } else {
    scheduleNextVideosPrefetch()
  }
}

function getActiveItem(): ReviewItem | null {
  if (!state.selectedRelPath) return null
  return state.items.find((x) => x.relPath === state.selectedRelPath) ?? null
}

function getFilteredItemsFlat(): ReviewItem[] {
  const groups = filterAndGroupAssets(state.items, state.decisions, state.filter, state.searchQuery)
  const out: ReviewItem[] = []
  for (const g of groups) {
    out.push(...g.items)
  }
  return out
}

function getPrimaryDeckVideo(): HTMLVideoElement | null {
  if (state.mode === 'compare') return compareVideoB
  const item = getActiveItem()
  if (!item || isImageMedia(item)) return null
  return mainVideo
}

function setSaveState(mode: 'idle' | 'saving' | 'saved' | 'error', text?: string): void {
  saveStateLabel.className = `save-state ${mode === 'idle' ? '' : mode}`
  if (mode === 'saving') {
    saveStateLabel.innerHTML = `${iconSvg('clock', 12)} <span>保存中…</span>`
  } else if (mode === 'saved') {
    const now = new Date()
    const hh = String(now.getHours()).padStart(2, '0')
    const mm = String(now.getMinutes()).padStart(2, '0')
    const ss = String(now.getSeconds()).padStart(2, '0')
    saveStateLabel.innerHTML = `${iconSvg('check', 12)} <span>${escapeHtml(text || `已保存 ${hh}:${mm}:${ss}`)}</span>`
  } else if (mode === 'error') {
    saveStateLabel.innerHTML = `${iconSvg('alertTriangle', 12)} <span>${escapeHtml(text || '保存失败')}</span>`
  } else {
    saveStateLabel.textContent = text || '就绪'
  }
}

async function copyText(text: string, okMsg: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    showToast(okMsg)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    document.body.removeChild(ta)
    showToast(okMsg)
  }
}

function hydrateStaticChrome(): void {
  brandIcon.innerHTML = iconSvg('film', 13)
  btnToggleBin.innerHTML = iconSvg('panelLeft', 14)
  statusPillCaret.innerHTML = iconSvg('chevronDown', 11)
  studioUrlPopTitle.innerHTML = `${iconSvg('globe', 13)}<span>Review Studio 连接地址</span>`
  btnSyncMemory.innerHTML = `${iconSvg('save', 13)}<span>同步记忆</span>`
  btnRefresh.innerHTML = `${iconSvg('refresh', 13)}<span>刷新</span>`
  btnOpenExternal.innerHTML = `${iconSvg('externalLink', 13)}<span>浏览器</span>`
  offlineIcon.innerHTML = iconSvg('alertTriangle', 18)
  searchIconSlot.innerHTML = iconSvg('search', 13)
  btnClearSearch.innerHTML = iconSvg('x', 12)
  compareLeftTreeChevron.innerHTML = iconSvg('chevronDown', 12)
  compareTreeSearchIcon.innerHTML = iconSvg('search', 13)
  btnCompareTreeClearSearch.innerHTML = iconSvg('x', 12)

  btnModeSingle.innerHTML = `${iconSvg('maximize', 12)}<span>单屏精审</span>`
  btnModeCompare.innerHTML = `${iconSvg('columns', 12)}<span>双片对比</span>`

  btnSyncReset.innerHTML = iconSvg('rotateCcw', 13)
  btnStepBack.innerHTML = `${iconSvg('stepBack', 12)}<span>-1f</span>`
  btnStepForward.innerHTML = `<span>+1f</span>${iconSvg('stepForward', 12)}`
  btnHookLoop.innerHTML = `${iconSvg('repeat', 12)}<span>0–3s Hook</span>`
  btnPinCurrent.innerHTML = `${iconSvg('pin', 12)}<span>当前秒打点</span>`
  btnCaptureSecond.innerHTML = `${iconSvg('pin', 12)}<span>抓当前秒</span>`
  btnCopySha.innerHTML = iconSvg('copy', 12)

  itabReview.innerHTML = `${iconSvg('sliders', 12)}<span>审片与批注</span>`
  itabQc.innerHTML = `${iconSvg('clipboardCheck', 12)}<span>QC & 参数</span>`

  const goBtn = document.querySelector<HTMLButtonElement>('.verdict-btn.v-Go')!
  const fixBtn = document.querySelector<HTMLButtonElement>('.verdict-btn.v-Fix')!
  const rejBtn = document.querySelector<HTMLButtonElement>('.verdict-btn.v-Reject')!
  goBtn.innerHTML = `${iconSvg('check', 14)}<span>Go</span><kbd class="kbd">G</kbd>`
  fixBtn.innerHTML = `${iconSvg('wrench', 13)}<span>Fix</span><kbd class="kbd">F</kbd>`
  rejBtn.innerHTML = `${iconSvg('x', 14)}<span>Reject</span><kbd class="kbd">R</kbd>`

  updatePlayPauseIcons()
  updateMuteIcons()
  updateSafeZoneButton()
  updateQualityToggleUI()
}

function updatePlayPauseIcons(): void {
  const v = getPrimaryDeckVideo()
  const playing = Boolean(v && !v.paused && !v.ended)
  btnPlayPause.innerHTML = iconSvg(playing ? 'pause' : 'play', 13)
}

function updateMuteIcons(): void {
  btnMute.innerHTML = iconSvg(state.muted ? 'volumeOff' : 'volumeOn', 13)
  btnMute.classList.toggle('active', !state.muted)
  btnCompareMuteA.innerHTML = `${iconSvg(state.compareMutedA ? 'volumeOff' : 'volumeOn', 12)}<span>A</span>`
  btnCompareMuteA.classList.toggle('active', !state.compareMutedA)
  btnCompareMuteB.innerHTML = `${iconSvg(state.compareMutedB ? 'volumeOff' : 'volumeOn', 12)}<span>B</span>`
  btnCompareMuteB.classList.toggle('active', !state.compareMutedB)
}

function updateSafeZoneButton(): void {
  const label =
    state.safeZone === 'tiktok'
      ? '安全区: TikTok'
      : state.safeZone === 'meta'
        ? '安全区: Meta'
        : '安全区: 关'
  btnSafeZone.innerHTML = `${iconSvg('shield', 12)}<span>${label}</span>`
  btnSafeZone.classList.toggle('danger-active', state.safeZone !== 'off')
  hudSafePill.hidden = state.safeZone === 'off'
  hudSafePill.textContent =
    state.safeZone === 'tiktok'
      ? 'TikTok 安全区 (x>948 · y>1480)'
      : state.safeZone === 'meta'
        ? 'Meta Reels 安全区 (x>960 · y>1540)'
        : ''
}

function updateMemoryTabBadge(): void {
  const pending = state.memory?.summary?.pendingProposalsCount ?? 0
  itabMemory.innerHTML =
    `${iconSvg('brain', 12)}<span>避坑 & 提案</span>` +
    `<span class="itab-count ${pending === 0 ? 'zero' : ''}">${pending}</span>`
}

function extractDirKey(absPath: string | undefined | null): string {
  if (!absPath) return ''
  const norm = absPath.replace(/\\/g, '/')
  const idx = norm.lastIndexOf('/')
  if (idx <= 0) return ''
  return norm.slice(0, idx).replace(/\/+$/, '') || '/'
}

function isLocalStudioUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
  } catch {
    return true
  }
}

function syncStudioUrlInputs(url: string): void {
  const clean = url.replace(/\/+$/, '')
  if (document.activeElement !== studioUrlInput) {
    studioUrlInput.value = clean
  }
  if (document.activeElement !== offlineStudioUrlInput) {
    offlineStudioUrlInput.value = clean
  }
  const local = isLocalStudioUrl(clean)
  studioUrlModeBadge.textContent = local ? '本机' : '远程'
  studioUrlModeBadge.className = `status-tag ${local ? 'ok' : 'info'}`

  studioUrlPresets.querySelectorAll<HTMLButtonElement>('[data-url-preset]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.urlPreset || '') === clean)
  })
  offlineUrlPresets.querySelectorAll<HTMLButtonElement>('[data-offline-preset]').forEach((btn) => {
    btn.classList.toggle('active', (btn.dataset.offlinePreset || '') === clean)
  })
}

function setUrlFeedback(el: HTMLElement, tone: 'idle' | 'ok' | 'err', msg: string): void {
  if (!msg) {
    el.hidden = true
    el.textContent = ''
    el.className = 'url-feedback'
    return
  }
  el.hidden = false
  el.className = `url-feedback ${tone === 'idle' ? '' : tone}`
  el.textContent = msg
}

function positionStudioUrlPopover(): void {
  const rect = statusPill.getBoundingClientRect()
  const popW = Math.min(360, window.innerWidth - 20)
  const left = Math.max(10, Math.min(rect.left, window.innerWidth - popW - 10))
  studioUrlPopover.style.width = `${popW}px`
  studioUrlPopover.style.left = `${left}px`
  studioUrlPopover.style.top = `${rect.bottom + 6}px`
}

function openStudioUrlPopover(): void {
  closeCompareTreePopover()
  state.urlPopoverOpen = true
  statusPill.classList.add('open')
  statusPill.setAttribute('aria-expanded', 'true')
  studioUrlPopover.hidden = false
  studioUrlInput.value = state.url
  syncStudioUrlInputs(state.url)
  setUrlFeedback(studioUrlFeedback, 'idle', '')
  positionStudioUrlPopover()
  window.setTimeout(() => {
    studioUrlInput.focus()
    studioUrlInput.select()
  }, 10)
}

function closeStudioUrlPopover(): void {
  if (!state.urlPopoverOpen) return
  state.urlPopoverOpen = false
  statusPill.classList.remove('open')
  statusPill.setAttribute('aria-expanded', 'false')
  studioUrlPopover.hidden = true
}

async function runConnectionTest(
  rawUrl: string,
  feedbackEl: HTMLElement,
  btnEl: HTMLButtonElement
): Promise<boolean> {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    setUrlFeedback(feedbackEl, 'err', '请输入有效的 http:// 或 https:// 地址')
    return false
  }
  btnEl.disabled = true
  setUrlFeedback(feedbackEl, 'idle', `正在测试连接 ${trimmed} …`)
  try {
    const res = await orca.plugin.request(
      'review.testConnection',
      { url: trimmed },
      { timeoutMs: 8000 }
    )
    if (res.online) {
      const ms = typeof res.latencyMs === 'number' ? ` · ${res.latencyMs}ms` : ''
      const cnt = typeof res.itemCount === 'number' ? ` · ${res.itemCount} 条素材` : ''
      setUrlFeedback(feedbackEl, 'ok', `连接成功 (${hostLabel(res.url)}${cnt}${ms})`)
      return true
    }
    setUrlFeedback(feedbackEl, 'err', `连接失败：${res.error || '服务不可达'}`)
    return false
  } catch (err) {
    setUrlFeedback(feedbackEl, 'err', `测试异常：${err instanceof Error ? err.message : String(err)}`)
    return false
  } finally {
    btnEl.disabled = false
  }
}

async function applyStudioUrlChange(
  rawUrl: string,
  feedbackEl: HTMLElement,
  saveBtn: HTMLButtonElement,
  fromPopover: boolean
): Promise<void> {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    setUrlFeedback(feedbackEl, 'err', '请输入有效的 http:// 或 https:// 地址')
    return
  }
  saveBtn.disabled = true
  setUrlFeedback(feedbackEl, 'idle', '正在保存并切换…')
  suppressUrlReloadUntil = Date.now() + 1000
  try {
    const res = await orca.plugin.request('review.setStudioUrl', { url: trimmed })
    if (!res.ok) {
      setUrlFeedback(feedbackEl, 'err', res.error || '无法保存 Studio URL')
      return
    }
    state.url = res.url
    syncStudioUrlInputs(res.url)
    setUrlFeedback(feedbackEl, 'ok', `已切换至 ${res.url}`)
    if (fromPopover) closeStudioUrlPopover()
    showToast(`已切换审片台地址 -> ${hostLabel(res.url)}`)
    await loadStudio(true)
  } catch (err) {
    setUrlFeedback(feedbackEl, 'err', `保存失败：${err instanceof Error ? err.message : String(err)}`)
  } finally {
    saveBtn.disabled = false
  }
}

function setConnectionStatus(mode: 'checking' | 'online' | 'offline', url: string): void {
  statusDot.className = `dot ${mode}`
  const host = hostLabel(url)
  const prefix = isLocalStudioUrl(url) ? '' : '远程 · '
  statusText.textContent = mode === 'offline' ? `${prefix}${host} 离线` : `${prefix}${host}`
  qcServerBadge.textContent = mode === 'online' ? `${host} 在线` : `${host} 离线`
  syncStudioUrlInputs(url)
}

// Chunked Media Loader via Worker IPC (4-way parallel for active loads, 1-way for background prefetch)
async function loadMediaBlobEntry(
  item: ReviewItem,
  options: {
    quality?: MediaQuality
    concurrency?: number
    background?: boolean
    abortSignal?: AbortSignal
    shouldAbort?: () => boolean
    onProgress?: (loaded: number, total: number, previewActive: boolean) => void
  } = {}
): Promise<LeasedMediaEntry> {
  const quality = options.quality ?? getEffectiveMediaQuality(item)
  const cacheKey = mediaCacheKey(item.absPath, quality)
  const cached = mediaLruCache.get(cacheKey)
  if (cached) {
    return {
      entry: cached,
      releaseLease: blobSlotTracker.createLease(cached.value)
    }
  }

  const epoch = state.loadEpoch
  const imgMode = isImageMedia(item)
  const concurrency = options.concurrency ?? (options.background ? 1 : ACTIVE_CHUNK_CONCURRENCY)

  const buildLoaderPromise = (
    requestId: string,
    jobController: AbortController,
    onEntryReady?: (entry: MediaCacheEntry<string>) => void
  ): Promise<MediaCacheEntry<string>> => {
    const onExternalAbort = () => {
      jobController.abort()
      notifyWorkerAbort(requestId)
    }
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        return Promise.reject(new MediaLoadAbortedError())
      }
      options.abortSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    return (async (): Promise<MediaCacheEntry<string>> => {
      try {
        const result = await fetchMediaChunksParallel({
          absPath: item.absPath,
          quality,
          chunkBytes: CHUNK_BYTES,
          concurrency,
          defaultContentType: imgMode ? 'image/png' : 'video/mp4',
          requestId,
          fetchChunk: (reqInput) =>
            orca.plugin.request('review.mediaChunk', reqInput, { timeoutMs: 35_000 }),
          decodeBase64: decodeBase64ToBytes,
          abortSignal: jobController.signal,
          shouldAbort: () => epoch !== state.loadEpoch || Boolean(options.shouldAbort?.()),
          onAbortRequest: notifyWorkerAbort,
          onProgress: options.onProgress
        })

        const blob = new Blob(result.chunks as unknown as BlobPart[], { type: result.contentType })
        const blobUrl = URL.createObjectURL(blob)
        const byteSize = result.totalBytes || blob.size
        mediaLruCache.set(
          cacheKey,
          blobUrl,
          byteSize,
          { previewActive: result.previewActive, contentType: result.contentType },
          getProtectedCacheKeys()
        )
        const entry: MediaCacheEntry<string> = mediaLruCache.peek(cacheKey) ?? {
          key: cacheKey,
          value: blobUrl,
          byteSize,
          previewActive: result.previewActive,
          contentType: result.contentType
        }
        onEntryReady?.(entry)
        return entry
      } finally {
        if (options.background && activePrefetchRequestId === requestId) {
          activePrefetchRequestId = ''
        }
        if (options.abortSignal) {
          options.abortSignal.removeEventListener('abort', onExternalAbort)
        }
      }
    })()
  }

  if (!options.background) {
    return await runSharedLeasedBlobLoad(
      inflightActiveMedia,
      blobSlotTracker,
      cacheKey,
      (onEntryReady) => {
        const requestId = nextMediaRequestId('active')
        const controller = new AbortController()
        return {
          promise: buildLoaderPromise(requestId, controller, onEntryReady),
          controller,
          requestId,
          waiters: 1
        }
      }
    )
  }

  const requestId = nextMediaRequestId('prefetch')
  activePrefetchRequestId = requestId
  const jobController = new AbortController()
  const entry = await buildLoaderPromise(requestId, jobController, (ready) => {
    blobSlotTracker.retain(ready.value, 1)
  })
  return {
    entry,
    releaseLease: blobSlotTracker.makeOneShotRelease(entry.value)
  }
}

// Gentle background prefetch for the next 3 videos in the current filtered list (concurrency 1)
function scheduleNextVideosPrefetch(): void {
  cancelBackgroundPrefetch()
  const gen = prefetchGeneration
  const epoch = state.loadEpoch
  if (!state.online || activeMediaLoadCount > 0) return

  const targets = pickNextPrefetchVideos(
    getFilteredItemsFlat(),
    state.selectedRelPath,
    PREFETCH_NEXT_COUNT
  )
  if (targets.length === 0) return
  const quality = state.mediaQuality
  const controller = new AbortController()
  prefetchAbortController = controller

  void (async () => {
    for (const target of targets) {
      if (
        controller.signal.aborted ||
        gen !== prefetchGeneration ||
        epoch !== state.loadEpoch ||
        !state.online ||
        activeMediaLoadCount > 0
      ) {
        return
      }
      const cacheKey = mediaCacheKey(target.absPath, quality)
      if (mediaLruCache.has(cacheKey) || inflightActiveMedia.has(cacheKey)) {
        continue
      }
      try {
        const { releaseLease } = await loadMediaBlobEntry(target, {
          quality,
          concurrency: 1,
          background: true,
          abortSignal: controller.signal,
          shouldAbort: () =>
            controller.signal.aborted ||
            gen !== prefetchGeneration ||
            epoch !== state.loadEpoch ||
            activeMediaLoadCount > 0
        })
        releaseLease()
      } catch {
        // Ignore aborts or transient errors in background prefetch
        if (
          controller.signal.aborted ||
          gen !== prefetchGeneration ||
          epoch !== state.loadEpoch ||
          activeMediaLoadCount > 0
        ) {
          return
        }
      }
    }
  })()
}

// Left Rail: Render Asset Tree & Batch Progress
function renderAssetTree(): void {
  const groups = filterAndGroupAssets(state.items, state.decisions, state.filter, state.searchQuery)
  assetTree.innerHTML = ''

  if (groups.length === 0) {
    assetTree.innerHTML = `<div class="empty-hint">当前筛选无匹配素材。<br/>尝试切换状态胶囊或清空搜索。</div>`
  } else {
    for (const grp of groups) {
      const collapsed = state.collapsedGroups.has(grp.key)
      const wrap = document.createElement('div')
      wrap.className = 'bin-group'

      const head = document.createElement('button')
      head.type = 'button'
      head.className = 'bin-group-head'
      head.innerHTML = `
        <span class="bin-group-left">
          ${iconSvg(collapsed ? 'chevronRight' : 'chevronDown', 13)}
          <span class="bin-group-title" title="${escapeHtml(grp.label)}">${escapeHtml(grp.label)}</span>
        </span>
        <span class="bin-group-count tnum">${grp.items.length}</span>
      `
      head.onclick = () => {
        if (state.collapsedGroups.has(grp.key)) state.collapsedGroups.delete(grp.key)
        else state.collapsedGroups.add(grp.key)
        renderAssetTree()
      }
      wrap.appendChild(head)

      if (!collapsed) {
        const list = document.createElement('div')
        list.className = 'bin-group-list'

        for (const item of grp.items) {
          const resolvedDec = resolveItemDecision(item, state.decisions)
          const dec = resolvedDec.record
          const verdict = dec.verdict || ''
          const tagsLen = Array.isArray(dec.tags) ? dec.tags.length : 0
          const img = isImageMedia(item)
          const sku = inferSku(item)
          const plat = inferPlatform(item)
          const platLabel =
            plat === 'Competitor' ? '竞品' : plat === 'Static' ? '静图' : plat
          const dupCnt = typeof item.duplicateCount === 'number' ? item.duplicateCount : 1
          const merged = Array.isArray(item.mergedFiles) ? item.mergedFiles : []
          const dupTitle =
            dupCnt > 1 ? `已合并重复素材 (${merged.length} 条)：\n${merged.join('\n')}` : ''
          const conflictBadge =
            resolvedDec.conflicts.length > 1
              ? `<span class="micro-badge tag-cnt" title="${escapeHtml(
                  resolvedDec.conflicts
                    .map((c) => `${c.key}: ${c.record.verdict || '备注'}`)
                    .join('\n')
                )}">⚠ ${resolvedDec.conflicts.length}裁决</span>`
              : ''

          const row = document.createElement('button')
          row.type = 'button'
          row.className = `asset-row ${item.relPath === state.selectedRelPath ? 'selected' : ''}`
          row.dataset.rel = item.relPath
          row.innerHTML = `
            <span class="asset-thumb">
              ${iconSvg(img ? 'image' : 'film', 14)}
              <span class="asset-verdict-dot ${verdict ? `v-${verdict}` : ''}" title="${escapeHtml(verdict || '待审')}"></span>
            </span>
            <span class="asset-info">
              <span class="asset-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
              <span class="asset-badges">
                <span class="micro-badge mono">${escapeHtml(sku)}</span>
                <span class="micro-badge plat-${escapeHtml(plat)}">${escapeHtml(platLabel)}</span>
                ${dupCnt > 1 ? `<span class="tree-dedup-chip tnum" title="${escapeHtml(dupTitle)}">×${dupCnt}</span>` : ''}
                ${conflictBadge}
                ${tagsLen > 0 ? `<span class="micro-badge tag-cnt tnum">${tagsLen} 标</span>` : ''}
              </span>
            </span>
          `
          row.onclick = () => {
            void selectAsset(item.relPath)
            closeBinDrawer()
          }
          list.appendChild(row)
        }
        wrap.appendChild(list)
      }

      assetTree.appendChild(wrap)
    }
  }

  // Batch Progress Footer
  const total = state.items.length
  let goCnt = 0
  let fixCnt = 0
  let rejCnt = 0
  for (const item of state.items) {
    const v = resolveItemDecision(item, state.decisions).record.verdict
    if (v === 'Go') goCnt += 1
    else if (v === 'Fix') fixCnt += 1
    else if (v === 'Reject') rejCnt += 1
  }
  const reviewed = goCnt + fixCnt + rejCnt
  progressSummary.textContent = `已审 ${reviewed} / ${total}`
  progSegGo.style.width = total > 0 ? `${(goCnt / total) * 100}%` : '0%'
  progSegFix.style.width = total > 0 ? `${(fixCnt / total) * 100}%` : '0%'
  progSegRej.style.width = total > 0 ? `${(rejCnt / total) * 100}%` : '0%'
  binTallyRow.innerHTML =
    `<span style="color:var(--tally-go-ink)">Go ${goCnt}</span>` +
    `<span style="color:var(--tally-fix-ink)">Fix ${fixCnt}</span>` +
    `<span style="color:var(--tally-reject-ink)">Reject ${rejCnt}</span>`
}

function updateStageInfoBar(item: ReviewItem | null): void {
  if (!item) {
    stageFilename.textContent = '未选择素材'
    stageGroupBadge.hidden = true
    stageSkuBadge.hidden = true
    stagePlatBadge.hidden = true
    stageSpecs.textContent = ''
    return
  }

  stageFilename.textContent = item.name
  stageFilename.title = item.relPath
  stageGroupBadge.hidden = false
  stageGroupBadge.textContent = item.batch

  const sku = inferSku(item)
  stageSkuBadge.hidden = false
  stageSkuBadge.textContent = sku

  const plat = inferPlatform(item)
  stagePlatBadge.hidden = false
  stagePlatBadge.className = `micro-badge plat-${plat}`
  stagePlatBadge.textContent = plat === 'Competitor' ? '竞品' : plat === 'Static' ? '4:5 静图' : plat

  const measured = measuredMediaDims.get(item.absPath)
  const w = measured?.width || item.video?.width
  const h = measured?.height || item.video?.height
  const dur = measured?.duration ?? item.video?.durationSec
  const parts: string[] = []
  if (w && h) parts.push(`${w}×${h}`)
  if (dur && !isImageMedia(item)) parts.push(`${dur.toFixed(1)}s`)
  const cachedEntry = mediaLruCache.peek(mediaCacheKey(item.absPath, getEffectiveMediaQuality(item)))
  if (cachedEntry?.previewActive && !isImageMedia(item)) {
    parts.push(`${formatMB(cachedEntry.byteSize)} MB 极速预览`)
  } else {
    parts.push(`${item.sizeMB} MB`)
  }
  stageSpecs.textContent = parts.join(' · ')
}

// Safe-Zone Reticle Rendering anchored to actual contained video rect
function renderSafeZoneInto(
  overlayEl: HTMLElement,
  containerEl: HTMLElement,
  mediaW: number,
  mediaH: number,
  isImg: boolean
): void {
  if (state.safeZone === 'off' || isImg || mediaW <= 0 || mediaH <= 0) {
    overlayEl.hidden = true
    overlayEl.innerHTML = ''
    return
  }
  const cw = containerEl.clientWidth
  const ch = containerEl.clientHeight
  if (cw <= 0 || ch <= 0) {
    overlayEl.hidden = true
    return
  }
  const rect = computeContainedRect(cw, ch, mediaW, mediaH)
  overlayEl.hidden = false
  overlayEl.style.left = `${rect.left}px`
  overlayEl.style.top = `${rect.top}px`
  overlayEl.style.width = `${rect.width}px`
  overlayEl.style.height = `${rect.height}px`

  const regions = computeSafeZoneRects(state.safeZone)
  overlayEl.innerHTML = regions
    .map(
      (r) => `
      <div class="safezone-region tone-${r.tone}" style="left:${r.leftPct.toFixed(3)}%;top:${r.topPct.toFixed(3)}%;width:${r.widthPct.toFixed(3)}%;height:${r.heightPct.toFixed(3)}%;">
        <span class="safezone-tag">${escapeHtml(r.label)}</span>
        <span class="safezone-detail">${escapeHtml(r.detail)}</span>
      </div>`
    )
    .join('')
}

function layoutAllSafeZones(): void {
  const item = getActiveItem()
  if (state.mode === 'single') {
    const img = item ? isImageMedia(item) : true
    const mw = mainVideo.videoWidth || item?.video?.width || 1080
    const mh = mainVideo.videoHeight || item?.video?.height || 1920
    renderSafeZoneInto(singleSafeZone, singleTransformLayer, mw, mh, img)
  } else {
    const mwA = compareVideoA.videoWidth || 1080
    const mhA = compareVideoA.videoHeight || 1920
    const mwB = compareVideoB.videoWidth || 1080
    const mhB = compareVideoB.videoHeight || 1920
    renderSafeZoneInto(compareSafeZoneA, compareScreenA, mwA, mhA, false)
    renderSafeZoneInto(compareSafeZoneB, compareScreenB, mwB, mhB, false)
  }
}

// Loupe Zoom & Pan
function applyLoupeTransform(): void {
  const clamped = clampPanOffset(
    state.panX,
    state.panY,
    state.zoom,
    singleStage.clientWidth,
    singleStage.clientHeight
  )
  state.panX = clamped.x
  state.panY = clamped.y
  singleTransformLayer.style.transform = `translate3d(${state.panX}px, ${state.panY}px, 0) scale(${state.zoom})`
  singleStage.classList.toggle('zoomed', state.zoom > 1)
  hudZoomPill.hidden = state.zoom <= 1
  if (state.zoom > 1) {
    hudZoomPill.textContent = `${state.zoom}× 放大 · 拖拽平移 / 双击复位`
  }
  document.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.zoom) === state.zoom)
  })
}

function setZoom(nextZoom: number): void {
  state.zoom = clampZoom(nextZoom)
  if (state.zoom === 1) {
    state.panX = 0
    state.panY = 0
  }
  applyLoupeTransform()
}

// Timeline Scrubber & Frame.io Marker Pins
function getActiveMarkers(): TimelineMarker[] {
  const item = getActiveItem()
  if (!item) return []
  return parseMarkersFromDecision(resolveItemDecision(item, state.decisions).record)
}

function updateTimelineUI(): void {
  const item = getActiveItem()
  const v = getPrimaryDeckVideo()
  const isImg = Boolean(item && isImageMedia(item) && state.mode === 'single')
  timelineWrap.hidden = isImg

  const dur = v && Number.isFinite(v.duration) && v.duration > 0
    ? v.duration
    : item?.video?.durationSec || 0
  const cur = v && Number.isFinite(v.currentTime) ? v.currentTime : 0

  tcCurrent.textContent = formatTimecode(cur)
  tcDuration.textContent = formatTimecode(dur)
  tcFrame.textContent = `f${Math.round(cur * 30)}`

  const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0
  scrubberFill.style.width = `${pct}%`
  scrubberThumb.style.left = `${pct}%`

  if (state.hookLoop && dur > 0) {
    scrubberHookBand.hidden = false
    scrubberHookBand.style.width = `${Math.min(100, (3.0 / dur) * 100)}%`
  } else {
    scrubberHookBand.hidden = true
  }

  if (state.mode === 'compare') {
    compareTcA.textContent = `${formatTimecode(compareVideoA.currentTime || 0)} / ${formatTimecode(compareVideoA.duration || 0)}`
    compareTcB.textContent = `${formatTimecode(compareVideoB.currentTime || 0)} / ${formatTimecode(compareVideoB.duration || 0)}`
  }

  renderMarkerPins(dur)
}

function renderMarkerPins(durationSec: number): void {
  const markers = getActiveMarkers()
  markerRail.innerHTML = ''
  if (markers.length === 0) return
  const denom = durationSec > 0 ? durationSec : Math.max(20, ...markers.map((m) => m.seconds + 1))

  for (const mk of markers) {
    const leftPct = Math.max(1.5, Math.min(98.5, (mk.seconds / denom) * 100))
    const pin = document.createElement('button')
    pin.type = 'button'
    pin.className = `marker-pin sev-${mk.severity}`
    pin.style.left = `${leftPct}%`
    pin.title = `${mk.timecode} · ${mk.text}`

    pin.onmouseenter = () => {
      const tipLeft = Math.max(14, Math.min(86, leftPct))
      markerTooltip.hidden = false
      markerTooltip.style.left = `${tipLeft}%`
      markerTooltip.innerHTML = `<strong>${escapeHtml(mk.timecode)}</strong>${escapeHtml(mk.text)}`
    }
    pin.onmouseleave = () => {
      markerTooltip.hidden = true
    }
    pin.onclick = (ev) => {
      ev.stopPropagation()
      seekPrimaryTo(mk.seconds)
    }
    markerRail.appendChild(pin)
  }
}

function seekPrimaryTo(targetSec: number): void {
  const safe = Math.max(0, targetSec)
  if (state.mode === 'compare') {
    compareVideoB.currentTime = computeSyncedTime(safe, compareVideoB.duration)
    compareVideoA.currentTime = computeSyncedTime(safe, compareVideoA.duration)
  } else {
    const item = getActiveItem()
    if (item && !isImageMedia(item) && mainVideo.src) {
      mainVideo.currentTime = computeSyncedTime(safe, mainVideo.duration)
    }
  }
  updateTimelineUI()
}

function togglePlayPause(): void {
  if (state.mode === 'compare') {
    const shouldPlay = compareVideoB.paused
    if (shouldPlay) {
      const rate = SPEEDS[state.speedIdx]
      compareVideoA.playbackRate = rate
      compareVideoB.playbackRate = rate
      void compareVideoA.play().catch(() => {})
      void compareVideoB.play().catch(() => {})
    } else {
      compareVideoA.pause()
      compareVideoB.pause()
    }
    updatePlayPauseIcons()
    return
  }

  const item = getActiveItem()
  if (!item || isImageMedia(item) || !mainVideo.src) return
  if (mainVideo.paused) {
    mainVideo.playbackRate = SPEEDS[state.speedIdx]
    void mainVideo.play().catch(() => {})
  } else {
    mainVideo.pause()
  }
  updatePlayPauseIcons()
}

function stepFrame(dir: -1 | 1): void {
  if (state.mode === 'compare') {
    compareVideoA.pause()
    compareVideoB.pause()
    const nextB = Math.max(0, (compareVideoB.currentTime || 0) + dir * FPS_STEP)
    const nextA = Math.max(0, (compareVideoA.currentTime || 0) + dir * FPS_STEP)
    compareVideoB.currentTime = computeSyncedTime(nextB, compareVideoB.duration)
    compareVideoA.currentTime = computeSyncedTime(nextA, compareVideoA.duration)
    updatePlayPauseIcons()
    updateTimelineUI()
    return
  }
  const item = getActiveItem()
  if (!item || isImageMedia(item) || !mainVideo.src) return
  mainVideo.pause()
  const next = Math.max(0, (mainVideo.currentTime || 0) + dir * FPS_STEP)
  mainVideo.currentTime = computeSyncedTime(next, mainVideo.duration)
  updatePlayPauseIcons()
  updateTimelineUI()
}

function applySpeed(): void {
  const rate = SPEEDS[state.speedIdx]
  btnSpeed.textContent = `${rate.toFixed(1)}×`
  mainVideo.playbackRate = rate
  compareVideoA.playbackRate = rate
  compareVideoB.playbackRate = rate
}

function toggleHookLoop(): void {
  state.hookLoop = !state.hookLoop
  btnHookLoop.classList.toggle('active', state.hookLoop)
  hudHookPill.hidden = !state.hookLoop
  if (state.hookLoop) {
    seekPrimaryTo(0)
  }
  updateTimelineUI()
}

// Single Stage Loading
async function loadSingleStageMedia(item: ReviewItem): Promise<void> {
  const token = ++activeMediaLoadToken
  cancelBackgroundPrefetch()
  const img = isImageMedia(item)
  const quality = getEffectiveMediaQuality(item)
  const cacheKey = mediaCacheKey(item.absPath, quality)
  desiredActiveCacheKeys.single = cacheKey
  abortUndesiredInflightActive()
  const alreadyCached = mediaLruCache.peek(cacheKey)

  mainVideo.pause()
  if (!alreadyCached) {
    mainVideo.hidden = true
    mainImage.hidden = true
    singleSafeZone.hidden = true
    singleLoading.hidden = false
    singleLoadTrack.hidden = false
    singleLoadFill.style.width = '5%'
    btnSingleRetry.hidden = true
    singleLoadingText.textContent =
      !img && quality === 'preview'
        ? `正在极速加载预览：${item.name}`
        : `正在加载${img ? '静图' : '视频'}：${item.name}`
  }

  activeMediaLoadCount += 1
  try {
    const { entry, releaseLease } = await loadMediaBlobEntry(item, {
      quality,
      concurrency: ACTIVE_CHUNK_CONCURRENCY,
      shouldAbort: () => !isCacheKeyStillDesired(cacheKey),
      onProgress: (loaded, total, previewActive) => {
        if (token !== activeMediaLoadToken) return
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 50
        singleLoadFill.style.width = `${pct}%`
        if (previewActive && !img) {
          singleLoadingText.textContent =
            total > 0
              ? `极速预览 ${pct}% (${formatMB(loaded)} / ${formatMB(total)} MB 极速预览)`
              : `极速预览缓冲中 ${formatMB(loaded)} MB…`
        } else {
          singleLoadingText.textContent =
            total > 0
              ? `缓冲${img ? '静图' : '视频'} ${pct}% (${formatMB(loaded)} / ${formatMB(total)} MB)`
              : `缓冲中 ${formatMB(loaded)} MB…`
        }
      }
    })
    try {
      if (token !== activeMediaLoadToken) {
        return
      }
      blobSlotTracker.bindSlot('single', entry.key, entry.value)
    } finally {
      releaseLease()
    }
    if (img) {
      mainImage.src = entry.value
      mainImage.alt = item.name
      mainImage.hidden = false
      mainVideo.hidden = true
      mainVideo.removeAttribute('src')
      singleLoading.hidden = true
      mainImage.onload = () => {
        if (token !== activeMediaLoadToken) return
        measuredMediaDims.set(item.absPath, {
          width: mainImage.naturalWidth,
          height: mainImage.naturalHeight
        })
        updateStageInfoBar(item)
        if (state.rightTab === 'qc') renderQcTab()
      }
    } else {
      mainVideo.src = entry.value
      mainVideo.muted = state.muted
      mainVideo.playbackRate = SPEEDS[state.speedIdx]
      mainVideo.hidden = false
      mainImage.hidden = true
      mainImage.removeAttribute('src')
      singleLoading.hidden = true
      mainVideo.onloadedmetadata = () => {
        if (token !== activeMediaLoadToken) return
        measuredMediaDims.set(item.absPath, {
          width: mainVideo.videoWidth,
          height: mainVideo.videoHeight,
          duration: mainVideo.duration
        })
        updateStageInfoBar(item)
        layoutAllSafeZones()
        updateTimelineUI()
        if (state.rightTab === 'qc') renderQcTab()
      }
    }
    updateStageInfoBar(item)
    updateTimelineUI()
    updatePlayPauseIcons()
  } catch (err) {
    if (token !== activeMediaLoadToken || err instanceof MediaLoadAbortedError) return
    const msg = err instanceof Error ? err.message : String(err)
    singleLoading.hidden = false
    singleLoadingText.textContent = `加载失败：${msg}`
    singleLoadTrack.hidden = true
    btnSingleRetry.hidden = false
  } finally {
    activeMediaLoadCount = Math.max(0, activeMediaLoadCount - 1)
    if (token === activeMediaLoadToken && activeMediaLoadCount === 0) {
      scheduleNextVideosPrefetch()
    }
  }
}

// Compare Mode Dual-Deck Loading & Product-Tree Selector
function getCompareActiveBSku(): string {
  const bItem =
    (state.compareRightRelPath
      ? state.items.find((x) => x.relPath === state.compareRightRelPath)
      : null) || getActiveItem()
  if (!bItem) return ''
  const sku = inferSku(bItem)
  return sku !== 'COMP' && sku !== 'GLOBAL' ? sku : ''
}

function syncComparePinnedSkuExpansion(forceReset = false): void {
  const activeSku = getCompareActiveBSku()
  const groups = buildCompareTreeGroups(state.items, activeSku, state.dedupStats, '')
  const hasActiveGroup = Boolean(activeSku && groups.some((g) => g.key === activeSku))
  const targetKey = hasActiveGroup ? activeSku : groups[0]?.key || ''
  if (forceReset || targetKey !== state.compareLastPinnedSku || state.compareExpandedSkus.size === 0) {
    state.compareLastPinnedSku = targetKey
    state.compareExpandedSkus = new Set<string>()
    if (targetKey) {
      state.compareExpandedSkus.add(targetKey)
    }
  }
}

function reconcileCompareLeftForRight(rightItem: ReviewItem | null): boolean {
  const videos = state.items.filter((x) => !isImageMedia(x))
  if (videos.length === 0) {
    const changed = state.compareLeftRelPath !== null
    state.compareLeftRelPath = null
    state.compareLeftUserPinned = false
    return changed
  }
  const leftExists = Boolean(
    state.compareLeftRelPath && videos.some((v) => v.relPath === state.compareLeftRelPath)
  )
  const sameAsRight =
    Boolean(rightItem && state.compareLeftRelPath === rightItem.relPath) && videos.length > 1
  if (!leftExists || sameAsRight || !state.compareLeftUserPinned) {
    const nextLeft = pickDefaultCompareLeft(state.items, rightItem)?.relPath ?? null
    const changed = nextLeft !== state.compareLeftRelPath
    state.compareLeftRelPath = nextLeft
    state.compareLeftUserPinned = false
    return changed
  }
  return false
}

function updateCompareLeftTreeTrigger(): void {
  const item = state.compareLeftRelPath
    ? state.items.find((x) => x.relPath === state.compareLeftRelPath)
    : null
  const label = formatCompareTriggerLabel(item)
  compareLeftTreeLabel.textContent = label

  const dupCnt = item && typeof item.duplicateCount === 'number' ? item.duplicateCount : 1
  const merged = item && Array.isArray(item.mergedFiles) ? item.mergedFiles : []
  if (item && dupCnt > 1) {
    compareLeftTreeDedup.hidden = false
    compareLeftTreeDedup.textContent = `×${dupCnt}`
    const tip = `已合并重复素材 (${merged.length} 条)：\n${merged.join('\n')}`
    compareLeftTreeDedup.title = tip
    compareLeftTreeTrigger.title = `${label}\n${tip}`
  } else {
    compareLeftTreeDedup.hidden = true
    compareLeftTreeTrigger.title = label
  }
}

function renderCompareTreePopover(): void {
  const activeSku = getCompareActiveBSku()
  const groups = buildCompareTreeGroups(
    state.items,
    activeSku,
    state.dedupStats,
    state.compareTreeQuery
  )
  const searching = state.compareTreeQuery.trim().length > 0
  compareTreeBody.innerHTML = ''

  if (groups.length === 0) {
    compareTreeBody.innerHTML = `<div class="empty-hint">无匹配的对标/竞品素材<br/>尝试清空搜索词</div>`
    return
  }

  for (const grp of groups) {
    const expanded = searching || state.compareExpandedSkus.has(grp.key)
    const node = document.createElement('div')
    node.className = 'tree-sku-node'

    const countSummary = grp.isCompetitorGroup
      ? grp.removedCount > 0
        ? `(${grp.uniqueCount} 条去重竞品 · 已滤重 ${grp.removedCount} 条)`
        : `(${grp.uniqueCount} 条去重竞品)`
      : `(${grp.uniqueCount} 条)`

    const head = document.createElement('button')
    head.type = 'button'
    head.className = `tree-sku-header ${grp.isActiveSku ? 'active-sku' : ''}`
    head.innerHTML = `
      <span class="tree-sku-head-left">
        <span class="tree-sku-caret">${iconSvg(expanded ? 'chevronDown' : 'chevronRight', 12)}</span>
        <span class="mono">${escapeHtml(grp.sku)}</span>
        ${grp.isActiveSku ? '<span class="tree-sku-current-pill">当前品</span>' : ''}
      </span>
      <span class="tree-sku-meta tnum">${escapeHtml(countSummary)}</span>
    `
    head.onclick = () => {
      if (state.compareExpandedSkus.has(grp.key)) state.compareExpandedSkus.delete(grp.key)
      else state.compareExpandedSkus.add(grp.key)
      renderCompareTreePopover()
    }
    node.appendChild(head)

    if (expanded) {
      const list = document.createElement('div')
      list.className = 'tree-sku-items'

      for (const item of grp.items) {
        const selected = item.relPath === state.compareLeftRelPath
        const isCurrentB = !canSelectCompareLeft(item.relPath, state.compareRightRelPath)
        const dupCnt = typeof item.duplicateCount === 'number' ? item.duplicateCount : 1
        const merged = Array.isArray(item.mergedFiles) ? item.mergedFiles : []
        const dedupTip = isCurrentB
          ? '该文件当前已在 B 槽审片，禁止 A/B 选到同一文件'
          : dupCnt > 1
            ? `已合并重复素材 (${merged.length} 条)：\n${merged.join('\n')}`
            : item.name

        const leaf = document.createElement('button')
        leaf.type = 'button'
        leaf.disabled = isCurrentB
        leaf.className = `tree-leaf-row ${selected ? 'selected' : ''} ${isCurrentB ? 'disabled-current-b' : ''}`
        leaf.title = dedupTip
        leaf.innerHTML = `
          <span class="tree-leaf-main">
            <span class="tree-leaf-check">${selected ? iconSvg('check', 11) : ''}</span>
            <span class="tree-leaf-name">${escapeHtml(item.name)}</span>
          </span>
          ${isCurrentB ? '<span class="tree-sku-current-pill">B 槽当前</span>' : ''}
          ${dupCnt > 1 ? `<span class="tree-dedup-chip tnum" title="${escapeHtml(dedupTip)}">×${dupCnt} 已排重</span>` : ''}
        `
        leaf.onclick = () => {
          if (isCurrentB) return
          state.compareLeftRelPath = item.relPath
          state.compareLeftUserPinned = true
          updateCompareLeftTreeTrigger()
          closeCompareTreePopover()
          void loadCompareDeck('A', state.compareLeftRelPath)
        }
        list.appendChild(leaf)
      }

      node.appendChild(list)
    }

    compareTreeBody.appendChild(node)
  }
}

function positionCompareTreePopover(): void {
  const rect = compareLeftTreeTrigger.getBoundingClientRect()
  const popWidth = Math.min(Math.max(rect.width, 360), window.innerWidth - 20)
  const left = Math.max(10, Math.min(rect.left, window.innerWidth - popWidth - 10))
  const spaceBelow = window.innerHeight - rect.bottom - 14
  compareTreePopover.style.width = `${popWidth}px`
  compareTreePopover.style.left = `${left}px`
  if (spaceBelow >= 220 || spaceBelow >= rect.top) {
    compareTreePopover.style.top = `${rect.bottom + 5}px`
    compareTreePopover.style.bottom = 'auto'
  } else {
    compareTreePopover.style.top = 'auto'
    compareTreePopover.style.bottom = `${window.innerHeight - rect.top + 5}px`
  }
}

function openCompareTreePopover(): void {
  state.compareTreeOpen = true
  syncComparePinnedSkuExpansion(false)
  compareLeftTreeTrigger.classList.add('open')
  compareLeftTreeTrigger.setAttribute('aria-expanded', 'true')
  compareTreePopover.hidden = false
  compareTreeSearchInput.value = state.compareTreeQuery
  btnCompareTreeClearSearch.hidden = !state.compareTreeQuery
  renderCompareTreePopover()
  positionCompareTreePopover()
  window.setTimeout(() => compareTreeSearchInput.focus(), 10)
}

function closeCompareTreePopover(): void {
  if (!state.compareTreeOpen) return
  state.compareTreeOpen = false
  compareLeftTreeTrigger.classList.remove('open')
  compareLeftTreeTrigger.setAttribute('aria-expanded', 'false')
  compareTreePopover.hidden = true
}

function populateCompareSelects(): void {
  const videos = state.items.filter((it) => !isImageMedia(it))
  compareRightSelect.innerHTML = videos
    .map((v) => {
      const sku = inferSku(v)
      const plat = inferPlatform(v)
      const skuPart = sku && sku !== 'COMP' && sku !== 'GLOBAL' ? `${sku} ` : ''
      const tag = plat === 'Competitor' ? `[${skuPart}竞品]` : `[${skuPart}${plat}]`
      const sel = v.relPath === state.compareRightRelPath ? 'selected' : ''
      return `<option value="${escapeHtml(v.relPath)}" ${sel}>${escapeHtml(tag)} ${escapeHtml(v.name)}</option>`
    })
    .join('')

  syncComparePinnedSkuExpansion(false)
  updateCompareLeftTreeTrigger()
  if (state.compareTreeOpen) {
    renderCompareTreePopover()
  }
}

async function loadCompareDeck(deck: 'A' | 'B', relPath: string | null): Promise<void> {
  const videoEl = deck === 'A' ? compareVideoA : compareVideoB
  const loadEl = deck === 'A' ? compareLoadA : compareLoadB
  const textEl = deck === 'A' ? compareLoadTextA : compareLoadTextB
  const fillEl = deck === 'A' ? compareLoadFillA : compareLoadFillB
  const token = deck === 'A' ? ++compareLoadTokenA : ++compareLoadTokenB
  cancelBackgroundPrefetch()

  const item = relPath ? state.items.find((x) => x.relPath === relPath) : null
  videoEl.pause()
  if (!item) {
    if (deck === 'A') {
      desiredActiveCacheKeys.compareA = ''
      blobSlotTracker.unbindSlot('compareA')
    } else {
      desiredActiveCacheKeys.compareB = ''
      blobSlotTracker.unbindSlot('compareB')
    }
    abortUndesiredInflightActive()
    videoEl.removeAttribute('src')
    videoEl.load()
    loadEl.hidden = false
    textEl.textContent = '暂无可对比的视频素材'
    return
  }

  const quality = getEffectiveMediaQuality(item)
  const cacheKey = mediaCacheKey(item.absPath, quality)
  if (deck === 'A') desiredActiveCacheKeys.compareA = cacheKey
  else desiredActiveCacheKeys.compareB = cacheKey
  abortUndesiredInflightActive()
  const alreadyCached = mediaLruCache.peek(cacheKey)
  if (!alreadyCached) {
    loadEl.hidden = false
    fillEl.style.width = '6%'
    textEl.textContent = `加载 ${item.name}…`
  }

  activeMediaLoadCount += 1
  try {
    const { entry, releaseLease } = await loadMediaBlobEntry(item, {
      quality,
      concurrency: ACTIVE_CHUNK_CONCURRENCY,
      shouldAbort: () => !isCacheKeyStillDesired(cacheKey),
      onProgress: (loaded, total, previewActive) => {
        if ((deck === 'A' ? compareLoadTokenA : compareLoadTokenB) !== token) return
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 50
        fillEl.style.width = `${pct}%`
        textEl.textContent =
          previewActive && total > 0
            ? `${item.name} · ${pct}% (${formatMB(total)} MB 极速预览)`
            : `${item.name} · ${pct}%`
      }
    })
    try {
      if ((deck === 'A' ? compareLoadTokenA : compareLoadTokenB) !== token) {
        return
      }
      blobSlotTracker.bindSlot(deck === 'A' ? 'compareA' : 'compareB', entry.key, entry.value)
    } finally {
      releaseLease()
    }
    videoEl.src = entry.value
    videoEl.muted = deck === 'A' ? state.compareMutedA : state.compareMutedB
    videoEl.playbackRate = SPEEDS[state.speedIdx]
    loadEl.hidden = true
    videoEl.onloadedmetadata = () => {
      layoutAllSafeZones()
      updateTimelineUI()
    }
    if (deck === 'B') updateStageInfoBar(item)
  } catch (err) {
    if (
      (deck === 'A' ? compareLoadTokenA : compareLoadTokenB) !== token ||
      err instanceof MediaLoadAbortedError
    ) {
      return
    }
    loadEl.hidden = false
    textEl.textContent = `加载失败：${err instanceof Error ? err.message : String(err)}`
  } finally {
    activeMediaLoadCount = Math.max(0, activeMediaLoadCount - 1)
    if (activeMediaLoadCount === 0) {
      scheduleNextVideosPrefetch()
    }
  }
}

function setMode(nextMode: 'single' | 'compare'): void {
  if (state.mode === nextMode) return
  state.mode = nextMode
  btnModeSingle.classList.toggle('active', nextMode === 'single')
  btnModeSingle.setAttribute('aria-selected', String(nextMode === 'single'))
  btnModeCompare.classList.toggle('active', nextMode === 'compare')
  btnModeCompare.setAttribute('aria-selected', String(nextMode === 'compare'))

  singleStage.hidden = nextMode !== 'single'
  compareStage.hidden = nextMode !== 'compare'
  btnSyncReset.hidden = nextMode !== 'compare'

  if (nextMode === 'compare') {
    mainVideo.pause()
    const active = getActiveItem()
    const videos = state.items.filter((x) => !isImageMedia(x))
    const rightItem = active && !isImageMedia(active) ? active : videos[0] ?? null
    state.compareRightRelPath = rightItem?.relPath ?? null
    syncComparePinnedSkuExpansion(true)
    reconcileCompareLeftForRight(rightItem)
    populateCompareSelects()
    void loadCompareDeck('A', state.compareLeftRelPath)
    void loadCompareDeck('B', state.compareRightRelPath)
  } else {
    closeCompareTreePopover()
    compareVideoA.pause()
    compareVideoB.pause()
    const active = getActiveItem()
    if (active) void loadSingleStageMedia(active)
  }

  updatePlayPauseIcons()
  updateTimelineUI()
  window.requestAnimationFrame(layoutAllSafeZones)
}

// Select Active Asset
async function selectAsset(relPath: string): Promise<void> {
  if (noteDebounceTimer !== undefined) {
    window.clearTimeout(noteDebounceTimer)
    noteDebounceTimer = undefined
    flushPendingNote()
  }

  const item = state.items.find((x) => x.relPath === relPath)
  if (!item) return

  state.selectedRelPath = relPath
  setZoom(1)
  updateStageInfoBar(item)
  renderAssetTree()
  renderReviewTab()
  if (state.rightTab === 'qc') renderQcTab()

  if (state.mode === 'compare' && !isImageMedia(item)) {
    state.compareRightRelPath = item.relPath
    syncComparePinnedSkuExpansion(true)
    const leftChanged = reconcileCompareLeftForRight(item)
    populateCompareSelects()
    if (leftChanged) {
      void loadCompareDeck('A', state.compareLeftRelPath)
    }
    await loadCompareDeck('B', item.relPath)
  } else {
    if (state.mode === 'compare' && isImageMedia(item)) {
      setMode('single')
      return
    }
    await loadSingleStageMedia(item)
  }
}

function stepAssetSelection(delta: -1 | 1): void {
  const flat = getFilteredItemsFlat()
  if (flat.length === 0) return
  const idx = flat.findIndex((x) => x.relPath === state.selectedRelPath)
  const nextIdx = idx < 0 ? 0 : (idx + delta + flat.length) % flat.length
  void selectAsset(flat[nextIdx].relPath)
  const btn = assetTree.querySelector<HTMLElement>(
    `.asset-row[data-rel="${CSS.escape(flat[nextIdx].relPath)}"]`
  )
  btn?.scrollIntoView({ block: 'nearest' })
}

// Persist Decision to 8765 /api/decision (100% compatible)
function enqueueDecisionUpdate(
  item: ReviewItem,
  patchBuilder: (prev: DecisionRecord) => Partial<DecisionRecord>,
  toastMsg?: string
): Promise<void> {
  const key = item.relPath
  const prevChain = decisionQueues.get(key) ?? Promise.resolve()
  const nextChain = prevChain
    .catch(() => {})
    .then(() => persistDecision(item, patchBuilder, toastMsg))
  decisionQueues.set(key, nextChain)
  return nextChain
}

async function persistDecision(
  item: ReviewItem,
  patchBuilder: (prev: DecisionRecord) => Partial<DecisionRecord>,
  toastMsg?: string
): Promise<void> {
  const prev = resolveItemDecision(item, state.decisions).record
  const targetKey = getDecisionWriteKey(item, state.decisions)
  const patch = patchBuilder(prev)
  const validTagIds = new Set(state.defectCatalog.map((c) => c.id))
  const rawTags = patch.tags ?? (Array.isArray(prev.tags) ? prev.tags : [])
  const cleanTags = validTagIds.size > 0 ? rawTags.filter((t) => validTagIds.has(t)) : rawTags

  const merged = {
    relPath: targetKey,
    verdict: (patch.verdict ?? prev.verdict ?? '') as Verdict,
    tags: cleanTags,
    timestampSec: patch.timestampSec ?? prev.timestampSec ?? '',
    note: patch.note ?? prev.note ?? '',
    batch: item.batch,
    reviewer: state.reviewer || prev.reviewer || '',
    updatedAt: new Date().toISOString()
  }

  setSaveState('saving')
  const res = await orca.plugin.request('review.decision', merged)
  if (!res.ok || !res.record) {
    setSaveState('error', res.error || '保存失败')
    showToast(`保存失败：${res.error || '未知错误'}`)
    return
  }

  const savedKey = res.relPath || targetKey
  if (res.migratedFrom && res.migratedFrom !== savedKey) {
    delete state.decisions[res.migratedFrom]
  }
  state.decisions[savedKey] = res.record
  item.decisionKey = savedKey
  if (res.memory !== undefined) state.memory = res.memory
  if (res.paths) state.paths = res.paths

  setSaveState('saved')
  updateMemoryTabBadge()
  renderAssetTree()
  if (state.selectedRelPath === item.relPath) {
    renderReviewTab(true)
    updateTimelineUI()
  }
  if (state.rightTab === 'qc') renderQcTab()
  if (state.rightTab === 'memory') renderMemoryTab()
  if (toastMsg) showToast(toastMsg)
}

function flushPendingNote(): void {
  const item = getActiveItem()
  if (!item) return
  const curSaved = resolveItemDecision(item, state.decisions).record.note || ''
  const nextVal = noteTextarea.value
  if (nextVal === curSaved) return
  void enqueueDecisionUpdate(item, () => ({ note: nextVal }))
}

// Right Tab 1: Review & Annotations
function renderReviewTab(preserveNoteFocus = false): void {
  const item = getActiveItem()
  const resolvedDec = resolveItemDecision(item, state.decisions)
  const dec = resolvedDec.record
  const verdict = (dec.verdict || '') as Verdict
  const tags = Array.isArray(dec.tags) ? dec.tags : []
  const markers = parseMarkersFromDecision(dec)

  if (resolvedDec.conflicts.length > 1) {
    const summary = resolvedDec.conflicts
      .map((c) => `${c.key.split('/').pop() || c.key}=${c.record.verdict || '备注'}`)
      .join(' / ')
    setSaveState('error', `合并含 ${resolvedDec.conflicts.length} 条历史裁决 (${summary})`)
  } else if (resolvedDec.inherited && resolvedDec.sourceKey) {
    setSaveState('idle', `继承自 ${resolvedDec.sourceKey.split('/').pop() || resolvedDec.sourceKey}`)
  }

  document.querySelectorAll<HTMLButtonElement>('.verdict-btn').forEach((btn) => {
    const v = btn.dataset.verdict as Verdict
    btn.classList.toggle('active', Boolean(item && v === verdict))
    btn.disabled = !item
  })

  // Render marker list
  markerList.innerHTML = ''
  if (!item) {
    markerList.innerHTML = `<div class="empty-hint">选择素材后可在时间轴上打点批注</div>`
  } else if (markers.length === 0) {
    markerList.innerHTML = `<div class="insp-meta" style="padding: 2px 0;">暂无时间点批注 — 点「抓当前秒」或按 <kbd class="kbd">M</kbd> 打点</div>`
  } else {
    for (const mk of markers) {
      const row = document.createElement('div')
      row.className = 'marker-row'
      row.innerHTML = `
        <span class="marker-tc-pill tnum">${escapeHtml(mk.timecode)}</span>
        <span class="marker-row-text">${escapeHtml(mk.text)}</span>
        <button type="button" class="marker-del" title="删除此时间点">${iconSvg('trash', 12)}</button>
      `
      row.onclick = (ev) => {
        if ((ev.target as HTMLElement).closest('.marker-del')) return
        seekPrimaryTo(mk.seconds)
      }
      row.querySelector<HTMLButtonElement>('.marker-del')!.onclick = (ev) => {
        ev.stopPropagation()
        void enqueueDecisionUpdate(
          item,
          (prev) => removeMarkerFromNote(prev.note || '', prev.timestampSec || '', mk),
          `已删除 ${mk.timecode} 打点`
        )
      }
      markerList.appendChild(row)
    }
  }

  // Quick Issue Presets (maps safely to valid DEFECT_CATALOG IDs)
  selectedTagsCount.textContent = `已选 ${tags.length} 项`
  quickPresetsWrap.innerHTML = `
    <div class="defect-group">
      <div class="defect-cat-label">高频一键打标</div>
      <div class="chip-wrap">
        ${QUICK_ISSUE_PRESETS.map(
          (p) =>
            `<button type="button" class="defect-chip quick-chip" data-preset="${escapeHtml(p.id)}" title="${escapeHtml(p.hint)}">${escapeHtml(p.label)}</button>`
        ).join('')}
      </div>
    </div>
  `
  quickPresetsWrap.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.disabled = !item
    btn.onclick = () => {
      if (!item) return
      const preset = QUICK_ISSUE_PRESETS.find((x) => x.id === btn.dataset.preset)
      if (!preset) return
      const v = getPrimaryDeckVideo()
      const tc = v && !isImageMedia(item) ? formatTimecode(v.currentTime || 0) : ''
      void enqueueDecisionUpdate(
        item,
        (prev) => {
          const nextTags = resolveQuickPreset(
            preset,
            state.defectCatalog,
            Array.isArray(prev.tags) ? prev.tags : []
          )
          const notePatch = tc
            ? upsertMarkerInNote(prev.note || '', tc, preset.noteSnippet)
            : {
                note: prev.note?.includes(preset.noteSnippet)
                  ? prev.note
                  : [prev.note, preset.noteSnippet].filter(Boolean).join('\n'),
                timestampSec: prev.timestampSec || ''
              }
          const nextVerdict: Verdict = !prev.verdict || prev.verdict === 'Go' ? 'Fix' : prev.verdict
          return {
            verdict: nextVerdict,
            tags: nextTags,
            note: notePatch.note,
            timestampSec: notePatch.timestampSec
          }
        },
        `已打标：${preset.label}`
      )
    }
  })

  // Grouped official DEFECT_CATALOG chips
  const grouped = groupDefectCatalog(state.defectCatalog)
  defectGroupsWrap.innerHTML = grouped
    .map(
      (grp) => `
      <div class="defect-group">
        <div class="defect-cat-label">${escapeHtml(grp.category)}</div>
        <div class="chip-wrap">
          ${grp.items
            .map((c) => {
              const sel = tags.includes(c.id) ? 'selected' : ''
              return `<button type="button" class="defect-chip sev-${escapeHtml(c.severity)} ${sel}" data-tag="${escapeHtml(c.id)}" title="${escapeHtml(c.avoid_prompt || '')}">
                <span class="sev-dot"></span>
                <span>${escapeHtml(c.severity)} · ${escapeHtml(c.label)}</span>
              </button>`
            })
            .join('')}
        </div>
      </div>`
    )
    .join('')

  defectGroupsWrap.querySelectorAll<HTMLButtonElement>('[data-tag]').forEach((btn) => {
    btn.disabled = !item
    btn.onclick = () => {
      if (!item) return
      const tid = btn.dataset.tag
      if (!tid) return
      void enqueueDecisionUpdate(item, (prev) => {
        const cur = Array.isArray(prev.tags) ? [...prev.tags] : []
        const idx = cur.indexOf(tid)
        if (idx >= 0) cur.splice(idx, 1)
        else cur.push(tid)
        const patch: Partial<DecisionRecord> = { tags: cur }
        if ((!prev.verdict || prev.verdict === 'Go') && idx < 0) {
          patch.verdict = 'Fix'
        }
        return patch
      })
    }
  })

  noteTextarea.disabled = !item
  if (!preserveNoteFocus || document.activeElement !== noteTextarea) {
    noteTextarea.value = dec.note || ''
  }
}

// Right Tab 2: QC Inspection & Tech Specs
function renderQcTab(): void {
  const item = getActiveItem()
  if (!item) {
    techSpecGrid.innerHTML = `<div class="empty-hint" style="grid-column:1/-1;">请选择素材查看 QC 参数与体检报告</div>`
    shaBox.hidden = true
    qcSummaryWrap.innerHTML = ''
    reviewHistoryWrap.innerHTML = ''
    return
  }

  const measured = measuredMediaDims.get(item.absPath)
  const w = measured?.width || item.video?.width
  const h = measured?.height || item.video?.height
  const dur = measured?.duration ?? item.video?.durationSec
  const audio = item.audio

  const cells: Array<[string, string]> = [
    ['分辨率', w && h ? `${w} × ${h}` : isImageMedia(item) ? '4:5 静图' : '待解码'],
    ['时长 / 帧率', isImageMedia(item) ? '静态图' : `${dur ? `${dur.toFixed(2)}s` : '—'}${item.video?.fps ? ` · ${item.video.fps}` : ''}`],
    ['文件体积', `${item.sizeMB} MB`],
    ['SKU / 通道', `${inferSku(item)} · ${inferPlatform(item)}`],
    ['编码 / 色彩', item.video?.profile ? `H.264 ${item.video.profile} · ${item.video.pixFmt || ''}` : isImageMedia(item) ? 'PNG / Remotion Still' : 'MP4'],
    [
      '声学指标',
      audio?.lufs != null
        ? `${audio.lufs} LUFS / ${audio.tp ?? '—'} dBTP`
        : audio?.aacMaxStep != null
          ? `AAC step ${audio.aacMaxStep} · clip ${audio.aacClipped ?? 0}`
          : isImageMedia(item)
            ? 'N/A'
            : '无独立声学 JSON'
    ]
  ]

  techSpecGrid.innerHTML = cells
    .map(
      ([k, v]) => `
      <div class="spec-cell">
        <div class="spec-k">${escapeHtml(k)}</div>
        <div class="spec-v tnum" title="${escapeHtml(v)}">${escapeHtml(v)}</div>
      </div>`
    )
    .join('')

  const fullSha = item.sha256 || item.shaShort || ''
  if (fullSha) {
    shaBox.hidden = false
    shaText.textContent = `SHA-256: ${fullSha}`
    shaText.title = fullSha
    btnCopySha.onclick = () => void copyText(fullSha, '已复制 SHA-256 指纹')
  } else {
    shaBox.hidden = true
  }

  // Batch Intel (Manifest + QC Reports) — look up by canonical directory key first
  // so multiple workspaces sharing the same batch name (e.g. phase3b_final) never collide
  const dirKey = item.intelKey || extractDirKey(item.absPath)
  const intel = (dirKey ? state.batchIntel[dirKey] : undefined) || state.batchIntel[item.batch]
  qcSummaryWrap.innerHTML = ''
  if (!intel || (!intel.manifest && intel.qcReports.length === 0)) {
    qcSourceBadge.textContent = '无批次 QC 文件'
    qcSummaryWrap.innerHTML = `<div class="empty-hint">该分组（${escapeHtml(item.batch)}）暂无同目录 QC_V3 报告或 MANIFEST 文件。</div>`
  } else {
    qcSourceBadge.textContent = intel.qcReports[0]?.reportName || 'MANIFEST'
    const blocks: string[] = []

    // Match item row across QC reports
    const matchedRows = intel.qcReports
      .map((rep) => ({
        rep,
        row: rep.rows.find((r) => r.filename === item.name)
      }))
      .filter((x) => Boolean(x.row))

    if (matchedRows.length > 0) {
      for (const { rep, row } of matchedRows) {
        if (!row) continue
        const verdictTone = /go/i.test(row.verdict) && !/no-go/i.test(row.verdict)
          ? 'ok'
          : /hold/i.test(row.verdict)
            ? 'warn'
            : 'err'
        blocks.push(`
          <div class="qc-card">
            <div class="insp-head">
              <strong style="font-size:11.5px;">${escapeHtml(rep.reportName)}</strong>
              <span class="status-tag ${verdictTone}">${escapeHtml(row.verdict)}</span>
            </div>
            <div class="qc-tracks">
              <span class="status-tag ${/pass/i.test(row.track1) ? 'ok' : 'err'}">轨1: ${escapeHtml(row.track1)}</span>
              <span class="status-tag ${/pass/i.test(row.track2) ? 'ok' : 'warn'}">轨2: ${escapeHtml(row.track2)}</span>
              <span class="status-tag ${/pass/i.test(row.track3) ? 'ok' : 'info'}">轨3: ${escapeHtml(row.track3)}</span>
            </div>
            ${row.rationale ? `<div class="qc-rationale">${escapeHtml(row.rationale)}</div>` : ''}
          </div>
        `)
      }
    } else if (intel.qcReports.length > 0) {
      const topRep = intel.qcReports[0]
      blocks.push(`
        <div class="qc-card">
          <div class="insp-head">
            <strong style="font-size:11.5px;">${escapeHtml(topRep.reportName)}</strong>
            ${topRep.openItemsCount !== null ? `<span class="status-tag ${topRep.openItemsCount === 0 ? 'ok' : 'warn'}">Open Items: ${topRep.openItemsCount}</span>` : ''}
          </div>
          <div class="qc-rationale">${escapeHtml(topRep.headlineVerdict || topRep.title)}</div>
        </div>
      `)
    }

    if (intel.manifest) {
      const m = intel.manifest
      const okGuardrails = Object.entries(m.guardrails).filter(([, val]) => val === true).length
      const totalGuardrails = Object.keys(m.guardrails).length
      blocks.push(`
        <div class="qc-card">
          <div class="insp-head">
            <strong style="font-size:11.5px;">交付清单 · ${escapeHtml(m.stage || m.sku)}</strong>
            <span class="status-tag info">${escapeHtml(m.status || 'LOADED')}</span>
          </div>
          ${m.fixRoundId ? `<div class="insp-meta">轮次：${escapeHtml(m.fixRoundId)}</div>` : ''}
          ${m.bossReviewFeedback ? `<div class="qc-rationale"><strong>上轮老板反馈：</strong>${escapeHtml(m.bossReviewFeedback)}</div>` : ''}
          ${
            m.closedOpenItems.length > 0
              ? `<div class="qc-rationale"><strong>本轮闭环：</strong>${escapeHtml(m.closedOpenItems[0].verification || m.closedOpenItems[0].action)}</div>`
              : ''
          }
          <div class="qc-tracks">
            <span class="status-tag ok">Guardrails ${okGuardrails}/${totalGuardrails}</span>
            ${m.generatedAt ? `<span class="status-tag tnum">${escapeHtml(m.generatedAt.slice(0, 16).replace('T', ' '))}</span>` : ''}
          </div>
        </div>
      `)
    }

    qcSummaryWrap.innerHTML = `<div style="display:flex;flex-direction:column;gap:8px;">${blocks.join('')}</div>`
  }

  // Review Decision History (current item first, then recent decisions)
  const entries = Object.entries(state.decisions)
    .filter(([, rec]) => Boolean(rec && (rec.verdict || rec.note || (rec.tags && rec.tags.length))))
    .sort((a, b) => {
      if (a[0] === item.relPath) return -1
      if (b[0] === item.relPath) return 1
      return String(b[1].updatedAt || '').localeCompare(String(a[1].updatedAt || ''))
    })
    .slice(0, 15)

  historyCountBadge.textContent = `${entries.length} 条`
  if (entries.length === 0) {
    reviewHistoryWrap.innerHTML = `<div class="empty-hint">暂无历史审片记录</div>`
  } else {
    reviewHistoryWrap.innerHTML = entries
      .map(([rel, rec]) => {
        const tone = rec.verdict === 'Go' ? 'ok' : rec.verdict === 'Fix' ? 'warn' : rec.verdict === 'Reject' ? 'err' : ''
        const fname = rel.split('/').pop() || rel
        const dt = rec.updatedAt ? rec.updatedAt.slice(0, 16).replace('T', ' ') : ''
        const isCurrent = rel === item.relPath
        return `
          <div class="history-row" style="${isCurrent ? 'border-color: rgba(109,94,246,0.45);' : ''}">
            <div class="history-top">
              <span class="history-file" title="${escapeHtml(rel)}">${isCurrent ? '当前 · ' : ''}${escapeHtml(fname)}</span>
              <span class="status-tag ${tone}">${escapeHtml(rec.verdict || '备注')}</span>
            </div>
            <div class="insp-meta tnum">
              ${escapeHtml(dt)}${rec.reviewer ? ` · ${escapeHtml(rec.reviewer)}` : ''}${rec.timestampSec ? ` · @${escapeHtml(rec.timestampSec)}` : ''}
            </div>
            ${rec.note ? `<div class="history-note">${escapeHtml(rec.note)}</div>` : ''}
          </div>
        `
      })
      .join('')
  }
}

// Right Tab 3: Negative Memory & Skill Proposals
function buildSingleProposalPrompt(pr: SkillProposal): string {
  const ev = pr.evidence
    .map(
      (e) =>
        `- ${e.relPath} (${e.verdict}${e.timestampSec ? ` @${e.timestampSec}` : ''})${e.note ? `：${e.note}` : ''}`
    )
    .join('\n')
  return [
    `请根据本地审片台的实证反馈，迭代 Skill：${pr.skill}（文件：${pr.skillPath}）。`,
    '',
    `1. 触发缺陷：${pr.tagLabel}（${pr.severity}，触发 ${pr.count} 次）`,
    `2. 建议追加避坑硬规则：${pr.avoidRule}`,
    `3. 建议改造动作：${pr.patchSuggestion}`,
    `4. 实证素材：\n${ev}`,
    '',
    '要求：先给我看计划修改的 diff 摘要，修改完成后做一次独立短会话 QC 核验，确保不破坏原有规则且清晰可执行。'
  ].join('\n')
}

function renderMemoryTab(): void {
  const analysis = state.memory
  rawMemoryPre.textContent = state.negativeMemoryMd || ''
  rawProposalsPre.textContent = state.skillProposalsMd || ''

  if (!analysis) {
    memoryKpiStrip.innerHTML = ''
    avoidRulesWrap.innerHTML = `<div class="empty-hint">暂无避坑记忆数据</div>`
    proposalsWrap.innerHTML = `<div class="empty-hint">暂无 Skill 迭代提案</div>`
    return
  }

  const s = analysis.summary
  memoryKpiStrip.innerHTML = `
    <div class="kpi-tile"><div class="kpi-num tnum" style="color:var(--tally-info-ink)">${s.activeAvoidRulesCount}</div><div class="kpi-lbl">避坑规则</div></div>
    <div class="kpi-tile"><div class="kpi-num tnum" style="color:var(--tally-fix-ink)">${s.pendingProposalsCount}</div><div class="kpi-lbl">待审提案</div></div>
    <div class="kpi-tile"><div class="kpi-num tnum" style="color:var(--tally-reject-ink)">${s.negativeCount}</div><div class="kpi-lbl">Fix+Rej</div></div>
    <div class="kpi-tile"><div class="kpi-num tnum" style="color:var(--tally-go-ink)">${s.goCount}</div><div class="kpi-lbl">Go 标杆</div></div>
  `

  const rules = analysis.activeAvoidRules || []
  if (rules.length === 0) {
    avoidRulesWrap.innerHTML = `<div class="empty-hint">暂无活跃避坑规则。点 Fix / Reject 并勾选缺陷标签后自动沉淀。</div>`
  } else {
    avoidRulesWrap.innerHTML = rules
      .map(
        (r) => `
        <div class="memory-card">
          <div class="insp-head">
            <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
              <span class="status-tag ${r.severity === 'P0' ? 'err' : 'warn'}">${escapeHtml(r.severity)}</span>
              <strong style="font-size:12px;">${escapeHtml(r.label)}</strong>
            </div>
            <span class="insp-meta tnum">命中 ${r.count} 次</span>
          </div>
          <div style="font-size:11.5px;color:var(--ink-primary);line-height:1.5;">${escapeHtml(r.avoidPrompt)}</div>
          <div class="qc-tracks">
            ${r.skus.map((sk) => `<span class="micro-badge mono">${escapeHtml(sk)}</span>`).join('')}
            ${r.targetSkills.map((sk) => `<span class="status-tag info">${escapeHtml(sk)}</span>`).join('')}
          </div>
          ${
            r.examples.length > 0
              ? `<div class="ev-list">${r.examples
                  .map(
                    (ex) =>
                      `<div>• <span class="mono">${escapeHtml(ex.relPath.split('/').pop() || ex.relPath)}</span> (${escapeHtml(ex.verdict)}${ex.timestampSec ? ` @${escapeHtml(ex.timestampSec)}` : ''})${ex.note ? ` — ${escapeHtml(ex.note)}` : ''}</div>`
                  )
                  .join('')}</div>`
              : ''
          }
        </div>`
      )
      .join('')
  }

  const proposals = analysis.proposals || []
  proposalsWrap.innerHTML = ''
  if (proposals.length === 0) {
    proposalsWrap.innerHTML = `<div class="empty-hint">暂无 Skill 迭代提案。</div>`
    return
  }

  for (const pr of proposals) {
    const prioTone = pr.priority === 'HIGH' ? 'err' : pr.priority === 'MEDIUM' ? 'warn' : 'info'
    const statusBadge =
      pr.status === 'pending'
        ? `<span class="status-tag ${prioTone}">${escapeHtml(pr.priority)} · ${escapeHtml(pr.priorityLabel)}</span>`
        : `<span class="status-tag ${pr.status === 'adopted' ? 'ok' : ''}">${pr.status === 'adopted' ? '已采纳' : '已忽略'}</span>`

    const card = document.createElement('div')
    card.className = 'memory-card'
    if (pr.status === 'adopted' || pr.status === 'dismissed') {
      card.style.opacity = '0.68'
    }
    card.innerHTML = `
      <div class="insp-head">
        <span class="status-tag info">${escapeHtml(pr.skill)}</span>
        ${statusBadge}
      </div>
      <div style="font-size:12px;font-weight:600;">${escapeHtml(pr.tagLabel)} <span class="insp-meta tnum">(${pr.count} 次 · ${escapeHtml(pr.severity)})</span></div>
      <div style="font-size:11.5px;color:var(--ink-primary);"><strong>规则：</strong>${escapeHtml(pr.avoidRule)}</div>
      <div class="qc-rationale"><strong>改造：</strong>${escapeHtml(pr.patchSuggestion)}</div>
      ${
        pr.evidence.length > 0
          ? `<div class="ev-list">${pr.evidence
              .map(
                (ev) =>
                  `<div>• <span class="mono">${escapeHtml(ev.relPath.split('/').pop() || ev.relPath)}</span> (${escapeHtml(ev.verdict)}${ev.timestampSec ? ` @${escapeHtml(ev.timestampSec)}` : ''})${ev.note ? ` — ${escapeHtml(ev.note)}` : ''}</div>`
              )
              .join('')}</div>`
          : ''
      }
      <div class="prop-actions">
        <button type="button" class="ui-btn primary" data-act="copy-one">${iconSvg('copy', 12)}<span>复制给 AI</span></button>
        ${pr.status !== 'adopted' ? `<button type="button" class="ui-btn go-soft" data-act="adopt">${iconSvg('check', 12)}<span>采纳</span></button>` : ''}
        ${pr.status !== 'dismissed' ? `<button type="button" class="ui-btn" data-act="dismiss">忽略</button>` : ''}
        ${pr.status !== 'pending' ? `<button type="button" class="ui-btn" data-act="reopen">恢复</button>` : ''}
      </div>
    `
    card.querySelector<HTMLButtonElement>('[data-act="copy-one"]')!.onclick = () =>
      void copyText(buildSingleProposalPrompt(pr), `已复制 ${pr.skill} 迭代指令`)
    card.querySelector<HTMLButtonElement>('[data-act="adopt"]')?.addEventListener('click', () => {
      void setProposalStatus(pr.id, 'adopted')
    })
    card.querySelector<HTMLButtonElement>('[data-act="dismiss"]')?.addEventListener('click', () => {
      void setProposalStatus(pr.id, 'dismissed')
    })
    card.querySelector<HTMLButtonElement>('[data-act="reopen"]')?.addEventListener('click', () => {
      void setProposalStatus(pr.id, 'pending')
    })
    proposalsWrap.appendChild(card)
  }
}

async function setProposalStatus(
  id: string,
  status: 'pending' | 'adopted' | 'dismissed'
): Promise<void> {
  const res = await orca.plugin.request('review.proposalStatus', { id, status })
  if (!res.ok) {
    showToast(`更新状态失败：${res.error || '未知错误'}`)
    return
  }
  if (res.memory !== undefined) state.memory = res.memory
  if (res.negativeMemoryMd !== undefined) state.negativeMemoryMd = res.negativeMemoryMd
  if (res.skillProposalsMd !== undefined) state.skillProposalsMd = res.skillProposalsMd
  if (res.paths) state.paths = res.paths
  updateMemoryTabBadge()
  renderMemoryTab()
  showToast(`提案已标记为 ${status}`)
}

function switchRightTab(tab: 'review' | 'qc' | 'memory'): void {
  state.rightTab = tab
  itabReview.classList.toggle('active', tab === 'review')
  itabQc.classList.toggle('active', tab === 'qc')
  itabMemory.classList.toggle('active', tab === 'memory')
  itabReview.setAttribute('aria-selected', String(tab === 'review'))
  itabQc.setAttribute('aria-selected', String(tab === 'qc'))
  itabMemory.setAttribute('aria-selected', String(tab === 'memory'))

  panelTabReview.hidden = tab !== 'review'
  panelTabQc.hidden = tab !== 'qc'
  panelTabMemory.hidden = tab !== 'memory'

  if (tab === 'review') renderReviewTab()
  else if (tab === 'qc') renderQcTab()
  else renderMemoryTab()
}

function openBinDrawer(): void {
  binRail.classList.add('open')
  drawerBackdrop.hidden = false
}

function closeBinDrawer(): void {
  binRail.classList.remove('open')
  drawerBackdrop.hidden = true
}

function captureCurrentSecondIntoComposer(focusComment: boolean): void {
  const item = getActiveItem()
  if (!item) return
  const v = getPrimaryDeckVideo()
  const tc = v && !isImageMedia(item) ? formatTimecode(v.currentTime || 0) : '00:00.0'
  markerTcInput.value = tc
  switchRightTab('review')
  if (focusComment) {
    markerTextInput.focus()
    markerTextInput.select()
  }
}

function submitTimelineMarker(): void {
  const item = getActiveItem()
  if (!item) return
  const v = getPrimaryDeckVideo()
  const rawTc = markerTcInput.value.trim() || (v ? formatTimecode(v.currentTime || 0) : '00:00.0')
  const parsed = parseTimecodeSec(rawTc)
  if (parsed === null) {
    showToast('时间码格式应为 00:02.4 或 2.4s')
    markerTcInput.focus()
    return
  }
  const comment = markerTextInput.value.trim() || '问题打点'
  markerTextInput.value = ''
  void enqueueDecisionUpdate(
    item,
    (prev) => {
      const updated = upsertMarkerInNote(prev.note || '', rawTc, comment)
      return {
        note: updated.note,
        timestampSec: updated.timestampSec
      }
    },
    `已在 ${formatTimecode(parsed)} 添加时间轴打点`
  )
}

async function openExternalStudio(): Promise<void> {
  const target = `${state.url.replace(/\/+$/, '')}/`
  if (!orca.shell?.openExternal) {
    showToast(`请手动打开：${target}`)
    return
  }
  try {
    const res = await orca.shell.openExternal(target)
    if (!res.opened && res.reason === 'cancelled') {
      showToast('已取消外部浏览器打开')
    }
  } catch (err) {
    showToast(`无法打开外部浏览器：${err instanceof Error ? err.message : String(err)}`)
  }
}

// Load All State from Worker
async function loadStudio(forceClearCache = false): Promise<void> {
  state.loading = true
  state.loadEpoch += 1
  if (forceClearCache) {
    clearMediaCache()
  } else {
    // Even on non-clearing reloads, immediately abort any superseded in-flight chunk loads & prefetches
    cancelBackgroundPrefetch()
    abortAllInflightActive()
  }

  btnRefresh.disabled = true
  btnRefresh.classList.add('spinning')
  setConnectionStatus('checking', state.url)

  if (!state.online) {
    loadingUrlText.textContent = state.url
    viewLoading.hidden = false
    viewOffline.hidden = true
    viewStudio.hidden = true
  }

  try {
    const res = await orca.plugin.request('review.loadAll', undefined, { timeoutMs: 20_000 })
    state.url = res.url || state.url

    if (!res.online) {
      state.online = false
      setConnectionStatus('offline', state.url)
      offlineHostText.textContent = hostLabel(state.url)
      offlineErrorText.textContent = res.error || '服务未启动或无法连接'
      viewLoading.hidden = true
      viewStudio.hidden = true
      viewOffline.hidden = false
      return
    }

    state.online = true
    state.items = res.items
    state.decisions = res.decisions
    state.defectCatalog = res.defectCatalog
    state.memory = res.memory
    state.dedupStats = res.dedupStats ?? null
    state.negativeMemoryMd = res.negativeMemoryMd
    state.skillProposalsMd = res.skillProposalsMd
    state.paths = res.paths
    state.batchIntel = res.batchIntel || {}

    setConnectionStatus('online', state.url)
    syncDefaultQualityForUrl(state.url)
    viewLoading.hidden = true
    viewOffline.hidden = true
    viewStudio.hidden = false

    updateMemoryTabBadge()

    // Keep previous selection if still valid, else pick first item in grouped order (or clear on empty)
    const stillExists = state.selectedRelPath
      ? state.items.some((x) => x.relPath === state.selectedRelPath)
      : false
    if (!stillExists) {
      const firstGroup = filterAndGroupAssets(state.items, state.decisions, 'ALL', '')[0]
      state.selectedRelPath = firstGroup?.items[0]?.relPath ?? state.items[0]?.relPath ?? null
    }

    const videos = state.items.filter((x) => !isImageMedia(x))
    if (
      state.compareRightRelPath &&
      !videos.some((v) => v.relPath === state.compareRightRelPath)
    ) {
      state.compareRightRelPath = null
    }
    if (
      state.compareLeftRelPath &&
      !videos.some((v) => v.relPath === state.compareLeftRelPath)
    ) {
      state.compareLeftRelPath = null
      state.compareLeftUserPinned = false
    }

    renderAssetTree()
    const active = getActiveItem()
    updateStageInfoBar(active)
    renderReviewTab()
    if (state.rightTab === 'qc') renderQcTab()
    if (state.rightTab === 'memory') renderMemoryTab()

    if (!active) {
      state.compareLeftRelPath = null
      state.compareRightRelPath = null
      state.compareLeftUserPinned = false
      state.compareExpandedSkus.clear()
      state.compareLastPinnedSku = ''
      closeCompareTreePopover()
      mainVideo.pause()
      mainVideo.removeAttribute('src')
      mainVideo.hidden = true
      mainImage.removeAttribute('src')
      mainImage.hidden = true
      singleLoading.hidden = false
      singleLoadTrack.hidden = true
      btnSingleRetry.hidden = true
      singleLoadingText.textContent = '当前无可审阅素材'
      populateCompareSelects()
      void loadCompareDeck('A', null)
      void loadCompareDeck('B', null)
      updateTimelineUI()
    } else if (state.mode === 'compare') {
      const rightItem =
        (state.compareRightRelPath
          ? videos.find((v) => v.relPath === state.compareRightRelPath)
          : null) ||
        (!isImageMedia(active) ? active : videos[0] ?? null)
      state.compareRightRelPath = rightItem?.relPath ?? null
      syncComparePinnedSkuExpansion(false)
      reconcileCompareLeftForRight(rightItem)
      populateCompareSelects()
      void loadCompareDeck('A', state.compareLeftRelPath)
      void loadCompareDeck('B', state.compareRightRelPath)
    } else {
      populateCompareSelects()
      void loadSingleStageMedia(active)
    }

    if (forceClearCache) {
      showToast(`已刷新审片台（共 ${state.items.length} 条素材）`)
    }
  } catch (err) {
    state.online = false
    setConnectionStatus('offline', state.url)
    offlineHostText.textContent = hostLabel(state.url)
    offlineErrorText.textContent = err instanceof Error ? err.message : String(err)
    viewLoading.hidden = true
    viewStudio.hidden = true
    viewOffline.hidden = false
  } finally {
    state.loading = false
    btnRefresh.disabled = false
    btnRefresh.classList.remove('spinning')
  }
}

// Bind All Interactions & Keyboard Shortcuts
function bindEvents(): void {
  btnToggleBin.onclick = () => {
    if (binRail.classList.contains('open')) closeBinDrawer()
    else openBinDrawer()
  }
  drawerBackdrop.onclick = closeBinDrawer

  reviewerInput.onchange = () => {
    state.reviewer = reviewerInput.value.trim()
    void orca.storage.set(REVIEWER_STORAGE_KEY, state.reviewer).catch(() => {})
  }

  btnRefresh.onclick = () => void loadStudio(true)
  btnRetry.onclick = () => void loadStudio(true)
  btnOpenExternal.onclick = () => void openExternalStudio()
  btnOfflineExternal.onclick = () => void openExternalStudio()

  // Studio URL Quick Switcher (Header Popover + Offline Inline)
  statusPill.onclick = (ev) => {
    ev.stopPropagation()
    if (state.urlPopoverOpen) closeStudioUrlPopover()
    else openStudioUrlPopover()
  }
  btnCloseStudioUrl.onclick = closeStudioUrlPopover
  btnTestStudioUrl.onclick = () =>
    void runConnectionTest(studioUrlInput.value, studioUrlFeedback, btnTestStudioUrl)
  btnSaveStudioUrl.onclick = () =>
    void applyStudioUrlChange(studioUrlInput.value, studioUrlFeedback, btnSaveStudioUrl, true)
  studioUrlInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      void applyStudioUrlChange(studioUrlInput.value, studioUrlFeedback, btnSaveStudioUrl, true)
    }
  })
  studioUrlPresets.querySelectorAll<HTMLButtonElement>('[data-url-preset]').forEach((btn) => {
    btn.onclick = () => {
      const targetUrl = btn.dataset.urlPreset || ''
      if (!targetUrl) return
      studioUrlInput.value = targetUrl
      studioUrlPresets.querySelectorAll<HTMLButtonElement>('[data-url-preset]').forEach((b) => {
        b.classList.toggle('active', b === btn)
      })
      void runConnectionTest(targetUrl, studioUrlFeedback, btnTestStudioUrl)
    }
  })

  btnOfflineTestUrl.onclick = () =>
    void runConnectionTest(offlineStudioUrlInput.value, offlineUrlFeedback, btnOfflineTestUrl)
  btnOfflineSaveUrl.onclick = () =>
    void applyStudioUrlChange(offlineStudioUrlInput.value, offlineUrlFeedback, btnOfflineSaveUrl, false)
  offlineStudioUrlInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      void applyStudioUrlChange(offlineStudioUrlInput.value, offlineUrlFeedback, btnOfflineSaveUrl, false)
    }
  })
  offlineUrlPresets.querySelectorAll<HTMLButtonElement>('[data-offline-preset]').forEach((btn) => {
    btn.onclick = () => {
      const targetUrl = btn.dataset.offlinePreset || ''
      if (!targetUrl) return
      offlineStudioUrlInput.value = targetUrl
      offlineUrlPresets.querySelectorAll<HTMLButtonElement>('[data-offline-preset]').forEach((b) => {
        b.classList.toggle('active', b === btn)
      })
      void runConnectionTest(targetUrl, offlineUrlFeedback, btnOfflineTestUrl)
    }
  })

  btnSyncMemory.onclick = async () => {
    const res = await orca.plugin.request('review.exportMd', undefined)
    if (res.ok) {
      await loadStudio(false)
      showToast(`已同步避坑记忆 -> ${res.paths?.negativeMemoryMd || res.path || '完成'}`)
    } else {
      showToast(`同步失败：${res.error || '未知错误'}`)
    }
  }

  // Search & Filter Pills
  searchInput.oninput = () => {
    state.searchQuery = searchInput.value
    btnClearSearch.hidden = !state.searchQuery
    renderAssetTree()
    scheduleNextVideosPrefetch()
  }
  btnClearSearch.onclick = () => {
    state.searchQuery = ''
    searchInput.value = ''
    btnClearSearch.hidden = true
    renderAssetTree()
    scheduleNextVideosPrefetch()
  }
  filterPills.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
    btn.onclick = () => {
      state.filter = (btn.dataset.filter || 'ALL') as FilterPill
      filterPills.querySelectorAll('.filter-pill').forEach((p) => p.classList.remove('active'))
      btn.classList.add('active')
      renderAssetTree()
      scheduleNextVideosPrefetch()
    }
  })

  // Quality & Mode Toggles
  btnQualityToggle.onclick = toggleMediaQuality
  btnModeSingle.onclick = () => setMode('single')
  btnModeCompare.onclick = () => setMode('compare')

  // Compare Deck Selectors & Independent Mute
  compareLeftTreeTrigger.onclick = (ev) => {
    ev.stopPropagation()
    if (state.compareTreeOpen) closeCompareTreePopover()
    else openCompareTreePopover()
  }
  compareTreeSearchInput.oninput = () => {
    state.compareTreeQuery = compareTreeSearchInput.value
    btnCompareTreeClearSearch.hidden = !state.compareTreeQuery
    renderCompareTreePopover()
  }
  btnCompareTreeClearSearch.onclick = () => {
    state.compareTreeQuery = ''
    compareTreeSearchInput.value = ''
    btnCompareTreeClearSearch.hidden = true
    renderCompareTreePopover()
    compareTreeSearchInput.focus()
  }
  document.addEventListener('click', (ev) => {
    const target = ev.target as Node | null
    if (
      state.compareTreeOpen &&
      target &&
      !compareTreePopover.contains(target) &&
      !compareLeftTreeTrigger.contains(target)
    ) {
      closeCompareTreePopover()
    }
    if (
      state.urlPopoverOpen &&
      target &&
      !studioUrlPopover.contains(target) &&
      !statusPill.contains(target)
    ) {
      closeStudioUrlPopover()
    }
  })
  compareRightSelect.onchange = () => {
    state.compareRightRelPath = compareRightSelect.value || null
    const rightItem = state.compareRightRelPath
      ? state.items.find((x) => x.relPath === state.compareRightRelPath) ?? null
      : null
    if (state.compareRightRelPath) {
      state.selectedRelPath = state.compareRightRelPath
      renderAssetTree()
      updateStageInfoBar(getActiveItem())
      renderReviewTab()
      if (state.rightTab === 'qc') renderQcTab()
    }
    syncComparePinnedSkuExpansion(true)
    const leftChanged = reconcileCompareLeftForRight(rightItem)
    updateCompareLeftTreeTrigger()
    if (state.compareTreeOpen) renderCompareTreePopover()
    if (leftChanged) {
      void loadCompareDeck('A', state.compareLeftRelPath)
    }
    void loadCompareDeck('B', state.compareRightRelPath)
  }
  btnCompareMuteA.onclick = () => {
    state.compareMutedA = !state.compareMutedA
    compareVideoA.muted = state.compareMutedA
    updateMuteIcons()
  }
  btnCompareMuteB.onclick = () => {
    state.compareMutedB = !state.compareMutedB
    compareVideoB.muted = state.compareMutedB
    updateMuteIcons()
  }

  // Transport Controls
  btnPlayPause.onclick = togglePlayPause
  btnSyncReset.onclick = () => {
    seekPrimaryTo(0)
    showToast('双屏已同步归零')
  }
  btnStepBack.onclick = () => stepFrame(-1)
  btnStepForward.onclick = () => stepFrame(1)
  btnSpeed.onclick = () => {
    state.speedIdx = (state.speedIdx + 1) % SPEEDS.length
    applySpeed()
  }
  btnHookLoop.onclick = toggleHookLoop
  btnMute.onclick = () => {
    state.muted = !state.muted
    mainVideo.muted = state.muted
    updateMuteIcons()
  }
  btnPinCurrent.onclick = () => captureCurrentSecondIntoComposer(true)
  btnCaptureSecond.onclick = () => captureCurrentSecondIntoComposer(true)

  btnSafeZone.onclick = () => {
    const idx = SAFE_ZONE_ORDER.indexOf(state.safeZone)
    state.safeZone = SAFE_ZONE_ORDER[(idx + 1) % SAFE_ZONE_ORDER.length]
    updateSafeZoneButton()
    layoutAllSafeZones()
  }

  document.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((btn) => {
    btn.onclick = () => setZoom(Number(btn.dataset.zoom))
  })

  btnSingleRetry.onclick = () => {
    const item = getActiveItem()
    if (!item) return
    mediaLruCache.delete(mediaCacheKey(item.absPath, getEffectiveMediaQuality(item)))
    void loadSingleStageMedia(item)
  }

  // Single-stage click to play/pause (when 1x), drag to pan (when >1x), double-click to reset
  singleStage.addEventListener('pointerdown', (ev) => {
    if (state.zoom <= 1) return
    isPanning = true
    panStartX = ev.clientX
    panStartY = ev.clientY
    panOriginX = state.panX
    panOriginY = state.panY
    singleStage.classList.add('dragging')
    singleStage.setPointerCapture(ev.pointerId)
  })
  singleStage.addEventListener('pointermove', (ev) => {
    if (!isPanning) return
    state.panX = panOriginX + (ev.clientX - panStartX)
    state.panY = panOriginY + (ev.clientY - panStartY)
    applyLoupeTransform()
  })
  const endPan = () => {
    if (!isPanning) return
    isPanning = false
    singleStage.classList.remove('dragging')
  }
  singleStage.addEventListener('pointerup', endPan)
  singleStage.addEventListener('pointercancel', endPan)
  singleStage.addEventListener('click', (ev) => {
    if (state.zoom > 1) return
    if ((ev.target as HTMLElement).closest('button')) return
    const item = getActiveItem()
    if (item && !isImageMedia(item) && mainVideo.src) {
      togglePlayPause()
    }
  })
  singleStage.addEventListener('dblclick', () => {
    setZoom(state.zoom > 1 ? 1 : 2)
  })

  // Video timeupdate + 0-3s Hook loop enforcement
  const handleTimeUpdate = (videoEl: HTMLVideoElement, isPrimary: boolean) => {
    if (state.hookLoop && videoEl.currentTime >= 3.0) {
      videoEl.currentTime = 0
      if (state.mode === 'compare' && isPrimary) {
        compareVideoA.currentTime = 0
      }
    }
    if (isPrimary) {
      updateTimelineUI()
    }
  }
  mainVideo.addEventListener('timeupdate', () => handleTimeUpdate(mainVideo, state.mode === 'single'))
  mainVideo.addEventListener('play', updatePlayPauseIcons)
  mainVideo.addEventListener('pause', updatePlayPauseIcons)
  compareVideoB.addEventListener('timeupdate', () => handleTimeUpdate(compareVideoB, state.mode === 'compare'))
  compareVideoB.addEventListener('play', updatePlayPauseIcons)
  compareVideoB.addEventListener('pause', updatePlayPauseIcons)
  compareVideoA.addEventListener('timeupdate', () => {
    if (state.hookLoop && compareVideoA.currentTime >= 3.0) {
      compareVideoA.currentTime = 0
    }
    if (state.mode === 'compare') {
      compareTcA.textContent = `${formatTimecode(compareVideoA.currentTime || 0)} / ${formatTimecode(compareVideoA.duration || 0)}`
    }
  })

  // Scrubber Dragging
  const seekFromClientX = (clientX: number) => {
    const rect = scrubberTrack.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    const v = getPrimaryDeckVideo()
    const dur = v && Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
    if (dur > 0) seekPrimaryTo(ratio * dur)
  }
  scrubberTrack.addEventListener('pointerdown', (ev) => {
    isScrubbing = true
    scrubberTrack.setPointerCapture(ev.pointerId)
    seekFromClientX(ev.clientX)
  })
  scrubberTrack.addEventListener('pointermove', (ev) => {
    if (!isScrubbing) return
    seekFromClientX(ev.clientX)
  })
  const endScrub = () => {
    isScrubbing = false
  }
  scrubberTrack.addEventListener('pointerup', endScrub)
  scrubberTrack.addEventListener('pointercancel', endScrub)

  // Right Inspector Tabs
  itabReview.onclick = () => switchRightTab('review')
  itabQc.onclick = () => switchRightTab('qc')
  itabMemory.onclick = () => switchRightTab('memory')

  // Verdict Segmented Buttons
  document.querySelectorAll<HTMLButtonElement>('.verdict-btn').forEach((btn) => {
    btn.onclick = () => {
      const item = getActiveItem()
      if (!item) return
      const targetV = (btn.dataset.verdict || '') as Verdict
      const curV = resolveItemDecision(item, state.decisions).record.verdict || ''
      const nextV: Verdict = curV === targetV ? '' : targetV
      void enqueueDecisionUpdate(
        item,
        () => ({ verdict: nextV }),
        nextV ? `判定已更新：${nextV}` : '已撤销为待审'
      )
    }
  })

  // Timeline Marker Composer
  btnAddMarker.onclick = submitTimelineMarker
  markerTextInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault()
      submitTimelineMarker()
    }
  })

  // Debounced Autosave Note
  noteTextarea.addEventListener('input', () => {
    setSaveState('saving', '待保存…')
    if (noteDebounceTimer !== undefined) window.clearTimeout(noteDebounceTimer)
    noteDebounceTimer = window.setTimeout(() => {
      noteDebounceTimer = undefined
      flushPendingNote()
    }, NOTE_DEBOUNCE_MS)
  })
  noteTextarea.addEventListener('blur', () => {
    if (noteDebounceTimer !== undefined) {
      window.clearTimeout(noteDebounceTimer)
      noteDebounceTimer = undefined
    }
    flushPendingNote()
  })

  // Memory Tab Raw & Copy
  btnToggleRawMem.onclick = () => {
    rawMemoryPre.hidden = !rawMemoryPre.hidden
  }
  btnCopyMem.onclick = () => void copyText(state.negativeMemoryMd, '已复制 NEGATIVE_MEMORY.md')
  btnToggleRawProp.onclick = () => {
    rawProposalsPre.hidden = !rawProposalsPre.hidden
  }
  btnCopyAllProps.onclick = () => {
    const pending = (state.memory?.proposals || []).filter((p) => p.status === 'pending')
    if (pending.length === 0) {
      showToast('当前没有待处理的 Skill 迭代提案')
      return
    }
    const blocks = pending
      .map(
        (pr, idx) =>
          `### 提案 ${idx + 1}：${pr.skill} ← ${pr.tagLabel}（${pr.priority}，${pr.count}次）\n- 文件：${pr.skillPath}\n- 规则：${pr.avoidRule}\n- 动作：${pr.patchSuggestion}`
      )
      .join('\n\n')
    const full = [
      `请阅读审片台最新生成的避坑记忆库（${state.paths.negativeMemoryMd || 'NEGATIVE_MEMORY.md'}）和以下 ${pending.length} 条待确认 Skill 迭代提案：`,
      '',
      blocks,
      '',
      '请先列出你准备改动的 SKILL.md 文件清单与具体增量，等我确认后再落盘，并跑独立 QC 检查。'
    ].join('\n')
    void copyText(full, `已复制全部 ${pending.length} 条待处理提案给 AI`)
  }

  // Global Studio Keyboard Shortcuts
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return
    const target = ev.target as HTMLElement | null
    const typing =
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)

    if (ev.key === 'Escape') {
      closeCompareTreePopover()
      closeStudioUrlPopover()
      closeBinDrawer()
      if (typing && target) target.blur()
      return
    }
    if (typing || !state.online) return

    const lower = ev.key.toLowerCase()
    if (ev.code === 'Space') {
      ev.preventDefault()
      togglePlayPause()
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault()
      stepFrame(-1)
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault()
      stepFrame(1)
    } else if (lower === 'g' || lower === 'f' || lower === 'r') {
      ev.preventDefault()
      const item = getActiveItem()
      if (!item) return
      const nextV: Verdict = lower === 'g' ? 'Go' : lower === 'f' ? 'Fix' : 'Reject'
      void enqueueDecisionUpdate(item, () => ({ verdict: nextV }), `快捷键判定：${nextV}`)
    } else if (lower === 'j') {
      ev.preventDefault()
      stepAssetSelection(1)
    } else if (lower === 'k') {
      ev.preventDefault()
      stepAssetSelection(-1)
    } else if (lower === 'm') {
      ev.preventDefault()
      captureCurrentSecondIntoComposer(true)
    } else if (lower === 's') {
      ev.preventDefault()
      btnSafeZone.click()
    } else if (lower === 'h') {
      ev.preventDefault()
      toggleHookLoop()
    } else if (lower === 'c') {
      ev.preventDefault()
      setMode(state.mode === 'single' ? 'compare' : 'single')
    } else if (lower === '1' || lower === '0') {
      setZoom(1)
    } else if (lower === '2') {
      setZoom(2)
    } else if (lower === '4') {
      setZoom(4)
    }
  })

  // Keep Safe-Zone reticle calibrated on viewport resize
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      layoutAllSafeZones()
      applyLoupeTransform()
      if (state.compareTreeOpen) positionCompareTreePopover()
      if (state.urlPopoverOpen) positionStudioUrlPopover()
    })
    ro.observe(stageViewport)
  } else {
    window.addEventListener('resize', () => {
      layoutAllSafeZones()
      applyLoupeTransform()
      if (state.compareTreeOpen) positionCompareTreePopover()
      if (state.urlPopoverOpen) positionStudioUrlPopover()
    })
  }

  orca.settings.onDidChange(({ key }) => {
    if (key === 'studioUrl' && Date.now() >= suppressUrlReloadUntil) {
      void loadStudio(true)
    }
  })
  orca.storage.onDidChange(({ key }) => {
    if (key === STUDIO_URL_STORAGE_OVERRIDE_KEY && Date.now() >= suppressUrlReloadUntil) {
      void loadStudio(true)
    }
  })

  window.addEventListener('beforeunload', () => {
    clearMediaCache()
  })
}

async function init(): Promise<void> {
  hydrateStaticChrome()
  bindEvents()

  try {
    const saved = await orca.storage.get(REVIEWER_STORAGE_KEY)
    if (typeof saved === 'string') {
      state.reviewer = saved
      reviewerInput.value = saved
    }
  } catch {
    // Ignore storage read failure
  }

  await loadStudio(false)
}

void init()
