import type {
  AssetPlatform,
  DecisionRecord,
  DedupStats,
  DefectCatalogItem,
  ManifestSummary,
  QcDeliverableRow,
  QcReportSummary,
  ReviewItem,
  SafeZonePreset,
  Verdict
} from './protocol'

export type FilterPill = 'ALL' | 'Pending' | 'Go' | 'Fix' | 'Reject' | 'video' | 'image'

export interface CompareTreeGroup {
  key: string
  sku: string
  isCompetitorGroup: boolean
  isActiveSku: boolean
  uniqueCount: number
  removedCount: number
  items: ReviewItem[]
}

export interface AssetGroup {
  key: string
  label: string
  rawBatch: string
  order: number
  items: ReviewItem[]
}

export interface TimelineMarker {
  id: string
  timecode: string
  seconds: number
  text: string
  severity: 'Go' | 'Fix' | 'Reject' | 'Note'
  fromPrimary: boolean
}

export interface RectBox {
  left: number
  top: number
  width: number
  height: number
}

export interface SafeZoneRegion {
  id: string
  label: string
  detail: string
  leftPct: number
  topPct: number
  widthPct: number
  heightPct: number
  tone: 'danger' | 'warn'
}

export interface QuickIssuePreset {
  id: string
  label: string
  hint: string
  catalogTagIds: string[]
  noteSnippet: string
  group: string
}

export const QUICK_ISSUE_PRESETS: QuickIssuePreset[] = [
  {
    id: 'ai_slide',
    label: '真实感 / AI 滑行感',
    hint: '映射：手部/人脸畸变 + 动作卡顿/低帧感',
    catalogTagIds: ['hand_face_uncanny', 'motion_stutter'],
    noteSnippet: '画面存在AI滑行/失真感',
    group: '高频快捷问题'
  },
  {
    id: 'lip_voice',
    label: '口型 / 配音违和',
    hint: '映射：配音念稿感/语速怪',
    catalogTagIds: ['voice_robotic'],
    noteSnippet: '口型或配音自然度不足',
    group: '高频快捷问题'
  },
  {
    id: 'logic_glitch',
    label: '逻辑穿帮 / 跨镜不一致',
    hint: '映射：商品变形/穿帮 + 跨镜款式不连贯',
    catalogTagIds: ['product_deformation', 'sku_mismatch'],
    noteSnippet: '镜头逻辑或商品细节穿帮',
    group: '高频快捷问题'
  },
  {
    id: 'phone_flicker',
    label: '手机屏闪 / 假下单页',
    hint: '映射：动作卡顿/低帧感',
    catalogTagIds: ['motion_stutter'],
    noteSnippet: '模拟手机屏幕闪烁或非本店下单页',
    group: '高频快捷问题'
  },
  {
    id: 'safe_zone_block',
    label: '安全区遮挡 / 字幕压脸',
    hint: '映射：字幕遮挡/乱跳/错词',
    catalogTagIds: ['subtitle_overlap'],
    noteSnippet: '文字或UI落入TikTok/Meta安全区外或压脸',
    group: '高频快捷问题'
  },
  {
    id: 'price_copy_err',
    label: '价格 / 文案错拼',
    hint: '映射：价格/折扣与店面不符 + 文字乱码',
    catalogTagIds: ['price_promo_error', 'text_garbled'],
    noteSnippet: '价格、发货文案或球衣/车牌字样有误',
    group: '高频快捷问题'
  },
  {
    id: 'quality_warp',
    label: '画质模糊 / 局部变形',
    hint: '映射：商品变形/穿帮 + 非通电假发光',
    catalogTagIds: ['product_deformation', 'lighting_glow_fake'],
    noteSnippet: '局部画质糊、材质异常变形或反光穿帮',
    group: '高频快捷问题'
  }
]

