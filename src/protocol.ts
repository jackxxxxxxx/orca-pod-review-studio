export type Verdict = '' | 'Go' | 'Fix' | 'Reject'
export type AssetPlatform = 'Meta' | 'TikTok' | 'Competitor' | 'Static' | 'Other'
export type SafeZonePreset = 'off' | 'tiktok' | 'meta'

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
  error?: string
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