const SKU_RE = /(?<![A-Z0-9])([A-Z]{2,6}\d{2,5})(?![A-Z0-9])/g
const SCOUT_DIR_SKU_RE = /^([A-Z]{2,6}\d{2,5})_SCOUT$/
const SPECIAL_DIR_SKU_RE = /专项[-_](?:POD[-_])?([A-Z]{2,6}\d{2,5})(?![A-Z0-9])/
const POD_DIR_SKU_RE = /^([A-Z]{2,6}\d{2,5})(?:[-_]\d{8}|[-_].*)?$/
const SKU_RANGE_RE = /(?<![A-Z0-9])([A-Z]{2,6})(\d{2,5})\s*[-_~]\s*(?:([A-Z]{2,6}))?(\d{2,5})(?![A-Z0-9])/g
const NON_SKU_PREFIXES = new Set([
  'COLL', 'SCP', 'IMG', 'VID', 'SHOT', 'CLIP', 'VER', 'REV', 'DAY',
  'FPS', 'MP', 'AAC', 'RGB', 'YUV', 'AV', 'AVC', 'HEVC', 'VP', 'PCM',
  'CRF', 'HDR', 'SDR', 'LUT', 'PHASE', 'TRACK', 'BATCH', 'ROUND',
  'DRAFT', 'FINAL', 'TEST', 'DEMO', 'META', 'TIKTOK', 'REELS',
  'SHORTS', 'CALLIE', 'UTF', 'SHA', 'MD', 'AD', 'ID', 'NO', 'EP', 'PT',
  'PART', 'SEC', 'MIN', 'PX', 'HD', 'UHD', 'FHD', 'QHD', 'COMP',
  'GLOBAL', 'UNKNOWN', 'PRO', 'MAX', 'PLUS', 'MINI', 'LITE', 'VFX',
  'SFX', 'BGM', 'VO', 'TTS', 'ASR', 'QC', 'RAW', 'REC', 'CAM', 'MOV',
  'MKV', 'WEBM', 'PNG', 'JPG', 'JPEG', 'WEBP', 'GIF', 'PDF', 'DOC',
  'CSV', 'JSON', 'XML', 'HTML', 'CSS', 'URL', 'API', 'HTTP', 'HTTPS',
  'IP', 'PORT', 'ISO', 'UTC', 'GMT'
])
const COMPETITOR_DIR_EXACT = new Set([
  'competitor_videos',
  'competitor_videos_for_review',
  'competitors',
  'competitor',
  'competitor_refs',
  'spy_videos',
  'scout_refs',
  'competitor_ads'
])
const SCOUT_SEGMENT_LOWER_RE = /^[a-z]{2,6}\d{2,5}_scout$/
const MARKER_LINE_RE = /^\[?(\d{1,2}:\d{2}(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?s)\]?\s*(?:[-–—:：|]\s*)?(.*)$/

function isValidSkuToken(token: string): boolean {
  const up = token.trim().toUpperCase()
  const m = /^([A-Z]{2,6})(\d{2,5})$/.exec(up)
  if (!m) return false
  return !NON_SKU_PREFIXES.has(m[1])
}

function isMultiSkuRangeSegment(segUpper: string): boolean {
  if (!segUpper) return false
  SKU_RANGE_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SKU_RANGE_RE.exec(segUpper)) !== null) {
    const [, p1, d1, p2, d2] = m
    if (!isValidSkuToken(p1 + d1)) continue
    if (p2) {
      if (isValidSkuToken(p2 + d2) && p1 + d1 !== p2 + d2) return true
    } else if (d1.length === d2.length && Number(d2) > Number(d1)) {
      return true
    }
  }
  SKU_RE.lastIndex = 0
  const distinct = new Set<string>()
  let sm: RegExpExecArray | null
  while ((sm = SKU_RE.exec(segUpper)) !== null) {
    if (isValidSkuToken(sm[1])) distinct.add(sm[1])
  }
  return distinct.size >= 2
}

function findSkuInFilename(filename: string | undefined): string | null {
  if (!filename) return null
  const up = filename.toUpperCase()
  SKU_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SKU_RE.exec(up)) !== null) {
    if (isValidSkuToken(m[1])) return m[1]
  }
  return null
}

function findSkuInDirSegment(seg: string | undefined): string | null {
  if (!seg) return null
  const up = seg.toUpperCase()
  if (isMultiSkuRangeSegment(up)) return null
  SKU_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = SKU_RE.exec(up)) !== null) {
    if (isValidSkuToken(m[1])) return m[1]
  }
  return null
}

function findSkuInStructuredDirs(pathStr: string | undefined): { sku: string | null; hitRange: boolean } {
  if (!pathStr) return { sku: null, hitRange: false }
  const up = pathStr.replace(/\\/g, '/').toUpperCase()
  const segments = up.split('/').slice(0, -1).filter(Boolean)
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]
    if (isMultiSkuRangeSegment(seg)) return { sku: null, hitRange: true }
    const mScout = SCOUT_DIR_SKU_RE.exec(seg)
    if (mScout && isValidSkuToken(mScout[1])) return { sku: mScout[1], hitRange: false }
    const mSpec = SPECIAL_DIR_SKU_RE.exec(seg)
    if (mSpec && isValidSkuToken(mSpec[1])) return { sku: mSpec[1], hitRange: false }
    if (i > 0 && segments[i - 1] === 'POD') {
      const mPod = POD_DIR_SKU_RE.exec(seg)
      if (mPod && isValidSkuToken(mPod[1])) return { sku: mPod[1], hitRange: false }
    }
  }
  return { sku: null, hitRange: false }
}

export function isImageMedia(item: Pick<ReviewItem, 'mediaType' | 'name' | 'absPath'>): boolean {
  if (item.mediaType === 'image') return true
  if (item.mediaType === 'video') return false
  return /\.(png|jpe?g|webp|gif|avif)$/i.test(item.name || item.absPath || '')
}

export function inferSku(item: Pick<ReviewItem, 'sku' | 'name' | 'relPath' | 'absPath'>): string {
  // Strictly trust explicit backend SKU (including explicit 'GLOBAL' to align with dedupStats.bySku)
  if (typeof item.sku === 'string' && item.sku.trim()) {
    const cleaned = item.sku.trim().toUpperCase()
    if (cleaned === 'GLOBAL') return 'GLOBAL'
    if (
      cleaned !== 'COMP' &&
      cleaned !== 'UNKNOWN' &&
      (isValidSkuToken(cleaned) || /^[A-Z0-9_-]{2,32}$/.test(cleaned))
    ) {
      const mPrefix = /^([A-Z]+)\d+$/.exec(cleaned)
      if (!mPrefix || !NON_SKU_PREFIXES.has(mPrefix[1])) {
        return cleaned
      }
    }
  }

  // 1. Filename valid single SKU token ALWAYS has highest priority over parent directories
  const nameHit = findSkuInFilename(item.name)
  if (nameHit) return nameHit

  // 2. Dedicated product folder conventions (<sku>_scout, 专项-POD-<sku>, pod/<sku>)
  for (const rawPath of [item.absPath, item.relPath]) {
    const { sku, hitRange } = findSkuInStructuredDirs(rawPath)
    if (sku) return sku
    if (hitRange) return 'GLOBAL'
  }

  // 3. Relative path parent directories only (never walk arbitrary OS/temp ancestor paths)
  if (item.relPath) {
    const dirs = item.relPath.replace(/\\/g, '/').split('/').slice(0, -1).filter(Boolean)
    for (let i = dirs.length - 1; i >= 0; i -= 1) {
      if (isMultiSkuRangeSegment(dirs[i].toUpperCase())) return 'GLOBAL'
      const hit = findSkuInDirSegment(dirs[i])
      if (hit) return hit
    }
  }

  return 'GLOBAL'
}

export function isCompetitorAsset(
  item: Pick<ReviewItem, 'platform' | 'isCompetitor' | 'name' | 'batch' | 'relPath' | 'mediaType' | 'absPath'>
): boolean {
  if (typeof item.isCompetitor === 'boolean') return item.isCompetitor
  if (item.platform === 'Competitor') return true
  if (item.platform) return false
  return inferPlatform(item) === 'Competitor'
}

export function inferPlatform(
  item: Pick<ReviewItem, 'platform' | 'isCompetitor' | 'name' | 'batch' | 'relPath' | 'mediaType' | 'absPath'>
): AssetPlatform {
  // Explicit backend isCompetitor boolean ALWAYS takes precedence over legacy platform
  if (item.isCompetitor === true) return 'Competitor'
  if (item.isCompetitor === false) {
    if (item.platform && item.platform !== 'Competitor') return item.platform
  } else if (item.platform) {
    return item.platform
  }
  const lowerBatch = (item.batch || '').trim().toLowerCase()
  const lowerName = (item.name || '').toLowerCase()
  if (item.isCompetitor === undefined) {
    const dirSegments = new Set<string>([lowerBatch])
    for (const rawPath of [item.relPath, item.absPath]) {
      if (!rawPath) continue
      const parts = rawPath.replace(/\\/g, '/').split('/').slice(0, -1)
      for (const p of parts) {
        const s = p.trim().toLowerCase()
        if (s) dirSegments.add(s)
      }
    }
    for (const seg of dirSegments) {
      if (COMPETITOR_DIR_EXACT.has(seg)) return 'Competitor'
    }
    const immediateParent = (item.absPath || item.relPath || '')
      .replace(/\\/g, '/')
      .split('/')
      .slice(-2, -1)[0]
      ?.trim()
      .toLowerCase()
    if (immediateParent && SCOUT_SEGMENT_LOWER_RE.test(immediateParent)) {
      return 'Competitor'
    }
  }
  if (isImageMedia(item) || lowerBatch.includes('static')) {
    return 'Static'
  }
  if (/-tk(?=\.)|_tk(?=\.)|tiktok/i.test(lowerName)) {
    return 'TikTok'
  }
  return 'Meta'
}

export function getDecisionWriteKey(
  item: ReviewItem | null | undefined,
  decisions: Record<string, DecisionRecord>
): string {
  if (!item) return ''
  if (hasDecisionData(decisions[item.relPath])) return item.relPath
  const resolved = resolveItemDecision(item, decisions)
  if (resolved.inherited && resolved.conflicts.length === 0 && resolved.sourceKey) {
    return resolved.sourceKey
  }
  return item.relPath
}

export interface ResolvedItemDecision {
  record: DecisionRecord
  sourceKey: string
  inherited: boolean
  conflicts: Array<{ key: string; record: DecisionRecord }>
}

function hasDecisionData(rec: DecisionRecord | undefined | null): rec is DecisionRecord {
  if (!rec) return false
  return Boolean(
    rec.verdict ||
      rec.note ||
      rec.timestampSec ||
      (Array.isArray(rec.tags) && rec.tags.length > 0)
  )
}

export function resolveItemDecision(
  item: ReviewItem | null | undefined,
  decisions: Record<string, DecisionRecord>
): ResolvedItemDecision {
  if (!item) {
    return { record: {}, sourceKey: '', inherited: false, conflicts: [] }
  }
  const candidateKeys: string[] = []
  const seen = new Set<string>()
  const pushKey = (k: string | null | undefined) => {
    if (k && !seen.has(k)) {
      seen.add(k)
      candidateKeys.push(k)
    }
  }
  pushKey(item.relPath)
  for (const k of item.legacyRelPaths || []) pushKey(k)
  for (const k of item.mergedRelPaths || []) pushKey(k)
  for (const k of item.mergedLegacyKeys || []) pushKey(k)
  if (item.decisionKey) pushKey(item.decisionKey)

  const matched: Array<{ key: string; record: DecisionRecord }> = []
  for (const k of candidateKeys) {
    const rec = decisions[k]
    if (hasDecisionData(rec)) {
      matched.push({ key: k, record: rec })
    }
  }

  let conflicts: Array<{ key: string; record: DecisionRecord }> = []
  if (matched.length > 1) {
    const sigs = new Set(
      matched.map((m) =>
        JSON.stringify([
          m.record.verdict || '',
          m.record.tags || [],
          m.record.timestampSec || '',
          m.record.note || ''
        ])
      )
    )
    if (sigs.size > 1) conflicts = matched
  } else if (Array.isArray(item.conflictingDecisions) && item.conflictingDecisions.length > 1) {
    conflicts = item.conflictingDecisions
  }

  const direct = decisions[item.relPath]
  if (hasDecisionData(direct)) {
    return { record: direct, sourceKey: item.relPath, inherited: false, conflicts }
  }
  if (item.decisionKey && hasDecisionData(decisions[item.decisionKey])) {
    return {
      record: decisions[item.decisionKey],
      sourceKey: item.decisionKey,
      inherited: item.decisionKey !== item.relPath,
      conflicts
    }
  }
  if (matched.length > 0) {
    return {
      record: matched[0].record,
      sourceKey: matched[0].key,
      inherited: matched[0].key !== item.relPath,
      conflicts
    }
  }
  if (item.inheritedDecision && hasDecisionData(item.inheritedDecision.record)) {
    return {
      record: item.inheritedDecision.record,
      sourceKey: item.inheritedDecision.sourceKey,
      inherited: true,
      conflicts
    }
  }
  return { record: {}, sourceKey: '', inherited: false, conflicts }
}

export function inferGroupMeta(batch: string): { label: string; order: number } {
  const b = (batch || 'default').trim()
  const lower = b.toLowerCase()
  if (lower.includes('phase3b') || lower.includes('final') || lower.includes('deliver')) {
    return { label: `自制成片 · ${b}`, order: 10 }
  }
  if (lower.includes('static') || lower.includes('h4') || lower.includes('anchor')) {
    return { label: `H4 静图 · ${b}`, order: 20 }
  }
  if (lower.includes('competitor') || lower.includes('scout') || lower.includes('ref')) {
    return { label: `竞品对标 · ${b}`, order: 30 }
  }
  return { label: b, order: 25 }
}

export function filterAndGroupAssets(
  items: ReviewItem[],
  decisions: Record<string, DecisionRecord>,
  filter: FilterPill,
  query: string
): AssetGroup[] {
  const q = query.trim().toLowerCase()
  const grouped = new Map<string, AssetGroup>()

  for (const item of items) {
    const dec = resolveItemDecision(item, decisions).record
    const verdict = (dec?.verdict || '') as Verdict
    const img = isImageMedia(item)

    if (filter === 'Pending' && verdict !== '') continue
    if (filter === 'Go' && verdict !== 'Go') continue
    if (filter === 'Fix' && verdict !== 'Fix') continue
    if (filter === 'Reject' && verdict !== 'Reject') continue
    if (filter === 'video' && img) continue
    if (filter === 'image' && !img) continue

    if (q) {
      const sku = inferSku(item).toLowerCase()
      const platform = inferPlatform(item).toLowerCase()
      const hay = `${item.name} ${item.batch} ${item.relPath} ${sku} ${platform} ${dec?.note || ''}`.toLowerCase()
      if (!hay.includes(q)) continue
    }

    const meta = inferGroupMeta(item.batch)
    let grp = grouped.get(item.batch)
    if (!grp) {
      grp = {
        key: item.batch,
        label: meta.label,
        rawBatch: item.batch,
        order: meta.order,
        items: []
      }
      grouped.set(item.batch, grp)
    }
    grp.items.push(item)
  }

  return Array.from(grouped.values()).sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order
    return a.rawBatch.localeCompare(b.rawBatch)
  })
}

export function formatTimecode(sec: number): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0)
  const mins = Math.floor(safe / 60)
  const rem = (safe - mins * 60).toFixed(1).padStart(4, '0')
  return `${String(mins).padStart(2, '0')}:${rem}`
}

export function parseTimecodeSec(raw: string | undefined | null): number | null {
  if (!raw || typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null
  const mmss = /^(\d{1,2}):(\d{2}(?:\.\d{1,2})?)$/.exec(s)
  if (mmss) {
    const mins = Number(mmss[1])
    const secs = Number(mmss[2])
    if (Number.isFinite(mins) && Number.isFinite(secs)) {
      return mins * 60 + secs
    }
    return null
  }
  const plain = /^(\d+(?:\.\d{1,2})?)s?$/i.exec(s)
  if (plain) {
    const secs = Number(plain[1])
    return Number.isFinite(secs) ? secs : null
  }
  return null
}

export function parseMarkersFromDecision(decision: DecisionRecord | undefined): TimelineMarker[] {
  if (!decision) return []
  const markers: TimelineMarker[] = []
  const seenKeys = new Set<string>()
  const severity: TimelineMarker['severity'] =
    decision.verdict === 'Go' || decision.verdict === 'Fix' || decision.verdict === 'Reject'
      ? decision.verdict
      : 'Note'

  const note = (decision.note || '').trim()
  if (note) {
    const lines = note.split(/\r?\n/)
    lines.forEach((rawLine, idx) => {
      const trimmed = rawLine.trim()
      if (!trimmed) return
      const m = MARKER_LINE_RE.exec(trimmed)
      if (!m) return
      const sec = parseTimecodeSec(m[1])
      if (sec === null) return
      const tc = formatTimecode(sec)
      const text = (m[2] || '').trim() || '时间点批注'
      const key = `${tc}|${text}`
      if (seenKeys.has(key)) return
      seenKeys.add(key)
      markers.push({
        id: `m-${idx}-${tc}`,
        timecode: tc,
        seconds: sec,
        text,
        severity,
        fromPrimary: false
      })
    })
  }

  const primarySec = parseTimecodeSec(decision.timestampSec)
  if (primarySec !== null) {
    const tc = formatTimecode(primarySec)
    const alreadyHasAtTime = markers.some((m) => Math.abs(m.seconds - primarySec) < 0.05)
    if (!alreadyHasAtTime) {
      const plainLines = note
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !MARKER_LINE_RE.test(l))
      markers.push({
        id: `primary-${tc}`,
        timecode: tc,
        seconds: primarySec,
        text: plainLines.join(' · ') || '已标记问题秒数',
        severity,
        fromPrimary: true
      })
    }
  }

  return markers.sort((a, b) => a.seconds - b.seconds)
}

export function upsertMarkerInNote(
  existingNote: string,
  timecodeRaw: string,
  commentText: string
): { note: string; timestampSec: string } {
  const sec = parseTimecodeSec(timecodeRaw)
  const normalizedTc = formatTimecode(sec ?? 0)
  const cleanComment = commentText.trim() || '时间点问题'
  const newLine = `[${normalizedTc}] ${cleanComment}`
  const existing = (existingNote || '').trim()
  if (!existing) {
    return { note: newLine, timestampSec: normalizedTc }
  }
  const lines = existing.split(/\r?\n/)
  const exactIdx = lines.findIndex((line) => line.trim() === newLine)
  if (exactIdx >= 0) {
    return { note: lines.join('\n'), timestampSec: normalizedTc }
  }
  const nextNote = `${existing}\n${newLine}`.slice(0, 1980)
  return { note: nextNote, timestampSec: normalizedTc }
}

export function removeMarkerFromNote(
  existingNote: string,
  existingTimestampSec: string,
  targetMarker: TimelineMarker
): { note: string; timestampSec: string } {
  const lines = (existingNote || '').split(/\r?\n/)
  let removedLine = false
  const kept = lines.filter((line) => {
    if (removedLine) return true
    const m = MARKER_LINE_RE.exec(line.trim())
    if (!m) return true
    const sec = parseTimecodeSec(m[1])
    if (sec === null) return true
    const tc = formatTimecode(sec)
    const txt = (m[2] || '').trim() || '时间点批注'
    if (tc === targetMarker.timecode && txt === targetMarker.text) {
      removedLine = true
      return false
    }
    return true
  })

  const nextNote = kept.join('\n').trim()
  const curPrimarySec = parseTimecodeSec(existingTimestampSec)
  const primaryMatchesRemoved =
    targetMarker.fromPrimary ||
    (curPrimarySec !== null && Math.abs(curPrimarySec - targetMarker.seconds) < 0.05)

  const remaining = parseMarkersFromDecision({
    note: nextNote,
    timestampSec: primaryMatchesRemoved ? '' : existingTimestampSec
  })
  let nextTc = existingTimestampSec || ''
  if (primaryMatchesRemoved) {
    nextTc = remaining.length > 0 ? remaining[remaining.length - 1].timecode : ''
  }
  return { note: nextNote, timestampSec: nextTc }
}

/**
 * Computes the exact pixel rectangle where a media frame of size (mediaW x mediaH)
 * renders inside a container (containerW x containerH) with `object-fit: contain`.
 */
export function computeContainedRect(
  containerW: number,
  containerH: number,
  mediaW: number,
  mediaH: number
): RectBox {
  if (containerW <= 0 || containerH <= 0 || mediaW <= 0 || mediaH <= 0) {
    return { left: 0, top: 0, width: Math.max(0, containerW), height: Math.max(0, containerH) }
  }
  const containerRatio = containerW / containerH
  const mediaRatio = mediaW / mediaH
  if (mediaRatio > containerRatio) {
    const width = containerW
    const height = containerW / mediaRatio
    return { left: 0, top: (containerH - height) / 2, width, height }
  }
  const height = containerH
  const width = containerH * mediaRatio
  return { left: (containerW - width) / 2, top: 0, width, height }
}

/**
 * Returns calibrated safe-zone danger overlays relative to a 1080x1920 9:16 frame.
 * TikTok hard thresholds from BKT241/POD QC spec:
 *  - Right engagement rail: x > 948 / 1080 (87.778% .. 100%)
 *  - Bottom caption/CTA chrome: y > 1480 / 1920 (77.083% .. 100%)
 *  - Top status/nav chrome reference: y < 150 / 1920 (0% .. 7.8125%)
 */
export function computeSafeZoneRects(preset: SafeZonePreset): SafeZoneRegion[] {
  if (preset === 'off') return []
  if (preset === 'tiktok') {
    const rightLeftPct = (948 / 1080) * 100
    const bottomTopPct = (1480 / 1920) * 100
    const topHeightPct = (150 / 1920) * 100
    return [
      {
        id: 'tk-top',
        label: 'TOP CHROME',
        detail: 'y < 150',
        leftPct: 0,
        topPct: 0,
        widthPct: 100,
        heightPct: topHeightPct,
        tone: 'warn'
      },
      {
        id: 'tk-right',
        label: 'TIKTOK 互动栏',
        detail: 'x > 948',
        leftPct: rightLeftPct,
        topPct: topHeightPct,
        widthPct: 100 - rightLeftPct,
        heightPct: bottomTopPct - topHeightPct,
        tone: 'danger'
      },
      {
        id: 'tk-bottom',
        label: 'TIKTOK 底部文案/按钮区',
        detail: 'y > 1480',
        leftPct: 0,
        topPct: bottomTopPct,
        widthPct: 100,
        heightPct: 100 - bottomTopPct,
        tone: 'danger'
      }
    ]
  }
  // Meta Reels 9:16 safe-zone guide (14% top, 20% bottom, right action margin x > 960)
  const metaRightLeftPct = (960 / 1080) * 100
  const metaTopPct = (210 / 1920) * 100
  const metaBottomTopPct = (1540 / 1920) * 100
  return [
    {
      id: 'meta-top',
      label: 'REELS 顶部栏',
      detail: 'y < 210',
      leftPct: 0,
      topPct: 0,
      widthPct: 100,
      heightPct: metaTopPct,
      tone: 'warn'
    },
    {
      id: 'meta-right',
      label: 'REELS 互动区',
      detail: 'x > 960',
      leftPct: metaRightLeftPct,
      topPct: metaTopPct,
      widthPct: 100 - metaRightLeftPct,
      heightPct: metaBottomTopPct - metaTopPct,
      tone: 'danger'
    },
    {
      id: 'meta-bottom',
      label: 'META 底部 CTA / 字幕区',
      detail: 'y > 1540',
      leftPct: 0,
      topPct: metaBottomTopPct,
      widthPct: 100,
      heightPct: 100 - metaBottomTopPct,
      tone: 'danger'
    }
  ]
}

export function clampZoom(zoom: number): 1 | 2 | 4 {
  if (zoom >= 3.5) return 4
  if (zoom >= 1.5) return 2
  return 1
}

export function clampPanOffset(
  panX: number,
  panY: number,
  zoom: number,
  stageW: number,
  stageH: number
): { x: number; y: number } {
  if (zoom <= 1) return { x: 0, y: 0 }
  const maxX = Math.max(0, ((zoom - 1) * stageW) / 2)
  const maxY = Math.max(0, ((zoom - 1) * stageH) / 2)
  return {
    x: Math.max(-maxX, Math.min(maxX, panX)),
    y: Math.max(-maxY, Math.min(maxY, panY))
  }
}

export function pickDefaultCompareLeft(items: ReviewItem[], activeItem: ReviewItem | null): ReviewItem | null {
  const videos = items.filter((it) => !isImageMedia(it))
  if (videos.length === 0) return null

  const activeSku = activeItem ? inferSku(activeItem) : ''
  const hasRealActiveSku = Boolean(activeSku && activeSku !== 'COMP' && activeSku !== 'GLOBAL')

  // 1. Prefer a competitor video belonging to the exact same SKU as the active B-slot item
  if (hasRealActiveSku) {
    const sameSkuPreferred = videos.find(
      (it) =>
        it.relPath !== activeItem?.relPath &&
        isCompetitorAsset(it) &&
        inferSku(it) === activeSku &&
        /v1_mogcustom_game_day/i.test(it.name)
    )
    if (sameSkuPreferred) return sameSkuPreferred

    const sameSkuComp = videos.find(
      (it) =>
        it.relPath !== activeItem?.relPath &&
        isCompetitorAsset(it) &&
        inferSku(it) === activeSku
    )
    if (sameSkuComp) return sameSkuComp
  }

  // 2. Fallback preferred competitor sample (v1_mogcustom_game_day)
  const preferred = videos.find(
    (it) =>
      it.relPath !== activeItem?.relPath &&
      isCompetitorAsset(it) &&
      /v1_mogcustom_game_day/i.test(it.name)
  )
  if (preferred) return preferred

  // 3. Any competitor video, then any other video
  const anyCompetitor = videos.find(
    (it) => it.relPath !== activeItem?.relPath && isCompetitorAsset(it)
  )
  if (anyCompetitor) return anyCompetitor
  const anyOther = videos.find((it) => it.relPath !== activeItem?.relPath)
  return anyOther || videos[0]
}

export function canSelectCompareLeft(
  candidateRelPath: string,
  rightRelPath: string | null | undefined
): boolean {
  if (!candidateRelPath) return false
  if (rightRelPath && candidateRelPath === rightRelPath) return false
  return true
}

export function buildCompareTreeGroups(
  items: ReviewItem[],
  activeSkuRaw: string | null | undefined,
  dedupStats?: DedupStats | null,
  searchQuery = ''
): CompareTreeGroup[] {
  const q = searchQuery.trim().toLowerCase()
  const activeSku = (activeSkuRaw || '').trim().toUpperCase()
  const hasActiveSku = Boolean(activeSku && activeSku !== 'COMP' && activeSku !== 'GLOBAL')
  const compBySku = new Map<string, ReviewItem[]>()
  const selfVideos: ReviewItem[] = []

  for (const item of items) {
    if (isImageMedia(item)) continue
    const sku = inferSku(item)
    const isComp = isCompetitorAsset(item)
    const merged = Array.isArray(item.mergedFiles) ? item.mergedFiles : []
    if (q) {
      const hay = `${sku} ${item.name} ${item.batch} ${merged.join(' ')}`.toLowerCase()
      if (!hay.includes(q)) continue
    }
    if (isComp) {
      let bucket = compBySku.get(sku)
      if (!bucket) {
        bucket = []
        compBySku.set(sku, bucket)
      }
      bucket.push(item)
    } else {
      selfVideos.push(item)
    }
  }

  const bySkuStats = dedupStats?.bySku || {}
  const groups: CompareTreeGroup[] = []

  for (const [sku, list] of compBySku.entries()) {
    const stat = bySkuStats[sku]
    const removedCount = !q && stat
      ? stat.removed
      : list.reduce((sum, it) => sum + Math.max(0, (Number(it.duplicateCount) || 1) - 1), 0)
    groups.push({
      key: sku,
      sku,
      isCompetitorGroup: true,
      isActiveSku: hasActiveSku && sku === activeSku,
      uniqueCount: list.length,
      removedCount,
      items: list
    })
  }

  groups.sort((a, b) => {
    if (a.isActiveSku !== b.isActiveSku) return a.isActiveSku ? -1 : 1
    const aGeneric = a.sku === 'GLOBAL' || a.sku === 'COMP'
    const bGeneric = b.sku === 'GLOBAL' || b.sku === 'COMP'
    if (aGeneric !== bGeneric) return aGeneric ? 1 : -1
    return a.sku.localeCompare(b.sku)
  })

  if (selfVideos.length > 0) {
    groups.push({
      key: '__SELF__',
      sku: '自制成片对比',
      isCompetitorGroup: false,
      isActiveSku: false,
      uniqueCount: selfVideos.length,
      removedCount: 0,
      items: selfVideos
    })
  }

  return groups
}

export function formatCompareTriggerLabel(item: ReviewItem | null | undefined): string {
  if (!item) return '选择对标/竞品视频…'
  const sku = inferSku(item)
  const plat = inferPlatform(item)
  const isComp = isCompetitorAsset(item)
  const hasRealSku = Boolean(sku && sku !== 'COMP' && sku !== 'GLOBAL')
  if (isComp) {
    return hasRealSku ? `[${sku} 竞品] ${item.name}` : `[竞品] ${item.name}`
  }
  return hasRealSku ? `[${sku} ${plat}] ${item.name}` : `[${plat}] ${item.name}`
}

export function computeSyncedTime(targetSec: number, durationSec: number): number {
  const safeTarget = Math.max(0, Number.isFinite(targetSec) ? targetSec : 0)
  if (!Number.isFinite(durationSec) || durationSec <= 0) return safeTarget
  return Math.min(safeTarget, Math.max(0, durationSec - 0.03))
}

export function resolveQuickPreset(
  preset: QuickIssuePreset,
  catalog: DefectCatalogItem[],
  currentTags: string[]
): string[] {
  const validIds = new Set(catalog.map((c) => c.id))
  const next = new Set(currentTags)
  for (const tid of preset.catalogTagIds) {
    if (validIds.has(tid)) {
      next.add(tid)
    }
  }
  return Array.from(next)
}

export function groupDefectCatalog(
  catalog: DefectCatalogItem[]
): Array<{ category: string; items: DefectCatalogItem[] }> {
  const order = ['画面物理', '商品还原', '音频口播', '文案字幕', '节奏创意', '其他']
  const buckets = new Map<string, DefectCatalogItem[]>()
  for (const item of catalog) {
    const cat = item.category?.trim() || '其他'
    let list = buckets.get(cat)
    if (!list) {
      list = []
      buckets.set(cat, list)
    }
    list.push(item)
  }
  return Array.from(buckets.entries())
    .map(([category, items]) => ({ category, items }))
    .sort((a, b) => {
      const ia = order.indexOf(a.category)
      const ib = order.indexOf(b.category)
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
    })
}

function stripMdDecorators(cell: string): string {
  return cell
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/<br\s*\/?>/gi, ' · ')
    .trim()
}

export function parseQcReportMarkdown(
  reportName: string,
  reportPath: string,
  markdown: string
): QcReportSummary {
  const lines = markdown.split(/\r?\n/)
  const titleLine = lines.find((l) => l.startsWith('# '))
  const title = titleLine ? titleLine.replace(/^#\s+/, '').trim() : reportName

  const headlineLine = lines.find((l) => l.startsWith('## 一、') || l.includes('终审裁决汇总'))
  const headlineVerdict = headlineLine ? stripMdDecorators(headlineLine.replace(/^#+\s*/, '')) : ''

  let openItemsCount: number | null = null
  const openMatch = /Open Items[^0-9\n]*?`?(\d+)`?\s*项/i.exec(markdown)
  if (openMatch) {
    openItemsCount = Number(openMatch[1])
  }

  const rows: QcDeliverableRow[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('|')) continue
    const cols = trimmed
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim())
    if (cols.length < 8) continue
    const fileCell = stripMdDecorators(cols[1])
    if (!/\.(mp4|png|jpe?g|webp)$/i.test(fileCell)) continue
    const shaMatch = /([a-f0-9]{64})/i.exec(cols[3])
    rows.push({
      filename: fileCell,
      channelOrType: stripMdDecorators(cols[2]),
      sha256: shaMatch ? shaMatch[1] : stripMdDecorators(cols[3]),
      track1: stripMdDecorators(cols[4]),
      track2: stripMdDecorators(cols[5]),
      track3: stripMdDecorators(cols[6]),
      verdict: stripMdDecorators(cols[7]),
      rationale: cols[8] ? stripMdDecorators(cols[8]) : '',
      reportName
    })
  }

  return {
    reportName,
    reportPath,
    title,
    headlineVerdict,
    openItemsCount,
    rows
  }
}

export interface ParsedManifestResult {
  summary: ManifestSummary
  byFilename: Record<
    string,
    {
      sha256?: string
      durationSec?: number
      width?: number
      height?: number
      fps?: string
      pixFmt?: string
      profile?: string
      colorSpace?: string
      channel?: string
      track?: string
      scp?: string
      sampleRate?: number
      channels?: number
      bitRate?: number
      aacMaxStep?: number
      aacMonoPk?: number
      aacClipped?: number
    }
  >
}

export function parseDeliveryManifest(
  manifestPath: string,
  rawJson: string
): ParsedManifestResult | null {
  try {
    const data = JSON.parse(rawJson) as Record<string, unknown>
    if (!data || typeof data !== 'object') return null
    const fixRound = (data.fixRound && typeof data.fixRound === 'object'
      ? (data.fixRound as Record<string, unknown>)
      : {}) as Record<string, unknown>
    const closedRaw = Array.isArray(fixRound.closedOpenItems) ? fixRound.closedOpenItems : []
    const closedOpenItems = closedRaw
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      .map((x) => ({
        id: String(x.id || ''),
        severity: String(x.severity || ''),
        action: String(x.action || ''),
        verification: String(x.verification || '')
      }))

    const guardrailsRaw =
      data.guardrails && typeof data.guardrails === 'object'
        ? (data.guardrails as Record<string, unknown>)
        : {}
    const guardrails: Record<string, string | boolean> = {}
    for (const [k, v] of Object.entries(guardrailsRaw)) {
      if (typeof v === 'boolean' || typeof v === 'string') {
        guardrails[k] = v
      }
    }

    const byFilename: ParsedManifestResult['byFilename'] = {}
    const deliverables = Array.isArray(data.deliverables) ? data.deliverables : []
    for (const d of deliverables) {
      if (!d || typeof d !== 'object') continue
      const rec = d as Record<string, unknown>
      const fn = typeof rec.filename === 'string' ? rec.filename : ''
      if (!fn) continue
      const vid = (rec.video && typeof rec.video === 'object' ? rec.video : {}) as Record<
        string,
        unknown
      >
      const aud = (rec.audio && typeof rec.audio === 'object' ? rec.audio : {}) as Record<
        string,
        unknown
      >
      const aac = (
        rec.aac_decoded_check && typeof rec.aac_decoded_check === 'object'
          ? rec.aac_decoded_check
          : {}
      ) as Record<string, unknown>
      byFilename[fn] = {
        sha256: typeof rec.sha256 === 'string' ? rec.sha256 : undefined,
        durationSec: typeof rec.duration_s === 'number' ? rec.duration_s : undefined,
        width: typeof vid.width === 'number' ? vid.width : undefined,
        height: typeof vid.height === 'number' ? vid.height : undefined,
        fps: typeof vid.fps === 'string' ? vid.fps : undefined,
        pixFmt: typeof vid.pix_fmt === 'string' ? vid.pix_fmt : undefined,
        profile: typeof vid.profile === 'string' ? vid.profile : undefined,
        colorSpace: typeof vid.color_space === 'string' ? vid.color_space : undefined,
        channel: typeof rec.channel === 'string' ? rec.channel : undefined,
        track: typeof rec.track === 'string' ? rec.track : undefined,
        scp: typeof rec.scp === 'string' ? rec.scp : undefined,
        sampleRate: typeof aud.sample_rate === 'number' ? aud.sample_rate : undefined,
        channels: typeof aud.channels === 'number' ? aud.channels : undefined,
        bitRate: typeof aud.bit_rate === 'number' ? aud.bit_rate : undefined,
        aacMaxStep:
          typeof aac.aac_decoded_max_step === 'number' ? aac.aac_decoded_max_step : undefined,
        aacMonoPk:
          typeof aac.aac_decoded_mono_pk === 'number' ? aac.aac_decoded_mono_pk : undefined,
        aacClipped:
          typeof aac.aac_decoded_clipped === 'number' ? aac.aac_decoded_clipped : undefined
      }
    }

    const h4List = Array.isArray(data.h4StaticsFrozen) ? data.h4StaticsFrozen : []
    for (const h of h4List) {
      if (!h || typeof h !== 'object') continue
      const rec = h as Record<string, unknown>
      const rawPath = typeof rec.path === 'string' ? rec.path : ''
      const fn = rawPath.split('/').pop() || (typeof rec.id === 'string' ? `${rec.id}.png` : '')
      if (!fn) continue
      byFilename[fn] = {
        sha256: typeof rec.sha256 === 'string' ? rec.sha256 : undefined,
        width: typeof rec.width === 'number' ? rec.width : undefined,
        height: typeof rec.height === 'number' ? rec.height : undefined,
        channel: 'static'
      }
    }

    return {
      summary: {
        manifestPath,
        sku: String(data.sku || ''),
        productName: String(data.productName || ''),
        stage: String(data.stage || ''),
        status: String(data.status || ''),
        generatedAt: String(data.generatedAt || ''),
        fixRoundId: String(fixRound.roundId || ''),
        bossReviewFeedback: String(fixRound.bossReviewFeedback || ''),
        closedOpenItems,
        guardrails
      },
      byFilename
    }
  } catch {
    return null
  }
}
