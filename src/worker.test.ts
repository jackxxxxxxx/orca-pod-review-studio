import * as childProcess from 'node:child_process'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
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
  inferPlatform,
  inferSku,
  isCompetitorAsset,
  parseDeliveryManifest,
  parseMarkersFromDecision,
  parseQcReportMarkdown,
  parseTimecodeSec,
  pickDefaultCompareLeft,
  removeMarkerFromNote,
  resolveItemDecision,
  resolveQuickPreset,
  upsertMarkerInNote
} from './studio-logic'
import {
  BlobUrlSlotTracker,
  MediaLoadAbortedError,
  MediaLruCache,
  fetchMediaChunksParallel,
  mediaCacheKey,
  pickNextPrefetchVideos,
  runSharedLeasedBlobLoad,
  type DedupStats,
  type DefectCatalogItem,
  type MediaCacheEntry,
  type ReviewItem,
  type ReviewMediaChunkInput,
  type ReviewMediaChunkResponse,
  type SharedInflightRecord
} from './protocol'
import * as workerModule from './worker'

let server: http.Server | undefined
let spawnedProcs: childProcess.ChildProcess[] = []
let tmpDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function startMockStudio(options: {
  useStateEndpointOnly?: boolean
  items?: Array<Record<string, unknown>>
} = {}): Promise<{ url: string; decisions: Record<string, unknown> }> {
  return new Promise((resolve) => {
    const decisions: Record<string, unknown> = {}
    const sampleBytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', 'utf8')
    const items = options.items ?? [
      {
        name: 'BKT241-EN-V8-SCP3575V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/BKT241-EN-V8-SCP3575V1.mp4',
        absPath: '/tmp/BKT241-EN-V8-SCP3575V1.mp4',
        sizeMB: 23.63,
        shaShort: 'c00bce2283',
        qcVerdict: 'Go'
      },
      {
        name: 'BKT241-EN-IMG-01.png',
        batch: 'h4_statics',
        relPath: 'h4_statics/BKT241-EN-IMG-01.png',
        absPath: '/tmp/BKT241-EN-IMG-01.png',
        sizeMB: 2.7,
        mediaType: 'image'
      }
    ]

    const statePayload = () =>
      JSON.stringify({
        items,
        decisions,
        defectCatalog: [
          {
            id: 'hand_face_uncanny',
            label: '手部/人脸畸变或AI塑料感',
            category: '画面物理',
            severity: 'P0',
            avoid_prompt: '规避近景手指特写'
          },
          {
            id: 'motion_stutter',
            label: '动作卡顿/倒放/低帧感',
            category: '画面物理',
            severity: 'P0',
            avoid_prompt: '确保有效运动变化率 >= 24/s'
          },
          {
            id: 'subtitle_overlap',
            label: '字幕遮挡/乱跳/错词',
            category: '文案字幕',
            severity: 'P1',
            avoid_prompt: '锁定中下安全区'
          }
        ],
        memory: {
          summary: {
            activeAvoidRulesCount: 1,
            pendingProposalsCount: 1,
            highPriorityPendingCount: 1,
            taggedNegativeCount: 1,
            negativeCount: 1,
            untaggedNegativeCount: 0,
            goCount: 1,
            totalReviewed: 2
          },
          activeAvoidRules: [],
          proposals: []
        },
        paths: { negativeMemoryMd: '/tmp/NEGATIVE_MEMORY.md' }
      })

    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')

      if (req.method === 'GET' && reqUrl.pathname === '/api/items') {
        if (options.useStateEndpointOnly) {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(statePayload())
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(statePayload())
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/memory') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            analysis: {
              summary: {
                activeAvoidRulesCount: 1,
                pendingProposalsCount: 1,
                highPriorityPendingCount: 1,
                taggedNegativeCount: 1,
                negativeCount: 1,
                untaggedNegativeCount: 0,
                goCount: 1,
                totalReviewed: 2
              },
              activeAvoidRules: [],
              proposals: []
            },
            negativeMemoryMd: '# NEGATIVE_MEMORY',
            skillProposalsMd: '# PROPOSALS',
            paths: { negativeMemoryMd: '/tmp/NEGATIVE_MEMORY.md' }
          })
        )
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/decision') {
        const chunks: Uint8Array[] = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            relPath: string
            verdict: string
            note: string
          }
          decisions[payload.relPath] = payload
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              ok: true,
              relPath: payload.relPath,
              record: payload,
              memory: null,
              paths: {}
            })
          )
        })
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/proposal-status') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            memory: null,
            negativeMemoryMd: '# UPDATED',
            skillProposalsMd: '# UPDATED_PROPOSALS',
            paths: {}
          })
        )
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/export-md') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            path: '/tmp/REVIEW_DECISIONS.md',
            paths: { negativeMemoryMd: '/tmp/NEGATIVE_MEMORY.md' }
          })
        )
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/media') {
        const pParam = reqUrl.searchParams.get('p') || ''
        if (!pParam.includes('BKT241-EN-V8')) {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const range = req.headers.range || ''
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(range))
        if (m) {
          const start = Number(m[1])
          const end = Math.min(Number(m[2]), sampleBytes.length - 1)
          const slice = sampleBytes.subarray(start, end + 1)
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${start}-${end}/${sampleBytes.length}`,
            'Content-Length': slice.length
          })
          res.end(slice)
          return
        }
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': sampleBytes.length
        })
        res.end(sampleBytes)
        return
      }

      res.writeHead(404)
      res.end('Not found')
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({ url: `http://127.0.0.1:${port}`, decisions })
    })
  })
}

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const proc = spawnedProcs.pop()!
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL')
          } catch {
            // ignore
          }
          resolve()
        }, 1500)
        proc.on('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
  if (server) {
    const s = server
    server = undefined
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup error
    }
  }
})

test('proxies online health, loadAll, decision save, proposal status, export, and chunked media', async () => {
  const studio = await startMockStudio()
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const health = await worker.request('review.health')
  assert.equal(health.online, true)
  assert.equal(health.itemCount, 2)

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    assert.equal(loaded.items.length, 2)
    assert.equal(loaded.negativeMemoryMd, '# NEGATIVE_MEMORY')
  }

  const saved = await worker.request('review.decision', {
    relPath: 'phase3b_final/BKT241-EN-V8-SCP3575V1.mp4',
    verdict: 'Go',
    tags: [],
    timestampSec: '00:02.4',
    note: '[00:02.4] 画质与口播流畅',
    batch: 'phase3b_final',
    reviewer: 'Jack',
    updatedAt: '2026-12-21T00:00:00.000Z'
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.record?.verdict, 'Go')

  const propRes = await worker.request('review.proposalStatus', {
    id: 'prop-1',
    status: 'adopted'
  })
  assert.equal(propRes.ok, true)

  const exportRes = await worker.request('review.exportMd')
  assert.equal(exportRes.ok, true)

  const chunk = await worker.request('review.mediaChunk', {
    absPath: '/tmp/BKT241-EN-V8-SCP3575V1.mp4',
    offset: 0,
    length: 4096
  })
  assert.equal(chunk.ok, true)
  assert.equal(chunk.done, true)
  assert.equal(chunk.contentType, 'video/mp4')
  assert.equal(
    Buffer.from(chunk.base64 || '', 'base64').toString('utf8'),
    '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('falls back cleanly to /api/state when /api/items returns 404', async () => {
  const studio = await startMockStudio({ useStateEndpointOnly: true })
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const health = await worker.request('review.health')
  assert.equal(health.online, true)
  assert.equal(health.itemCount, 2)

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    assert.equal(loaded.items.length, 2)
  }

  await worker.deactivate()
})

test('discovers sibling h4_statics and competitor videos, parses MANIFEST & QC reports, and serves local allowlisted chunks', async () => {
  const ws = makeTempDir('pod-review-ws-')
  const phase3b = path.join(ws, 'outputs', 'phase3b_final')
  const h4Dir = path.join(ws, 'outputs', 'anchors_v1', 'h4_statics')
  const compDir = path.join(ws, 'scratch', 'competitor_videos_for_review')
  const rawCompDir = path.join(ws, 'scratch', 'scout_refs', '_raw', 'media')

  fs.mkdirSync(phase3b, { recursive: true })
  fs.mkdirSync(h4Dir, { recursive: true })
  fs.mkdirSync(compDir, { recursive: true })
  fs.mkdirSync(rawCompDir, { recursive: true })

  const mainMp4 = path.join(phase3b, 'BKT241-EN-V8-SCP3575V1-TK.mp4')
  fs.writeFileSync(mainMp4, 'FAKE_MP4_MAIN')

  const staticPng = path.join(h4Dir, 'BKT241-EN-IMG-01.png')
  fs.writeFileSync(staticPng, 'FAKE_PNG_DATA_12345')

  const rawCompMp4 = path.join(rawCompDir, 'v1_mogcustom_game_day.mp4')
  fs.writeFileSync(rawCompMp4, 'COMPETITOR_VIDEO_BYTES')
  const compSymlink = path.join(compDir, 'v1_mogcustom_game_day.mp4')
  fs.symlinkSync(rawCompMp4, compSymlink)

  fs.writeFileSync(
    path.join(phase3b, 'MANIFEST_3B_DELIVERY.json'),
    JSON.stringify({
      sku: 'BKT241',
      productName: 'Pet Football Blanket',
      stage: '3B-FIX-R2',
      status: 'READY_FOR_QC',
      generatedAt: '2026-12-21T01:31:00+08:00',
      fixRound: {
        roundId: 'BKT241-V3-R2',
        bossReviewFeedback: '模拟手机屏幕里闪烁',
        closedOpenItems: [
          { id: 'BOSS-R2', severity: 'P0', action: 'Pure Remotion order shot', verification: '4/4 PASS' }
        ]
      },
      guardrails: { pureRemotionCtaOnly: true, zeroTalkingLips: true },
      deliverables: [
        {
          filename: 'BKT241-EN-V8-SCP3575V1-TK.mp4',
          channel: 'tiktok',
          track: 'V8',
          scp: 'SCP3575V1',
          sha256: '4a7d40fe0f07588453a40c07adcce9e0badf09dd29de2bec4aab73180a4884a0',
          duration_s: 19.1,
          video: { width: 1080, height: 1920, fps: '30/1', pix_fmt: 'yuv420p', profile: 'High' },
          audio: { sample_rate: 48000, channels: 2, bit_rate: 193287 },
          aac_decoded_check: { aac_decoded_max_step: 0.102, aac_decoded_clipped: 0 }
        }
      ],
      h4StaticsFrozen: [
        {
          id: 'BKT241-EN-IMG-01',
          path: staticPng,
          width: 1080,
          height: 1350,
          sha256: '0d6451f12d7d23fb6873535e5492ee31a02fc13c1c63ab4c2dd0cff2b0343f43'
        }
      ]
    })
  )

  fs.writeFileSync(
    path.join(phase3b, 'QC_V3_R2_FINAL_REVIEW.md'),
    [
      '# BKT241-V3 · QC-R2 终审报告',
      '## 一、终审裁决汇总表（6/6：6 Go / 0 Hold）',
      '| # | 交付件文件名 | 类型 / 通道 | SHA-256 | 轨 1 | 轨 2 | 轨 3 | 最终裁决 | 核心依据 |',
      '| :-: | :--- | :--- | :--- | :-: | :-: | :-: | :-: | :--- |',
      '| 1 | `BKT241-EN-V8-SCP3575V1-TK.mp4` | 9:16 TikTok | `4a7d40fe0f07588453a40c07adcce9e0badf09dd29de2bec4aab73180a4884a0` | **PASS** | **PASS** | **PASS** | **✅ Go** | 全帧安全区通过 |',
      '> 当前未关闭 Open Items 数量：`0` 项。'
    ].join('\n')
  )

  const studio = await startMockStudio({
    items: [
      {
        name: 'BKT241-EN-V8-SCP3575V1-TK.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/BKT241-EN-V8-SCP3575V1-TK.mp4',
        absPath: mainMp4,
        sizeMB: 23.66,
        shaShort: '4a7d40fe0f',
        qcVerdict: null
      }
    ]
  })
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    assert.equal(loaded.items.length, 3)
    const v8 = loaded.items.find((x) => x.name === 'BKT241-EN-V8-SCP3575V1-TK.mp4')!
    const img = loaded.items.find((x) => x.name === 'BKT241-EN-IMG-01.png')!
    const comp = loaded.items.find((x) => x.name === 'v1_mogcustom_game_day.mp4')!

    assert.equal(v8.platform, 'TikTok')
    assert.equal(v8.video?.width, 1080)
    assert.equal(v8.video?.durationSec, 19.1)
    assert.equal(v8.qcVerdict, 'Go')
    assert.equal(img.mediaType, 'image')
    assert.equal(img.video?.height, 1350)
    assert.equal(comp.platform, 'Competitor')

    const intel = loaded.batchIntel['phase3b_final']
    assert.ok(intel?.manifest)
    assert.equal(intel.manifest?.stage, '3B-FIX-R2')
    assert.equal(intel.qcReports.length, 1)
    assert.equal(intel.qcReports[0].openItemsCount, 0)

    // Local allowlisted chunk read fallback when 8765 /media returns 404 for sibling competitor symlink
    const compChunk = await worker.request('review.mediaChunk', {
      absPath: comp.absPath,
      offset: 0,
      length: 4096
    })
    assert.equal(compChunk.ok, true)
    assert.equal(compChunk.contentType, 'video/mp4')
    assert.equal(
      Buffer.from(compChunk.base64 || '', 'base64').toString('utf8'),
      'COMPETITOR_VIDEO_BYTES'
    )

    // Local allowlisted chunk read for sibling H4 PNG
    const imgChunk = await worker.request('review.mediaChunk', {
      absPath: img.absPath,
      offset: 0,
      length: 4096
    })
    assert.equal(imgChunk.ok, true)
    assert.equal(imgChunk.contentType, 'image/png')
    assert.equal(
      Buffer.from(imgChunk.base64 || '', 'base64').toString('utf8'),
      'FAKE_PNG_DATA_12345'
    )

    // Batch intel RPC works for allowlisted dir and rejects arbitrary dirs
    const batchIntelOk = await worker.request('review.batchIntel', { absPath: mainMp4 })
    assert.equal(batchIntelOk.ok, true)
    assert.equal(batchIntelOk.intel?.manifest?.sku, 'BKT241')

    const batchIntelBlocked = await worker.request('review.batchIntel', { absPath: '/etc/passwd' })
    assert.equal(batchIntelBlocked.ok, false)
  }

  await worker.deactivate()
})

test('returns clean offline payload when local Review Studio is unreachable', async () => {
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: 'http://127.0.0.1:1' }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, false)
  if (!loaded.online) {
    assert.ok(loaded.error.length > 0)
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('safe-zone coordinates match TikTok x>948 and y>1480 calibration and contained aspect rect', () => {
  const rect = computeContainedRect(1000, 800, 1080, 1920)
  assert.equal(rect.height, 800)
  assert.equal(rect.width, 450)
  assert.equal(rect.left, 275)
  assert.equal(rect.top, 0)

  assert.deepEqual(computeSafeZoneRects('off'), [])

  const tk = computeSafeZoneRects('tiktok')
  const rightRail = tk.find((r) => r.id === 'tk-right')!
  const bottomZone = tk.find((r) => r.id === 'tk-bottom')!
  assert.ok(Math.abs(rightRail.leftPct - (948 / 1080) * 100) < 0.001)
  assert.ok(Math.abs(bottomZone.topPct - (1480 / 1920) * 100) < 0.001)

  const meta = computeSafeZoneRects('meta')
  assert.equal(meta.length, 3)
})

test('timeline marker parsing, upsert, and removal stay 100% compatible with 8765 timestampSec and note', () => {
  assert.equal(formatTimecode(15.04), '00:15.0')
  assert.equal(parseTimecodeSec('00:02.4'), 2.4)
  assert.equal(parseTimecodeSec('15.0s'), 15)
  assert.equal(parseTimecodeSec('invalid'), null)

  // Legacy 8765 decision with single timestampSec + freeform note -> shows as 1 pin
  const legacyMarkers = parseMarkersFromDecision({
    verdict: 'Fix',
    timestampSec: '00:15.0',
    note: '模拟手机屏幕里闪烁。'
  })
  assert.equal(legacyMarkers.length, 1)
  assert.equal(legacyMarkers[0].seconds, 15)
  assert.equal(legacyMarkers[0].fromPrimary, true)

  // Upsert two Frame.io timestamped comments
  const step1 = upsertMarkerInNote('', '00:02.4', '手部轻抖')
  assert.equal(step1.timestampSec, '00:02.4')
  const step2 = upsertMarkerInNote(step1.note, '00:15.0', '手机屏闪')
  assert.equal(step2.timestampSec, '00:15.0')

  const parsed = parseMarkersFromDecision({
    verdict: 'Fix',
    timestampSec: step2.timestampSec,
    note: step2.note
  })
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].timecode, '00:02.4')
  assert.equal(parsed[1].timecode, '00:15.0')

  // Remove the latest marker -> primary timestampSec falls back to remaining marker
  const afterRemove = removeMarkerFromNote(step2.note, step2.timestampSec, parsed[1])
  assert.equal(afterRemove.timestampSec, '00:02.4')
  assert.equal(afterRemove.note, '[00:02.4] 手部轻抖')
})

test('compare mode selects default competitor video, syncs timecodes, and clamps loupe zoom/pan', () => {
  const items: ReviewItem[] = [
    {
      name: 'BKT241-EN-V8-SCP3575V1.mp4',
      batch: 'phase3b_final',
      relPath: 'phase3b_final/BKT241-EN-V8-SCP3575V1.mp4',
      absPath: '/a/BKT241-EN-V8-SCP3575V1.mp4',
      sizeMB: 23.6
    },
    {
      name: 'BKT241-EN-IMG-01.png',
      batch: 'h4_statics',
      relPath: 'h4_statics/BKT241-EN-IMG-01.png',
      absPath: '/a/BKT241-EN-IMG-01.png',
      sizeMB: 2.7,
      mediaType: 'image'
    },
    {
      name: 'v1_mogcustom_game_day.mp4',
      batch: 'competitor_videos_for_review',
      relPath: 'competitor_videos_for_review/v1_mogcustom_game_day.mp4',
      absPath: '/a/v1_mogcustom_game_day.mp4',
      sizeMB: 8.2
    }
  ]

  const left = pickDefaultCompareLeft(items, items[0])
  assert.equal(left?.name, 'v1_mogcustom_game_day.mp4')
  assert.equal(computeSyncedTime(25, 19.1), 19.07)
  assert.equal(computeSyncedTime(-2, 19.1), 0)

  assert.equal(clampZoom(1), 1)
  assert.equal(clampZoom(2), 2)
  assert.equal(clampZoom(4), 4)
  assert.deepEqual(clampPanOffset(500, -500, 1, 400, 600), { x: 0, y: 0 })
  assert.deepEqual(clampPanOffset(500, -500, 2, 400, 600), { x: 200, y: -300 })

  // Grouping, filtering, and quick preset tag mapping
  assert.equal(inferSku(items[0]), 'BKT241')
  assert.equal(inferPlatform(items[0]), 'Meta')
  assert.equal(inferPlatform(items[2]), 'Competitor')

  const groups = filterAndGroupAssets(items, {}, 'ALL', '')
  assert.deepEqual(
    groups.map((g) => g.rawBatch),
    ['phase3b_final', 'h4_statics', 'competitor_videos_for_review']
  )

  const onlyImages = filterAndGroupAssets(items, {}, 'image', '')
  assert.equal(onlyImages.length, 1)
  assert.equal(onlyImages[0].items[0].name, 'BKT241-EN-IMG-01.png')

  const catalog: DefectCatalogItem[] = [
    { id: 'motion_stutter', label: '动作卡顿', severity: 'P0' },
    { id: 'subtitle_overlap', label: '字幕遮挡', severity: 'P1' }
  ]
  const phonePreset = QUICK_ISSUE_PRESETS.find((p) => p.id === 'phone_flicker')!
  assert.deepEqual(resolveQuickPreset(phonePreset, catalog, []), ['motion_stutter'])

  // Manifest & QC markdown parser sanity
  const qcParsed = parseQcReportMarkdown('QC_V3.md', '/tmp/QC_V3.md', '# Title\nOpen Items: 0 项')
  assert.equal(qcParsed.title, 'Title')
  assert.equal(qcParsed.openItemsCount, 0)
  assert.equal(parseDeliveryManifest('/tmp/bad.json', '{broken'), null)
})

test('infers accurate SKUs from scout folders, builds product-grouped compare tree, and pins active B-slot SKU', () => {
  assert.equal(
    inferSku({
      name: 'callie_1021526360789297.mp4',
      relPath: 'competitor_videos/callie_1021526360789297.mp4',
      absPath: '/tmp/chat-scratch/lug181_scout/competitor_videos/callie_1021526360789297.mp4'
    }),
    'LUG181'
  )
  assert.equal(
    inferSku({
      name: 'Callie_Forever_1058675143864448_coll60.mp4',
      relPath: 'competitor_videos/Callie_Forever_1058675143864448_coll60.mp4',
      absPath: '/tmp/chat-scratch/lmp179_scout/competitor_videos/Callie_Forever_1058675143864448_coll60.mp4'
    }),
    'LMP179'
  )
  assert.equal(
    inferSku({
      name: '01_Callie_Keepsakes_2211776856363352_coll22.mp4',
      relPath: 'competitor_videos/01_Callie_Keepsakes_2211776856363352_coll22.mp4',
      absPath: '/tmp/chat-scratch/nck77_scout/competitor_videos/01_Callie_Keepsakes_2211776856363352_coll22.mp4'
    }),
    'NCK77'
  )

  const items: ReviewItem[] = [
    {
      name: 'LUG181-EN-V1.mp4',
      batch: 'phase3b_final',
      relPath: 'phase3b_final/LUG181-EN-V1.mp4',
      absPath: '/ws/专项-POD-LUG181/outputs/phase3b_final/LUG181-EN-V1.mp4',
      sizeMB: 18.4,
      sku: 'LUG181',
      isCompetitor: false,
      duplicateCount: 1,
      mergedFiles: []
    },
    {
      name: 'Callie_Gifts_1072670825765102_coll6.mp4',
      batch: 'competitor_videos',
      relPath: 'competitor_videos/Callie_Gifts_1072670825765102_coll6.mp4',
      absPath: '/scratch/lmp179_scout/competitor_videos/Callie_Gifts_1072670825765102_coll6.mp4',
      sizeMB: 2.0,
      sku: 'LMP179',
      isCompetitor: true,
      duplicateCount: 3,
      mergedFiles: ['Callie_Australia_4498968770383778_coll6.mp4', 'Callie_Canada_1611563847040095_coll6.mp4']
    },
    {
      name: 'callie_1191969906311997.mp4',
      batch: 'competitor_videos',
      relPath: 'competitor_videos/callie_1191969906311997.mp4',
      absPath: '/scratch/lug181_scout/competitor_videos/callie_1191969906311997.mp4',
      sizeMB: 3.6,
      sku: 'LUG181',
      isCompetitor: true,
      duplicateCount: 13,
      mergedFiles: ['callie_1021526360789297.mp4', 'callie_965331879542106.mp4']
    },
    {
      name: '01_Callie_Keepsakes_2211776856363352_coll22.mp4',
      batch: 'competitor_videos',
      relPath: 'competitor_videos/01_Callie_Keepsakes_2211776856363352_coll22.mp4',
      absPath: '/scratch/nck77_scout/competitor_videos/01_Callie_Keepsakes_2211776856363352_coll22.mp4',
      sizeMB: 2.3,
      sku: 'NCK77',
      isCompetitor: true,
      duplicateCount: 1,
      mergedFiles: []
    }
  ]

  const dedupStats: DedupStats = {
    rawCompetitorCount: 17,
    uniqueCompetitorCount: 3,
    removedDuplicatesCount: 14,
    bySku: {
      LUG181: { raw: 13, unique: 1, removed: 12 },
      LMP179: { raw: 3, unique: 1, removed: 2 },
      NCK77: { raw: 1, unique: 1, removed: 0 }
    }
  }

  // Same-SKU competitor selected by default for B-slot LUG181
  const defLeft = pickDefaultCompareLeft(items, items[0])
  assert.equal(defLeft?.name, 'callie_1191969906311997.mp4')
  assert.equal(formatCompareTriggerLabel(defLeft), '[LUG181 竞品] callie_1191969906311997.mp4')

  // Active B-slot SKU (LUG181) pinned first, followed by alphabetical competitors, then own videos
  const tree = buildCompareTreeGroups(items, 'LUG181', dedupStats, '')
  assert.deepEqual(
    tree.map((g) => g.key),
    ['LUG181', 'LMP179', 'NCK77', '__SELF__']
  )
  assert.equal(tree[0].isActiveSku, true)
  assert.equal(tree[0].uniqueCount, 1)
  assert.equal(tree[0].removedCount, 12)
  assert.equal(tree[1].isActiveSku, false)
  assert.equal(tree[1].removedCount, 2)

  // Search finds representative even when querying a merged duplicate Ad ID
  const filtered = buildCompareTreeGroups(items, 'LUG181', dedupStats, '4498968770383778')
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0].sku, 'LMP179')
  assert.equal(filtered[0].items[0].name, 'Callie_Gifts_1072670825765102_coll6.mp4')
})

test('worker preserves backend sku, isCompetitor, duplicateCount, mergedFiles, and dedupStats', async () => {
  const studio = await startMockStudio({
    items: [
      {
        name: 'callie_1191969906311997.mp4',
        batch: 'competitor_videos',
        relPath: 'competitor_videos/callie_1191969906311997.mp4',
        absPath: '/tmp/lug181_scout/competitor_videos/callie_1191969906311997.mp4',
        sizeMB: 3.61,
        sku: 'LUG181',
        isCompetitor: true,
        duplicateCount: 13,
        mergedFiles: ['callie_1021526360789297.mp4'],
        durationSec: 15.93
      }
    ]
  })
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    assert.equal(loaded.items.length, 1)
    assert.equal(loaded.items[0].sku, 'LUG181')
    assert.equal(loaded.items[0].isCompetitor, true)
    assert.equal(loaded.items[0].duplicateCount, 13)
    assert.deepEqual(loaded.items[0].mergedFiles, ['callie_1021526360789297.mp4'])
    assert.equal(loaded.items[0].video?.durationSec, 15.93)
  }

  await worker.deactivate()
})

test('P1-2/P1-3: filename SKU beats range dir, codecs ignored, backend flags trusted, and decision inheritance preserves conflicts', () => {
  assert.equal(
    inferSku({
      name: 'KHR247-EN-V1.mp4',
      relPath: 'khr242_247/KHR247-EN-V1.mp4',
      absPath: '/tmp/khr242_247/KHR247-EN-V1.mp4'
    }),
    'KHR247'
  )
  assert.equal(
    inferSku({
      name: 'clip_HEVC10.mp4',
      relPath: 'khr242_247/clip_HEVC10.mp4',
      absPath: '/tmp/khr242_247/clip_HEVC10.mp4'
    }),
    'GLOBAL'
  )
  // Must strictly trust explicit backend sku='GLOBAL' and isCompetitor=false
  assert.equal(
    inferSku({
      sku: 'GLOBAL',
      name: 'clip_01.mp4',
      relPath: 'competitor_videos/clip_01.mp4',
      absPath: '/tmp/lug181_scout/competitor_videos/clip_01.mp4'
    }),
    'GLOBAL'
  )
  assert.equal(
    inferPlatform({
      isCompetitor: false,
      name: 'v1_raptor_final.mp4',
      batch: 'competitor_free',
      relPath: 'competitor_free/v1_raptor_final.mp4',
      absPath: '/tmp/competitor_free/v1_raptor_final.mp4'
    }),
    'Meta'
  )
  assert.equal(
    inferPlatform({
      name: 'v1_raptor_final.mp4',
      batch: 'competitor_free',
      relPath: 'competitor_free/v1_raptor_final.mp4',
      absPath: '/tmp/competitor_free/v1_raptor_final.mp4'
    }),
    'Meta'
  )

  // Merged-member decision inheritance and conflict preservation
  const rep: ReviewItem = {
    name: 'Callie_B_coll6.mp4',
    batch: 'competitor_videos',
    relPath: 'competitor_videos/Callie_B_coll6.mp4',
    absPath: '/tmp/lmp179_scout/competitor_videos/Callie_B_coll6.mp4',
    sizeMB: 2.0,
    sku: 'LMP179',
    isCompetitor: true,
    duplicateCount: 2,
    mergedFiles: ['Callie_A_coll1.mp4'],
    mergedRelPaths: ['competitor_videos/Callie_A_coll1.mp4']
  }
  const inherited = resolveItemDecision(rep, {
    'competitor_videos/Callie_A_coll1.mp4': { verdict: 'Fix', note: '旧成员返修' }
  })
  assert.equal(inherited.inherited, true)
  assert.equal(inherited.sourceKey, 'competitor_videos/Callie_A_coll1.mp4')
  assert.equal(inherited.record.verdict, 'Fix')
  assert.equal(inherited.conflicts.length, 0)

  const conflicted = resolveItemDecision(rep, {
    'competitor_videos/Callie_B_coll6.mp4': { verdict: 'Go', note: '新裁决' },
    'competitor_videos/Callie_A_coll1.mp4': { verdict: 'Reject', note: '旧成员淘汰' }
  })
  assert.equal(conflicted.record.verdict, 'Go')
  assert.equal(conflicted.conflicts.length, 2)
})

test('P1-5 & P1-6: worker excludes backend-merged canonical paths from siblings and blocks external symlink escapes', async () => {
  const ws = makeTempDir('pod-review-sec-ws-')
  const outside = makeTempDir('pod-review-sec-out-')

  const phase3b = path.join(ws, 'outputs', 'phase3b_final')
  const compDir = path.join(ws, 'scratch', 'competitor_videos_for_review')
  const rawCompDir = path.join(ws, 'scratch', 'scout_refs')
  fs.mkdirSync(phase3b, { recursive: true })
  fs.mkdirSync(compDir, { recursive: true })
  fs.mkdirSync(rawCompDir, { recursive: true })

  const mainMp4 = path.join(phase3b, 'LUG181-EN-V1.mp4')
  fs.writeFileSync(mainMp4, 'MAIN_MP4')

  // Duplicate competitor already merged on backend (its realpath is in mergedCanonicalPaths)
  const mergedRealMp4 = path.join(rawCompDir, 'dup_member.mp4')
  fs.writeFileSync(mergedRealMp4, 'MERGED_DUP_BYTES')
  fs.symlinkSync(mergedRealMp4, path.join(compDir, 'dup_member_symlink.mp4'))

  // Malicious symlink pointing OUTSIDE workspace root
  const secretOutsideMp4 = path.join(outside, 'secret_leak.mp4')
  fs.writeFileSync(secretOutsideMp4, 'TOP_SECRET_OUTSIDE_WS')
  const escapeLink = path.join(compDir, 'escape_outside.mp4')
  fs.symlinkSync(secretOutsideMp4, escapeLink)

  const repMp4 = path.join(rawCompDir, 'rep_member.mp4')
  fs.writeFileSync(repMp4, 'REP_BYTES')

  const studio = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: mainMp4,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false,
        duplicateCount: 1,
        mergedFiles: []
      },
      {
        name: 'rep_member.mp4',
        batch: 'competitor_videos',
        relPath: 'competitor_videos/rep_member.mp4',
        absPath: repMp4,
        sizeMB: 3,
        sku: 'LUG181',
        isCompetitor: true,
        duplicateCount: 2,
        mergedFiles: ['dup_member.mp4'],
        mergedRelPaths: ['competitor_videos/dup_member.mp4'],
        mergedCanonicalPaths: [fs.realpathSync(mergedRealMp4)]
      }
    ]
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    const names = loaded.items.map((x) => x.name)
    // Neither the backend-merged duplicate nor the external-escape symlink may appear!
    assert.ok(!names.includes('dup_member_symlink.mp4'))
    assert.ok(!names.includes('escape_outside.mp4'))
    assert.equal(loaded.items.length, 2)
  }

  // Attempting to read the outside symlink or outside realpath via review.mediaChunk must fail
  const escapeRes = await worker.request('review.mediaChunk', {
    absPath: escapeLink,
    offset: 0,
    length: 4096
  })
  assert.equal(escapeRes.ok, false)

  const directOutRes = await worker.request('review.mediaChunk', {
    absPath: secretOutsideMp4,
    offset: 0,
    length: 4096
  })
  assert.equal(directOutRes.ok, false)

  await worker.deactivate()
})

test('R2 P1-5: cross-workspace same-relPath distinct sibling is NOT hidden by another workspace mergedRelPaths', async () => {
  const wsLug = makeTempDir('pod-review-lug181-')
  const wsNck = makeTempDir('pod-review-nck77-')

  const lugPhase = path.join(wsLug, 'outputs', 'phase3b_final')
  const lugComp = path.join(wsLug, 'scratch', 'competitor_videos_for_review')
  const nckPhase = path.join(wsNck, 'outputs', 'phase3b_final')
  const nckComp = path.join(wsNck, 'scratch', 'competitor_videos_for_review')
  fs.mkdirSync(lugPhase, { recursive: true })
  fs.mkdirSync(lugComp, { recursive: true })
  fs.mkdirSync(nckPhase, { recursive: true })
  fs.mkdirSync(nckComp, { recursive: true })

  const lugMain = path.join(lugPhase, 'LUG181-EN-V1.mp4')
  const nckMain = path.join(nckPhase, 'NCK77-EN-V1.mp4')
  fs.writeFileSync(lugMain, 'LUG_MAIN')
  fs.writeFileSync(nckMain, 'NCK_MAIN')

  // Both workspaces have scratch/competitor_videos_for_review/archive.mp4 with DIFFERENT content & realpath!
  const lugArchive = path.join(lugComp, 'archive.mp4')
  const nckArchive = path.join(nckComp, 'archive.mp4')
  fs.writeFileSync(lugArchive, 'LUG_MERGED_DUP_CONTENT')
  fs.writeFileSync(nckArchive, 'NCK_INDEPENDENT_COMPETITOR_CONTENT')

  const lugRep = path.join(lugComp, 'rep_coll6.mp4')
  fs.writeFileSync(lugRep, 'LUG_MERGED_DUP_CONTENT')

  const studio = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: lugMain,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false,
        duplicateCount: 1,
        mergedFiles: []
      },
      {
        name: 'NCK77-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/NCK77-EN-V1.mp4',
        absPath: nckMain,
        sizeMB: 10,
        sku: 'NCK77',
        isCompetitor: false,
        duplicateCount: 1,
        mergedFiles: []
      },
      {
        name: 'rep_coll6.mp4',
        batch: 'competitor_videos_for_review',
        relPath: 'competitor_videos_for_review/rep_coll6.mp4',
        absPath: lugRep,
        sizeMB: 2,
        sku: 'LUG181',
        isCompetitor: true,
        duplicateCount: 2,
        mergedFiles: ['archive.mp4'],
        // Same bare relPath as NCK77's independent archive.mp4!
        mergedRelPaths: ['competitor_videos_for_review/archive.mp4'],
        mergedCanonicalPaths: [fs.realpathSync(lugArchive)]
      }
    ]
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    const archives = loaded.items.filter((x) => x.name === 'archive.mp4')
    // LUG181's merged archive.mp4 is excluded; NCK77's independent archive.mp4 MUST remain!
    assert.equal(archives.length, 1)
    assert.equal(fs.realpathSync(archives[0].absPath), fs.realpathSync(nckArchive))
    assert.notEqual(archives[0].relPath, 'competitor_videos_for_review/archive.mp4')
  }

  await worker.deactivate()
})

test('R2 P1-3/P2-1/P1-2: explicit isCompetitor beats legacy platform, A tree blocks current B, and getDecisionWriteKey updates inherited key in place', () => {
  const conflictingOwn: ReviewItem = {
    name: 'KHR247-EN-V1.mp4',
    batch: 'phase3b_final',
    relPath: 'phase3b_final/KHR247-EN-V1.mp4',
    absPath: '/tmp/KHR247-EN-V1.mp4',
    sizeMB: 12,
    sku: 'KHR247',
    platform: 'Competitor',
    isCompetitor: false
  }
  const realComp: ReviewItem = {
    name: 'callie_123.mp4',
    batch: 'competitor_videos',
    relPath: 'competitor_videos/callie_123.mp4',
    absPath: '/tmp/khr247_scout/competitor_videos/callie_123.mp4',
    sizeMB: 3,
    sku: 'KHR247',
    isCompetitor: true
  }

  assert.equal(isCompetitorAsset(conflictingOwn), false)
  assert.equal(inferPlatform(conflictingOwn), 'Meta')
  assert.equal(formatCompareTriggerLabel(conflictingOwn), '[KHR247 Meta] KHR247-EN-V1.mp4')

  const groups = buildCompareTreeGroups([conflictingOwn, realComp], 'KHR247', null, '')
  assert.deepEqual(groups.map((g) => g.key), ['KHR247', '__SELF__'])
  assert.equal(groups[0].items[0].name, 'callie_123.mp4')
  assert.equal(groups[1].items[0].name, 'KHR247-EN-V1.mp4')
  assert.equal(pickDefaultCompareLeft([conflictingOwn, realComp], conflictingOwn)?.name, 'callie_123.mp4')

  // P2-1: A tree forbids selecting the exact file active in B slot
  assert.equal(canSelectCompareLeft('phase3b_final/KHR247-EN-V1.mp4', 'phase3b_final/KHR247-EN-V1.mp4'), false)
  assert.equal(canSelectCompareLeft('competitor_videos/callie_123.mp4', 'phase3b_final/KHR247-EN-V1.mp4'), true)

  // P1-2: editing a uniquely inherited legacy decision writes in-place to the original key
  const nestedItem: ReviewItem = {
    name: 'BKT65_nested.mp4',
    batch: 'final',
    relPath: 'sub/final/BKT65_nested.mp4',
    absPath: '/tmp/sub/final/BKT65_nested.mp4',
    sizeMB: 5,
    legacyRelPaths: ['final/BKT65_nested.mp4']
  }
  const writeKey = getDecisionWriteKey(nestedItem, {
    'final/BKT65_nested.mp4': { verdict: 'Fix', note: '旧记录' }
  })
  assert.equal(writeKey, 'final/BKT65_nested.mp4')
})

test('R3: sibling relPath stays stable across 1-to-2 workspace expansion and preserves historical Fix via legacyRelPaths', async () => {
  const wsLug = makeTempDir('pod-r3-lug181-')
  const wsNck = makeTempDir('pod-r3-nck77-')

  const lugPhase = path.join(wsLug, 'outputs', 'phase3b_final')
  const lugComp = path.join(wsLug, 'scratch', 'competitor_videos_for_review')
  const nckPhase = path.join(wsNck, 'outputs', 'phase3b_final')
  const nckComp = path.join(wsNck, 'scratch', 'competitor_videos_for_review')
  fs.mkdirSync(lugPhase, { recursive: true })
  fs.mkdirSync(lugComp, { recursive: true })
  fs.mkdirSync(nckPhase, { recursive: true })
  fs.mkdirSync(nckComp, { recursive: true })

  const lugMain = path.join(lugPhase, 'LUG181-EN-V1.mp4')
  const nckMain = path.join(nckPhase, 'NCK77-EN-V1.mp4')
  fs.writeFileSync(lugMain, 'LUG_MAIN')
  fs.writeFileSync(nckMain, 'NCK_MAIN')

  // other.mp4 exists ONLY in wsLug; archive.mp4 exists in BOTH workspaces with different content
  fs.writeFileSync(path.join(lugComp, 'other.mp4'), 'LUG_OTHER_COMP')
  fs.writeFileSync(path.join(lugComp, 'archive.mp4'), 'LUG_ARCHIVE_COMP')
  fs.writeFileSync(path.join(nckComp, 'archive.mp4'), 'NCK_ARCHIVE_COMP')

  const historicalDecisions = {
    'competitor_videos_for_review/other.mp4': { verdict: 'Fix' as const, note: '单工作区历史 Fix' },
    'competitor_videos_for_review/archive.mp4': { verdict: 'Reject' as const, note: '裸同名歧义键' }
  }

  // Step 1: Load with 1 workspace (wsLug only)
  const studio1 = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: lugMain,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      }
    ]
  })
  const host1 = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio1.url }
  })
  const worker1 = await mountWorker(workerModule, { host: host1 })
  const load1 = await worker1.request('review.loadAll')
  assert.equal(load1.online, true)
  let otherRel1 = ''
  if (load1.online) {
    const other1 = load1.items.find((x) => x.name === 'other.mp4')!
    assert.ok(other1)
    otherRel1 = other1.relPath
    // Even with 1 workspace, relPath uses namespace-disjoint sibling::<wsBase>__<sha8>::<relFromWsRoot>
    assert.match(otherRel1, /^sibling::.+__[0-9a-f]{8}::scratch\/competitor_videos_for_review\/other\.mp4$/)
    assert.ok(other1.legacyRelPaths?.includes('competitor_videos_for_review/other.mp4'))
    assert.equal(resolveItemDecision(other1, historicalDecisions).record.verdict, 'Fix')
    assert.equal(getDecisionWriteKey(other1, historicalDecisions), 'competitor_videos_for_review/other.mp4')
  }
  await worker1.deactivate()
  if (server) {
    const s = server
    server = undefined
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  // Step 2: Expand to 2 workspaces (wsLug + wsNck)
  const studio2 = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: lugMain,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      },
      {
        name: 'NCK77-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/NCK77-EN-V1.mp4',
        absPath: nckMain,
        sizeMB: 10,
        sku: 'NCK77',
        isCompetitor: false
      }
    ]
  })
  const host2 = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio2.url }
  })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  const load2 = await worker2.request('review.loadAll')
  assert.equal(load2.online, true)
  if (load2.online) {
    const other2 = load2.items.find((x) => x.name === 'other.mp4')!
    assert.ok(other2)
    // Exact same stable relPath AND historical Fix stays linked!
    assert.equal(other2.relPath, otherRel1)
    assert.ok(other2.legacyRelPaths?.includes('competitor_videos_for_review/other.mp4'))
    assert.equal(resolveItemDecision(other2, historicalDecisions).record.verdict, 'Fix')

    // Colliding distinct archive.mp4 siblings do NOT attach the ambiguous bare legacy key
    const archives = load2.items.filter((x) => x.name === 'archive.mp4')
    assert.equal(archives.length, 2)
    for (const a of archives) {
      assert.ok(!a.legacyRelPaths?.includes('competitor_videos_for_review/archive.mp4'))
      assert.equal(resolveItemDecision(a, historicalDecisions).record.verdict ?? '', '')
    }
  }
  await worker2.deactivate()
})

test('R4: adding a second same-basename Shared workspace never drifts the first workspace canonical relPath or loses canonical Go', async () => {
  const container = makeTempDir('pod-r4-shared-')
  const wsA = path.join(container, 'regionA', 'Shared')
  const wsB = path.join(container, 'regionB', 'Shared')

  const phaseA = path.join(wsA, 'outputs', 'phase3b_final')
  const compA = path.join(wsA, 'scratch', 'competitor_videos_for_review')
  const phaseB = path.join(wsB, 'outputs', 'phase3b_final')
  const compB = path.join(wsB, 'scratch', 'competitor_videos_for_review')
  fs.mkdirSync(phaseA, { recursive: true })
  fs.mkdirSync(compA, { recursive: true })
  fs.mkdirSync(phaseB, { recursive: true })
  fs.mkdirSync(compB, { recursive: true })

  const mainA = path.join(phaseA, 'LUG181-EN-V1.mp4')
  const mainB = path.join(phaseB, 'NCK77-EN-V1.mp4')
  const sibA = path.join(compA, 'hero.mp4')
  const sibB = path.join(compB, 'hero.mp4')
  fs.writeFileSync(mainA, 'MAIN_A')
  fs.writeFileSync(mainB, 'MAIN_B')
  fs.writeFileSync(sibA, 'SIB_A_HERO')
  fs.writeFileSync(sibB, 'SIB_B_HERO')

  // Step 1: Load ONLY regionA/Shared and save a canonical Go verdict under its relPath
  const studio1 = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: mainA,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      }
    ]
  })
  const host1 = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio1.url }
  })
  const worker1 = await mountWorker(workerModule, { host: host1 })
  const load1 = await worker1.request('review.loadAll')
  assert.equal(load1.online, true)
  let canonicalRelA = ''
  if (load1.online) {
    const heroA1 = load1.items.find((x) => x.name === 'hero.mp4')!
    assert.ok(heroA1)
    canonicalRelA = heroA1.relPath
    assert.match(canonicalRelA, /^sibling::Shared__[0-9a-f]{8}::scratch\/competitor_videos_for_review\/hero\.mp4$/)
  }
  await worker1.deactivate()
  if (server) {
    const s = server
    server = undefined
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }

  const savedDecisions = {
    [canonicalRelA]: { verdict: 'Go' as const, note: '区域A canonical Go' }
  }

  // Step 2: Now load BOTH regionA/Shared and regionB/Shared simultaneously
  const studio2 = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: mainA,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      },
      {
        name: 'NCK77-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/NCK77-EN-V1.mp4',
        absPath: mainB,
        sizeMB: 10,
        sku: 'NCK77',
        isCompetitor: false
      }
    ]
  })
  const host2 = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio2.url }
  })
  const worker2 = await mountWorker(workerModule, { host: host2 })
  const load2 = await worker2.request('review.loadAll')
  assert.equal(load2.online, true)
  if (load2.online) {
    const heroes = load2.items.filter((x) => x.name === 'hero.mp4')
    assert.equal(heroes.length, 2)
    const heroA2 = heroes.find((x) => fs.realpathSync(x.absPath) === fs.realpathSync(sibA))!
    const heroB2 = heroes.find((x) => fs.realpathSync(x.absPath) === fs.realpathSync(sibB))!
    // regionA/Shared's canonical relPath MUST be 100% invariant and keep its canonical Go!
    assert.equal(heroA2.relPath, canonicalRelA)
    assert.notEqual(heroB2.relPath, canonicalRelA)
    assert.equal(resolveItemDecision(heroA2, savedDecisions).record.verdict, 'Go')
    assert.equal(resolveItemDecision(heroB2, savedDecisions).record.verdict ?? '', '')
    // Both colliding unhashed & bare legacy keys are stripped from both
    assert.ok(!heroA2.legacyRelPaths?.includes('Shared/competitor_videos_for_review/hero.mp4'))
    assert.ok(!heroA2.legacyRelPaths?.includes('competitor_videos_for_review/hero.mp4'))
    assert.ok(!heroB2.legacyRelPaths?.includes('Shared/competitor_videos_for_review/hero.mp4'))
    assert.ok(!heroB2.legacyRelPaths?.includes('competitor_videos_for_review/hero.mp4'))
  }
  await worker2.deactivate()
})

test('R5-1: backend natural key matching sibling old-prefix path never collides or loses Go to sibling', async () => {
  const container = makeTempDir('pod-r5-ns-')
  const ws = path.join(container, 'Shared')
  const phase = path.join(ws, 'outputs', 'phase3b_final')
  const compDir = path.join(ws, 'scratch', 'competitor_videos_for_review')
  const backendOtherDir = path.join(container, 'backend_natural')
  fs.mkdirSync(phase, { recursive: true })
  fs.mkdirSync(compDir, { recursive: true })
  fs.mkdirSync(backendOtherDir, { recursive: true })

  const mainMp4 = path.join(phase, 'LUG181-EN-V1.mp4')
  const sibCompMp4 = path.join(compDir, 'ref.mp4')
  const backendNatMp4 = path.join(backendOtherDir, 'ref.mp4')
  fs.writeFileSync(mainMp4, 'MAIN_VIDEO')
  fs.writeFileSync(sibCompMp4, 'SIBLING_REF_VIDEO')
  fs.writeFileSync(backendNatMp4, 'BACKEND_NATURAL_VIDEO')

  // Compute the old un-namespaced prefix key that backend naturally owns
  const realWs = fs.realpathSync(ws)
  const cryptoMod = await import('node:crypto')
  const hash8 = cryptoMod.createHash('sha256').update(realWs).digest('hex').slice(0, 8)
  const collidingNaturalKey = `Shared__${hash8}/competitor_videos_for_review/ref.mp4`

  const studio = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: mainMp4,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      },
      {
        name: 'ref.mp4',
        batch: 'competitor_videos_for_review',
        relPath: collidingNaturalKey,
        absPath: backendNatMp4,
        sizeMB: 4,
        sku: 'LUG181',
        isCompetitor: true
      }
    ]
  })
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })
  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    const refs = loaded.items.filter((x) => x.name === 'ref.mp4')
    assert.equal(refs.length, 2)
    const backendItem = refs.find((x) => x.source === 'studio')!
    const siblingItem = refs.find((x) => x.source === 'sibling')!
    assert.equal(backendItem.relPath, collidingNaturalKey)
    assert.equal(siblingItem.relPath, `sibling::Shared__${hash8}::scratch/competitor_videos_for_review/ref.mp4`)
    assert.ok(!siblingItem.legacyRelPaths?.includes(collidingNaturalKey))

    const decisions = {
      [collidingNaturalKey]: { verdict: 'Go' as const, note: '后端自然路径 Go' },
      [siblingItem.relPath]: { verdict: 'Fix' as const, note: 'sibling 独立 Fix' }
    }
    assert.equal(resolveItemDecision(backendItem, decisions).record.verdict, 'Go')
    assert.equal(resolveItemDecision(siblingItem, decisions).record.verdict, 'Fix')
  }
  await worker.deactivate()
})

test('R5-2: same-workspace anchors_v1/h4_statics/preview.png and outputs/h4_statics/preview.png keep invariant keys when first is removed', async () => {
  const ws = makeTempDir('pod-r5-dual-h4-')
  const phase = path.join(ws, 'outputs', 'phase3b_final')
  const h4Anchors = path.join(ws, 'outputs', 'anchors_v1', 'h4_statics')
  const h4Direct = path.join(ws, 'outputs', 'h4_statics')
  fs.mkdirSync(phase, { recursive: true })
  fs.mkdirSync(h4Anchors, { recursive: true })
  fs.mkdirSync(h4Direct, { recursive: true })

  const mainMp4 = path.join(phase, 'LUG181-EN-V1.mp4')
  const pngA = path.join(h4Anchors, 'preview.png')
  const pngB = path.join(h4Direct, 'preview.png')
  fs.writeFileSync(mainMp4, 'MAIN_VIDEO')
  fs.writeFileSync(pngA, 'ANCHORS_PREVIEW_PNG')
  fs.writeFileSync(pngB, 'DIRECT_PREVIEW_PNG')

  const studio = await startMockStudio({
    items: [
      {
        name: 'LUG181-EN-V1.mp4',
        batch: 'phase3b_final',
        relPath: 'phase3b_final/LUG181-EN-V1.mp4',
        absPath: mainMp4,
        sizeMB: 10,
        sku: 'LUG181',
        isCompetitor: false
      }
    ]
  })
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: studio.url }
  })
  const worker = await mountWorker(workerModule, { host })

  // Step 1: Both PNGs coexist with distinct full-relative-path keys
  const load1 = await worker.request('review.loadAll')
  assert.equal(load1.online, true)
  let keyA = ''
  let keyB = ''
  if (load1.online) {
    const previews = load1.items.filter((x) => x.name === 'preview.png')
    assert.equal(previews.length, 2)
    const itemA = previews.find((x) => fs.realpathSync(x.absPath) === fs.realpathSync(pngA))!
    const itemB = previews.find((x) => fs.realpathSync(x.absPath) === fs.realpathSync(pngB))!
    keyA = itemA.relPath
    keyB = itemB.relPath
    assert.ok(keyA.startsWith('sibling::') && keyA.endsWith('::outputs/anchors_v1/h4_statics/preview.png'))
    assert.ok(keyB.startsWith('sibling::') && keyB.endsWith('::outputs/h4_statics/preview.png'))
    assert.notEqual(keyA, keyB)
    // Colliding legacy keys stripped while both coexist
    assert.deepEqual(itemA.legacyRelPaths, [])
    assert.deepEqual(itemB.legacyRelPaths, [])
  }

  const decisions = {
    [keyA]: { verdict: 'Go' as const, note: 'anchors preview Go' },
    [keyB]: { verdict: 'Fix' as const, note: 'direct preview Fix' }
  }

  // Step 2: Remove first PNG -> second PNG MUST keep its EXACT keyB and still resolve to Fix!
  fs.rmSync(pngA)
  const load2 = await worker.request('review.loadAll')
  assert.equal(load2.online, true)
  if (load2.online) {
    const previews2 = load2.items.filter((x) => x.name === 'preview.png')
    assert.equal(previews2.length, 1)
    assert.equal(previews2[0].relPath, keyB)
    assert.equal(resolveItemDecision(previews2[0], decisions).record.verdict, 'Fix')
    assert.equal(resolveItemDecision(previews2[0], decisions).record.note, 'direct preview Fix')
  }

  await worker.deactivate()
})

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const probe = http.createServer((_req, res) => {
      res.writeHead(200)
      res.end('ok')
    })
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      probe.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function waitForStudioReady(url: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.request(`${url}/api/assets`, { method: 'GET', timeout: 800 }, (res) => {
        res.on('data', () => {})
        res.on('end', () => resolve((res.statusCode ?? 0) === 200))
      })
      req.on('error', () => resolve(false))
      req.on('timeout', () => {
        req.destroy()
        resolve(false)
      })
      req.end()
    })
    if (ok) return
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error(`Real serve_review.py at ${url} did not become ready within ${timeoutMs}ms`)
}

test('R6 E2E (real serve_review.py): colliding backend sibling::-named dir escapes to backend::sibling::, keeps Go/Reject isolated, and saves >300-char sibling key', async () => {
  const scriptCandidates = [
    path.resolve('tools/review-gallery/serve_review.py'),
    path.resolve('../review-gallery/serve_review.py')
  ]
  const serveScript = scriptCandidates.find((p) => fs.existsSync(p))
  assert.ok(serveScript, `serve_review.py not found in candidates: ${scriptCandidates.join(', ')}`)

  const container = makeTempDir('pod-r6-e2e-')
  const ws = path.join(container, 'SharedWorkspaceLongNameForR6E2ETest')
  const phaseDir = path.join(ws, 'outputs', 'phase3b_final')
  const sibCompDir = path.join(ws, 'scratch', 'competitor_videos_for_review')
  const sibH4Dir = path.join(ws, 'outputs', 'anchors_v1', 'h4_statics')
  const stateDir = path.join(container, 'state')
  fs.mkdirSync(phaseDir, { recursive: true })
  fs.mkdirSync(sibCompDir, { recursive: true })
  fs.mkdirSync(sibH4Dir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  const mainMp4 = path.join(phaseDir, 'LUG181-EN-V1.mp4')
  const sibRefMp4 = path.join(sibCompDir, 'ref.mp4')
  // 248-byte filename generating a >300-char sibling:: key
  const longPngName = `LUG181_${'z'.repeat(237)}.png`
  assert.equal(Buffer.byteLength(longPngName, 'utf8'), 248)
  const longPngPath = path.join(sibH4Dir, longPngName)

  fs.writeFileSync(mainMp4, 'R6_MAIN_VIDEO_BYTES')
  fs.writeFileSync(sibRefMp4, 'R6_SIBLING_COMP_BYTES')
  fs.writeFileSync(longPngPath, 'R6_LONG_FILENAME_PNG')

  // Compute exact plugin sibling key and create a REAL backend directory with that EXACT path!
  const realWs = fs.realpathSync(ws)
  const wsHash8 = crypto.createHash('sha256').update(realWs).digest('hex').slice(0, 8)
  const wsBase = path.basename(realWs).slice(0, 48)
  const expectedSibKey = `sibling::${wsBase}__${wsHash8}::scratch/competitor_videos_for_review/ref.mp4`
  const expectedBackendKey = `backend::${expectedSibKey}`

  const backendRoot = path.join(container, 'backend_collision_root')
  const collidingDir = path.join(
    backendRoot,
    `sibling::${wsBase}__${wsHash8}::scratch`,
    'competitor_videos_for_review'
  )
  fs.mkdirSync(collidingDir, { recursive: true })
  fs.writeFileSync(path.join(collidingDir, 'ref.mp4'), 'R6_BACKEND_COLLIDING_DIR_BYTES')

  const port = await findFreePort()
  const proc = childProcess.spawn(
    'python3',
    [
      serveScript!,
      '--port',
      String(port),
      '--roots',
      phaseDir,
      backendRoot,
      '--state-dir',
      stateDir,
      '--mirror-dir',
      ''
    ],
    { stdio: 'pipe' }
  )
  spawnedProcs.push(proc)
  const studioUrl = `http://127.0.0.1:${port}`
  await waitForStudioReady(studioUrl)

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const load1 = await worker.request('review.loadAll')
  assert.equal(load1.online, true)
  if (!load1.online) return

  const refItems = load1.items.filter((x) => x.name === 'ref.mp4')
  assert.equal(refItems.length, 2)
  const backendItem = refItems.find((x) => x.source === 'studio')!
  const siblingItem = refItems.find((x) => x.source === 'sibling')!
  const longItem = load1.items.find((x) => x.name === longPngName)!

  assert.equal(backendItem.relPath, expectedBackendKey)
  assert.equal(siblingItem.relPath, expectedSibKey)
  assert.ok(longItem, '248-byte filename sibling PNG must be discovered')
  assert.ok(longItem.relPath.length > 300, `Expected >300-char key, got ${longItem.relPath.length}`)

  // Neither escaped backend item nor sibling item shares any legacyRelPaths with the other
  const backendLegacy = new Set(backendItem.legacyRelPaths || [])
  const siblingLegacy = new Set(siblingItem.legacyRelPaths || [])
  assert.ok(!backendLegacy.has(expectedSibKey))
  assert.ok(!siblingLegacy.has(expectedBackendKey))
  for (const k of siblingLegacy) {
    assert.ok(!k.startsWith('sibling::') && !k.startsWith('backend::'))
    assert.ok(!backendLegacy.has(k))
  }

  // Independently save Go on backend::sibling::..., Reject on sibling::..., and Fix on >300-char sibling::...
  const d1 = await worker.request('review.decision', {
    relPath: backendItem.relPath,
    verdict: 'Go',
    tags: [],
    note: 'R6 后端转义键 Go',
    batch: backendItem.batch,
    sku: backendItem.sku
  })
  assert.equal(d1.ok, true)

  const d2 = await worker.request('review.decision', {
    relPath: siblingItem.relPath,
    verdict: 'Reject',
    tags: [],
    note: 'R6 插件 sibling 键 Reject',
    batch: siblingItem.batch,
    sku: siblingItem.sku
  })
  assert.equal(d2.ok, true)

  const d3 = await worker.request('review.decision', {
    relPath: longItem.relPath,
    verdict: 'Fix',
    tags: ['subtitle_overlap'],
    note: 'R6 超长 sibling 键 Fix',
    batch: longItem.batch,
    sku: longItem.sku
  })
  assert.equal(d3.ok, true)

  // Reload from real serve_review.py and verify 100% isolation and round-trip persistence
  const load2 = await worker.request('review.loadAll')
  assert.equal(load2.online, true)
  if (load2.online) {
    const b2 = load2.items.find((x) => x.relPath === expectedBackendKey)!
    const s2 = load2.items.find((x) => x.relPath === expectedSibKey)!
    const l2 = load2.items.find((x) => x.relPath === longItem.relPath)!

    const resB = resolveItemDecision(b2, load2.decisions)
    const resS = resolveItemDecision(s2, load2.decisions)
    const resL = resolveItemDecision(l2, load2.decisions)

    assert.equal(resB.record.verdict, 'Go')
    assert.equal(resB.record.note, 'R6 后端转义键 Go')
    assert.equal(resB.inherited, false)
    assert.equal(resB.conflicts.length, 0)

    assert.equal(resS.record.verdict, 'Reject')
    assert.equal(resS.record.note, 'R6 插件 sibling 键 Reject')
    assert.equal(resS.inherited, false)
    assert.equal(resS.conflicts.length, 0)

    assert.equal(resL.record.verdict, 'Fix')
    assert.equal(resL.record.note, 'R6 超长 sibling 键 Fix')
    assert.equal(resL.inherited, false)
    assert.equal(resL.conflicts.length, 0)
  }

  await worker.deactivate()
})

test('R7 E2E (real serve_review.py): leading-space backend path " sibling::..." saves Reject without overwriting sibling:: Go and reads back accurately', async () => {
  const scriptCandidates = [
    path.resolve('tools/review-gallery/serve_review.py'),
    path.resolve('../review-gallery/serve_review.py')
  ]
  const serveScript = scriptCandidates.find((p) => fs.existsSync(p))
  assert.ok(serveScript)

  const container = makeTempDir('pod-r7-space-e2e-')
  const ws = path.join(container, 'SharedR7')
  const phaseDir = path.join(ws, 'outputs', 'phase3b_final')
  const sibCompDir = path.join(ws, 'scratch', 'competitor_videos_for_review')
  const stateDir = path.join(container, 'state')
  fs.mkdirSync(phaseDir, { recursive: true })
  fs.mkdirSync(sibCompDir, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  const mainMp4 = path.join(phaseDir, 'LUG181-EN-V1.mp4')
  const sibRefMp4 = path.join(sibCompDir, 'ref.mp4')
  fs.writeFileSync(mainMp4, 'R7_MAIN_VIDEO')
  fs.writeFileSync(sibRefMp4, 'R7_SIBLING_COMP_VIDEO')

  const realWs = fs.realpathSync(ws)
  const wsHash8 = crypto.createHash('sha256').update(realWs).digest('hex').slice(0, 8)
  const expectedSibKey = `sibling::SharedR7__${wsHash8}::scratch/competitor_videos_for_review/ref.mp4`
  const expectedSpacedBackendKey = `backend:: ${expectedSibKey}`

  // Real backend root with a leading-space directory " sibling::SharedR7__<hash8>::scratch"
  const backendRoot = path.join(container, 'backend_spaced_root')
  const spacedDir = path.join(
    backendRoot,
    ` sibling::SharedR7__${wsHash8}::scratch`,
    'competitor_videos_for_review'
  )
  fs.mkdirSync(spacedDir, { recursive: true })
  fs.writeFileSync(path.join(spacedDir, 'ref.mp4'), 'R7_SPACED_BACKEND_VIDEO')

  const port = await findFreePort()
  const proc = childProcess.spawn(
    'python3',
    [
      serveScript!,
      '--port',
      String(port),
      '--roots',
      phaseDir,
      backendRoot,
      '--state-dir',
      stateDir,
      '--mirror-dir',
      ''
    ],
    { stdio: 'pipe' }
  )
  spawnedProcs.push(proc)
  const studioUrl = `http://127.0.0.1:${port}`
  await waitForStudioReady(studioUrl)

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const load1 = await worker.request('review.loadAll')
  assert.equal(load1.online, true)
  if (!load1.online) return

  const refItems = load1.items.filter((x) => x.name === 'ref.mp4')
  assert.equal(refItems.length, 2)
  const backendItem = refItems.find((x) => x.source === 'studio')!
  const siblingItem = refItems.find((x) => x.source === 'sibling')!
  assert.equal(backendItem.relPath, expectedSpacedBackendKey)
  assert.equal(siblingItem.relPath, expectedSibKey)

  // Save Go on sibling:: first, then Reject on leading-space backend item
  const dSib = await worker.request('review.decision', {
    relPath: siblingItem.relPath,
    verdict: 'Go',
    tags: [],
    note: 'R7 sibling Go 不可被覆盖',
    batch: siblingItem.batch,
    sku: siblingItem.sku
  })
  assert.equal(dSib.ok, true)

  const dBack = await worker.request('review.decision', {
    relPath: backendItem.relPath,
    verdict: 'Reject',
    tags: [],
    note: 'R7 前导空格后端 Reject',
    batch: backendItem.batch,
    sku: backendItem.sku
  })
  assert.equal(dBack.ok, true)

  // Reload and assert sibling Go is untouched and spaced backend item reads back Reject
  const load2 = await worker.request('review.loadAll')
  assert.equal(load2.online, true)
  if (load2.online) {
    const s2 = load2.items.find((x) => x.relPath === expectedSibKey)!
    const b2 = load2.items.find((x) => x.relPath === expectedSpacedBackendKey)!
    const resS = resolveItemDecision(s2, load2.decisions)
    const resB = resolveItemDecision(b2, load2.decisions)
    assert.equal(resS.record.verdict, 'Go')
    assert.equal(resS.record.note, 'R7 sibling Go 不可被覆盖')
    assert.equal(resS.conflicts.length, 0)
    assert.equal(resB.record.verdict, 'Reject')
    assert.equal(resB.record.note, 'R7 前导空格后端 Reject')
    assert.equal(resB.conflicts.length, 0)
  }

  await worker.deactivate()
})

test('Item 368: review.testConnection and review.setStudioUrl validate, test, and persist URL cleanly', async () => {
  const studio = await startMockStudio()
  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: 'http://127.0.0.1:1' }
  })
  const worker = await mountWorker(workerModule, { host })

  // Initially configured URL is offline
  const initialHealth = await worker.request('review.health')
  assert.equal(initialHealth.online, false)

  // Invalid URL rejected cleanly
  const badTest = await worker.request('review.testConnection', { url: 'ftp://invalid.host' })
  assert.equal(badTest.online, false)
  assert.ok(badTest.error && badTest.error.length > 0)

  const badSave = await worker.request('review.setStudioUrl', { url: 'not-a-url' })
  assert.equal(badSave.ok, false)

  // 1-click test connection against live studio succeeds without mutating saved setting yet
  const okTest = await worker.request('review.testConnection', { url: `${studio.url}/` })
  assert.equal(okTest.online, true)
  assert.equal(okTest.url, studio.url)
  assert.equal(okTest.itemCount, 2)
  assert.equal(typeof okTest.latencyMs, 'number')
  assert.equal(host.data().settings.studioUrl, 'http://127.0.0.1:1')

  // Save new studioUrl -> persisted in settings:own and immediately active for review.health
  const saved = await worker.request('review.setStudioUrl', { url: `${studio.url}/` })
  assert.equal(saved.ok, true)
  assert.equal(saved.url, studio.url)
  assert.equal(saved.persistedIn, 'settings')
  assert.equal(host.data().settings.studioUrl, studio.url)

  const afterHealth = await worker.request('review.health')
  assert.equal(afterHealth.online, true)
  assert.equal(afterHealth.url, studio.url)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('Item 368: remote host with zero local filesystem access loads siblings, QC reports, manifests, and Range 206 media 100% over HTTP', async () => {
  const remoteMainPath = '/nonexistent-office-mac/ws/outputs/phase3b_final/BKT241-EN-V8-SCP3575V1-TK.mp4'
  const remoteStaticPath = '/nonexistent-office-mac/ws/outputs/anchors_v1/h4_statics/BKT241-EN-IMG-01.png'
  const remoteCompPath = '/nonexistent-office-mac/ws/scratch/competitor_videos_for_review/v1_mogcustom_game_day.mp4'
  assert.equal(fs.existsSync(remoteMainPath), false)
  assert.equal(fs.existsSync(remoteStaticPath), false)
  assert.equal(fs.existsSync(remoteCompPath), false)

  const mediaPayloads: Record<string, { contentType: string; bytes: Buffer }> = {
    [remoteMainPath]: { contentType: 'video/mp4', bytes: Buffer.from('REMOTE_MAIN_MP4_STREAM_DATA_12345') },
    [remoteStaticPath]: { contentType: 'image/png', bytes: Buffer.from('REMOTE_PNG_STATIC_BYTES_67890') },
    [remoteCompPath]: { contentType: 'video/mp4', bytes: Buffer.from('REMOTE_COMPETITOR_MP4_BYTES_ABCDE') }
  }

  const remoteBatchIntel = {
    batch: 'phase3b_final',
    manifests: [
      {
        filename: 'MANIFEST_3B_DELIVERY.json',
        absPath: '/nonexistent-office-mac/ws/outputs/phase3b_final/MANIFEST_3B_DELIVERY.json',
        content: JSON.stringify({
          sku: 'BKT241',
          productName: 'Pet Football Blanket',
          stage: '3B-REMOTE-TEST',
          status: 'READY_FOR_QC',
          generatedAt: '2026-12-26T02:00:00+08:00',
          guardrails: { zeroTalkingLips: true },
          deliverables: [
            {
              filename: 'BKT241-EN-V8-SCP3575V1-TK.mp4',
              channel: 'tiktok',
              track: 'V8',
              scp: 'SCP3575V1',
              sha256: '4a7d40fe0f07588453a40c07adcce9e0badf09dd29de2bec4aab73180a4884a0',
              duration_s: 19.1,
              video: { width: 1080, height: 1920, fps: '30/1', pix_fmt: 'yuv420p', profile: 'High' },
              audio: { sample_rate: 48000, channels: 2, bit_rate: 193287 }
            }
          ]
        })
      }
    ],
    qcReports: [
      {
        filename: 'QC_V3_R2_FINAL_REVIEW.md',
        absPath: '/nonexistent-office-mac/ws/outputs/phase3b_final/QC_V3_R2_FINAL_REVIEW.md',
        content: [
          '# BKT241 Remote QC R2',
          '| # | 交付件文件名 | 类型 / 通道 | SHA-256 | 轨 1 | 轨 2 | 轨 3 | 最终裁决 | 核心依据 |',
          '| :-: | :--- | :--- | :--- | :-: | :-: | :-: | :-: | :--- |',
          '| 1 | `BKT241-EN-V8-SCP3575V1-TK.mp4` | 9:16 TikTok | `4a7d40fe0f` | **PASS** | **PASS** | **PASS** | **✅ Go** | 远程校验通过 |',
          '> 当前未关闭 Open Items 数量：`0` 项。'
        ].join('\n')
      }
    ],
    scriptPacks: [
      {
        filename: '01_DIRECTOR_SCRIPT_PACK.md',
        absPath: '/nonexistent-office-mac/ws/01_DIRECTOR_SCRIPT_PACK.md',
        content: '# Remote Script Pack'
      }
    ]
  }

  const remoteDecisions: Record<string, unknown> = {}
  const remoteUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (req.method === 'GET' && reqUrl.pathname === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'BKT241-EN-V8-SCP3575V1-TK.mp4',
                batch: 'phase3b_final',
                relPath: 'phase3b_final/BKT241-EN-V8-SCP3575V1-TK.mp4',
                absPath: remoteMainPath,
                sizeMB: 23.66,
                sku: 'BKT241',
                isCompetitor: false
              }
            ],
            decisions: remoteDecisions,
            defectCatalog: [],
            memory: null,
            paths: {}
          })
        )
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/siblings') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            items: [
              {
                name: 'BKT241-EN-IMG-01.png',
                batch: 'h4_statics',
                relPath: 'sibling::ws__12345678::outputs/anchors_v1/h4_statics/BKT241-EN-IMG-01.png',
                absPath: remoteStaticPath,
                sizeMB: 2.1,
                mediaType: 'image',
                sku: 'BKT241',
                isCompetitor: false,
                platform: 'Static',
                source: 'sibling'
              },
              {
                name: 'v1_mogcustom_game_day.mp4',
                batch: 'competitor_videos_for_review',
                relPath: 'sibling::ws__12345678::scratch/competitor_videos_for_review/v1_mogcustom_game_day.mp4',
                absPath: remoteCompPath,
                sizeMB: 8.4,
                mediaType: 'video',
                sku: 'BKT241',
                isCompetitor: true,
                platform: 'Competitor',
                source: 'sibling'
              }
            ]
          })
        )
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/batch-intel') {
        const p = reqUrl.searchParams.get('p')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        if (p) {
          res.end(JSON.stringify({ ok: true, batch: 'phase3b_final', intel: remoteBatchIntel }))
        } else {
          res.end(JSON.stringify({ ok: true, batches: { phase3b_final: remoteBatchIntel } }))
        }
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/memory') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, analysis: null, negativeMemoryMd: '# REMOTE_MEM', skillProposalsMd: '# REMOTE_PROP', paths: {} }))
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/media') {
        const p = reqUrl.searchParams.get('p') || ''
        const entry = mediaPayloads[p]
        if (!entry) {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range || ''))
        if (m) {
          const start = Number(m[1])
          const end = Math.min(Number(m[2]), entry.bytes.length - 1)
          const slice = entry.bytes.subarray(start, end + 1)
          res.writeHead(206, {
            'Content-Type': entry.contentType,
            'Content-Range': `bytes ${start}-${end}/${entry.bytes.length}`,
            'Content-Length': slice.length
          })
          res.end(slice)
          return
        }
        res.writeHead(200, { 'Content-Type': entry.contentType, 'Content-Length': entry.bytes.length })
        res.end(entry.bytes)
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: remoteUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    // 1 studio item + 2 remote HTTP siblings (PNG + competitor MP4)
    assert.equal(loaded.items.length, 3)
    const mainItem = loaded.items.find((x) => x.name === 'BKT241-EN-V8-SCP3575V1-TK.mp4')!
    const imgItem = loaded.items.find((x) => x.name === 'BKT241-EN-IMG-01.png')!
    const compItem = loaded.items.find((x) => x.name === 'v1_mogcustom_game_day.mp4')!

    // Enriched from remote /api/batch-intel manifest + QC report
    assert.equal(mainItem.video?.width, 1080)
    assert.equal(mainItem.video?.durationSec, 19.1)
    assert.equal(mainItem.qcVerdict, 'Go')
    assert.equal(imgItem.mediaType, 'image')
    assert.equal(compItem.platform, 'Competitor')

    const intel = loaded.batchIntel['phase3b_final']
    assert.ok(intel?.manifest)
    assert.equal(intel.manifest?.stage, '3B-REMOTE-TEST')
    assert.equal(intel.qcReports.length, 1)
    assert.equal(intel.scriptPacks?.length, 1)

    // Media chunks for BOTH static PNG and competitor MP4 stream over HTTP 206
    const imgChunk = await worker.request('review.mediaChunk', {
      absPath: imgItem.absPath,
      offset: 0,
      length: 4096
    })
    assert.equal(imgChunk.ok, true)
    assert.equal(imgChunk.statusCode, 206)
    assert.equal(imgChunk.contentType, 'image/png')
    assert.equal(Buffer.from(imgChunk.base64 || '', 'base64').toString('utf8'), 'REMOTE_PNG_STATIC_BYTES_67890')

    const compChunk = await worker.request('review.mediaChunk', {
      absPath: compItem.absPath,
      offset: 0,
      length: 4096
    })
    assert.equal(compChunk.ok, true)
    assert.equal(compChunk.statusCode, 206)
    assert.equal(compChunk.contentType, 'video/mp4')
    assert.equal(Buffer.from(compChunk.base64 || '', 'base64').toString('utf8'), 'REMOTE_COMPETITOR_MP4_BYTES_ABCDE')

    // review.batchIntel works over HTTP for active remote items and still rejects /etc/passwd
    const remoteIntelOk = await worker.request('review.batchIntel', { absPath: remoteMainPath })
    assert.equal(remoteIntelOk.ok, true)
    assert.equal(remoteIntelOk.intel?.manifest?.stage, '3B-REMOTE-TEST')

    const remoteIntelBlocked = await worker.request('review.batchIntel', { absPath: '/etc/passwd' })
    assert.equal(remoteIntelBlocked.ok, false)
  }

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('R1 P2-2: two distinct phase3b_final roots preserve isolated batchIntel, manifests, and QC reports without overwriting', async () => {
  const scriptCandidates = [
    path.resolve('tools/review-gallery/serve_review.py'),
    path.resolve('../review-gallery/serve_review.py')
  ]
  const serveScript = scriptCandidates.find((p) => fs.existsSync(p))
  assert.ok(serveScript)

  const container = makeTempDir('pod-p2-2-multi-phase3b-')
  const dirA = path.join(container, '专项-POD-BKT241', 'outputs', 'phase3b_final')
  const dirB = path.join(container, '专项-POD-LUG181', 'outputs', 'phase3b_final')
  const stateDir = path.join(container, 'state')
  fs.mkdirSync(dirA, { recursive: true })
  fs.mkdirSync(dirB, { recursive: true })
  fs.mkdirSync(stateDir, { recursive: true })

  fs.writeFileSync(path.join(dirA, 'BKT241-EN-V1.mp4'), 'BKT_MP4_BYTES')
  fs.writeFileSync(path.join(dirB, 'LUG181-EN-V1.mp4'), 'LUG_MP4_BYTES')

  fs.writeFileSync(
    path.join(dirA, 'MANIFEST_3B_DELIVERY.json'),
    JSON.stringify({
      sku: 'BKT241',
      productName: 'Blanket',
      stage: 'BKT-3B',
      status: 'READY_FOR_QC',
      deliverables: [
        { filename: 'BKT241-EN-V1.mp4', duration_s: 15.5, video: { width: 1080, height: 1920 } }
      ]
    })
  )
  fs.writeFileSync(
    path.join(dirB, 'MANIFEST_3B_DELIVERY.json'),
    JSON.stringify({
      sku: 'LUG181',
      productName: 'Luggage Tag',
      stage: 'LUG-3B',
      status: 'READY_FOR_QC',
      deliverables: [
        { filename: 'LUG181-EN-V1.mp4', duration_s: 21.2, video: { width: 1080, height: 1920 } }
      ]
    })
  )
  fs.writeFileSync(
    path.join(dirA, 'QC_V3_FINAL_REVIEW.md'),
    '# BKT241 QC\n| # | 文件 | 类型 | SHA | 轨1 | 轨2 | 轨3 | 裁决 | 依据 |\n| - | - | - | - | - | - | - | - | - |\n| 1 | `BKT241-EN-V1.mp4` | Meta | `aaa` | PASS | PASS | PASS | ✅ Go | BKT OK |\n'
  )
  fs.writeFileSync(
    path.join(dirB, 'QC_V3_FINAL_REVIEW.md'),
    '# LUG181 QC\n| # | 文件 | 类型 | SHA | 轨1 | 轨2 | 轨3 | 裁决 | 依据 |\n| - | - | - | - | - | - | - | - | - |\n| 1 | `LUG181-EN-V1.mp4` | Meta | `bbb` | PASS | PASS | PASS | Hold | LUG Hold |\n'
  )

  const port = await findFreePort()
  const proc = childProcess.spawn(
    'python3',
    [serveScript!, '--port', String(port), '--roots', dirA, dirB, '--state-dir', stateDir, '--mirror-dir', ''],
    { stdio: 'pipe' }
  )
  spawnedProcs.push(proc)
  const studioUrl = `http://127.0.0.1:${port}`
  await waitForStudioReady(studioUrl)

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    const bkt = loaded.items.find((x) => x.name === 'BKT241-EN-V1.mp4')!
    const lug = loaded.items.find((x) => x.name === 'LUG181-EN-V1.mp4')!
    assert.ok(bkt.intelKey && lug.intelKey)
    assert.notEqual(bkt.intelKey, lug.intelKey)

    const intelA = loaded.batchIntel[bkt.intelKey!]
    const intelB = loaded.batchIntel[lug.intelKey!]
    assert.equal(intelA?.manifest?.sku, 'BKT241')
    assert.equal(intelA?.manifest?.stage, 'BKT-3B')
    assert.equal(intelB?.manifest?.sku, 'LUG181')
    assert.equal(intelB?.manifest?.stage, 'LUG-3B')
    assert.equal(bkt.video?.durationSec, 15.5)
    assert.equal(lug.video?.durationSec, 21.2)
    assert.equal(bkt.qcVerdict, 'Go')
    assert.equal(lug.qcVerdict, 'Hold')
  }

  await worker.deactivate()
})

test('R1 P2-3: remote mode (!isLocalStudioUrl) ignores local FS even when identical paths exist locally with stale data', async () => {
  assert.equal(workerModule.isLocalStudioUrl('http://127.0.0.1:8765'), true)
  assert.equal(workerModule.isLocalStudioUrl('http://localhost:8765'), true)
  assert.equal(workerModule.isLocalStudioUrl('http://[::1]:8765'), true)
  assert.equal(workerModule.isLocalStudioUrl('http://100.96.177.5:8765'), false)
  assert.equal(workerModule.isLocalStudioUrl('http://office-mac.tailnet.ts.net:8765'), false)

  // Find a reachable non-loopback IPv4 interface on this host (prefer Tailscale 100.x or en* over VPN utun*)
  const ifaces = os.networkInterfaces()
  const candidates: Array<{ name: string; address: string; priority: number }> = []
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const info of entries || []) {
      if (!info.internal && (info.family === 'IPv4' || info.family === 4)) {
        const prio = info.address.startsWith('100.')
          ? 0
          : name.startsWith('en')
            ? 1
            : 2
        candidates.push({ name, address: info.address, priority: prio })
      }
    }
  }
  candidates.sort((a, b) => a.priority - b.priority)

  let remoteBindIp = ''
  for (const cand of candidates) {
    const reachable = await new Promise<boolean>((resolve) => {
      const probe = http.createServer((_req, res) => {
        res.writeHead(200)
        res.end('ok')
      })
      probe.on('error', () => resolve(false))
      probe.listen(0, cand.address, () => {
        const addr = probe.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        const req = http.request(
          `http://${cand.address}:${port}/`,
          { method: 'GET', timeout: 400 },
          (res) => {
            res.on('data', () => {})
            res.on('end', () => probe.close(() => resolve((res.statusCode ?? 0) === 200)))
          }
        )
        req.on('error', () => probe.close(() => resolve(false)))
        req.on('timeout', () => {
          req.destroy()
          probe.close(() => resolve(false))
        })
        req.end()
      })
    })
    if (reachable) {
      remoteBindIp = cand.address
      break
    }
  }
  assert.ok(remoteBindIp, 'Expected at least one reachable non-loopback IPv4 interface for remote-mode test')
  assert.equal(workerModule.isLocalStudioUrl(`http://${remoteBindIp}:8765`), false)

  // Create a REAL local workspace at the EXACT absPath with STALE local manifest and STALE local sibling
  const ws = makeTempDir('pod-p2-3-stale-local-')
  const phaseDir = path.join(ws, 'outputs', 'phase3b_final')
  const h4Dir = path.join(ws, 'outputs', 'anchors_v1', 'h4_statics')
  fs.mkdirSync(phaseDir, { recursive: true })
  fs.mkdirSync(h4Dir, { recursive: true })

  const sharedMainPath = path.join(phaseDir, 'BKT241-EN-V1.mp4')
  fs.writeFileSync(sharedMainPath, 'STALE_LOCAL_MP4')
  fs.writeFileSync(path.join(h4Dir, 'STALE_LOCAL.png'), 'STALE_LOCAL_PNG')
  fs.writeFileSync(
    path.join(phaseDir, 'MANIFEST_3B_DELIVERY.json'),
    JSON.stringify({ sku: 'BKT241', stage: 'STALE_LOCAL_CHECKOUT', deliverables: [] })
  )

  const remoteDirKey = phaseDir.replace(/\\/g, '/')
  const remoteStaticPath = path.join(h4Dir, 'REMOTE_ONLY.png')

  const remoteUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', `http://${remoteBindIp}`)
      if (req.method === 'GET' && reqUrl.pathname === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'BKT241-EN-V1.mp4',
                batch: 'phase3b_final',
                relPath: 'phase3b_final/BKT241-EN-V1.mp4',
                absPath: sharedMainPath,
                sizeMB: 12.3,
                sku: 'BKT241',
                isCompetitor: false
              }
            ],
            decisions: {},
            defectCatalog: [],
            memory: null,
            paths: {}
          })
        )
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/siblings') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: true,
            items: [
              {
                name: 'REMOTE_ONLY.png',
                batch: 'h4_statics',
                relPath: 'sibling::remote__deadbeef::outputs/anchors_v1/h4_statics/REMOTE_ONLY.png',
                absPath: remoteStaticPath,
                sizeMB: 1.5,
                mediaType: 'image',
                sku: 'BKT241',
                isCompetitor: false,
                platform: 'Static',
                source: 'sibling'
              }
            ]
          })
        )
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/batch-intel') {
        const remoteIntel = {
          batch: 'phase3b_final',
          dirPath: remoteDirKey,
          manifests: [
            {
              filename: 'MANIFEST_3B_DELIVERY.json',
              absPath: path.join(phaseDir, 'MANIFEST_3B_DELIVERY.json'),
              content: JSON.stringify({
                sku: 'BKT241',
                stage: 'REMOTE_AUTHORITATIVE',
                deliverables: []
              })
            }
          ],
          qcReports: []
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        if (reqUrl.searchParams.get('p')) {
          res.end(JSON.stringify({ ok: true, batch: 'phase3b_final', dirPath: remoteDirKey, intel: remoteIntel }))
        } else {
          res.end(JSON.stringify({ ok: true, byDir: { [remoteDirKey]: remoteIntel }, batches: {} }))
        }
        return
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/memory') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: true, analysis: null, negativeMemoryMd: '', skillProposalsMd: '', paths: {} }))
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, remoteBindIp, () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://${remoteBindIp}:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: remoteUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const loaded = await worker.request('review.loadAll')
  assert.equal(loaded.online, true)
  if (loaded.online) {
    const names = loaded.items.map((x) => x.name)
    // Local STALE_LOCAL.png MUST NOT be discovered; only remote REMOTE_ONLY.png appears!
    assert.ok(!names.includes('STALE_LOCAL.png'))
    assert.ok(names.includes('REMOTE_ONLY.png'))

    const main = loaded.items.find((x) => x.name === 'BKT241-EN-V1.mp4')!
    const intel = loaded.batchIntel[main.intelKey!]
    assert.equal(intel?.manifest?.stage, 'REMOTE_AUTHORITATIVE')

    // review.batchIntel also uses remote HTTP, never stale local file
    const directIntel = await worker.request('review.batchIntel', { absPath: sharedMainPath })
    assert.equal(directIntel.ok, true)
    assert.equal(directIntel.intel?.manifest?.stage, 'REMOTE_AUTHORITATIVE')
  }

  await worker.deactivate()
})

test('R1 P2-4: legacy storage studioUrlOverride auto-migrates into settings:own and cleans up storage; falls back to storage if settings.set throws', async () => {
  const studio = await startMockStudio()

  // Part A: legacy override in storage auto-migrates to settings on getStudioUrl / review.health
  const hostMigrate = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: 'http://127.0.0.1:8765' },
    storage: { studioUrlOverride: studio.url }
  })
  const workerMigrate = await mountWorker(workerModule, { host: hostMigrate })
  const health = await workerMigrate.request('review.health')
  assert.equal(health.online, true)
  assert.equal(health.url, studio.url)
  assert.equal(hostMigrate.data().settings.studioUrl, studio.url)
  assert.equal(hostMigrate.data().storage.studioUrlOverride, undefined)
  await workerMigrate.deactivate()

  // Part B: when settings.set fails, setStudioUrl falls back cleanly to storage:own
  const hostFallback = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: 'http://127.0.0.1:8765' },
    results: {
      'settings.set': () => {
        throw hostError('action_failed', 'simulated read-only settings')
      }
    }
  })
  const workerFallback = await mountWorker(workerModule, { host: hostFallback })
  const saved = await workerFallback.request('review.setStudioUrl', { url: studio.url })
  assert.equal(saved.ok, true)
  assert.equal(saved.persistedIn, 'storage')
  assert.equal(hostFallback.data().storage.studioUrlOverride, studio.url)
  await workerFallback.deactivate()
})

test('Item 375: remote quality routing (preview vs original vs image), previewActive flag, local direct disk read, and 404/403 behavior', async () => {
  const ifaces = os.networkInterfaces()
  const candidates: string[] = []
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if (!entry.internal && (entry.family === 'IPv4' || entry.family === 4)) {
        candidates.push(entry.address)
      }
    }
  }
  let remoteBindIp = ''
  for (const cand of candidates) {
    const ok = await new Promise<boolean>((resolve) => {
      const probe = http.createServer((_req, res) => {
        res.writeHead(200)
        res.end('ok')
      })
      probe.on('error', () => resolve(false))
      probe.listen(0, cand, () => {
        const addr = probe.address()
        const port = typeof addr === 'object' && addr ? addr.port : 0
        const req = http.request(`http://${cand}:${port}/`, { method: 'GET', timeout: 400 }, (res) => {
          res.on('data', () => {})
          res.on('end', () => probe.close(() => resolve((res.statusCode ?? 0) === 200)))
        })
        req.on('error', () => probe.close(() => resolve(false)))
        req.on('timeout', () => {
          req.destroy()
          probe.close(() => resolve(false))
        })
        req.end()
      })
    })
    if (ok) {
      remoteBindIp = cand
      break
    }
  }
  assert.ok(remoteBindIp, 'Expected a reachable non-loopback IPv4 address')

  const previewBytes = Buffer.from('LIGHTWEIGHT_540P_PREVIEW_STREAM', 'utf8')
  const originalBytes = Buffer.from('FULL_1080P_ORIGINAL_MASTER_STREAM_BYTES', 'utf8')
  const imageBytes = Buffer.from('ORIGINAL_PNG_IMAGE_BYTES', 'utf8')
  const requestedRoutes: string[] = []

  const remoteUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', `http://${remoteBindIp}`)
      requestedRoutes.push(`${reqUrl.pathname}${reqUrl.search}`)

      if (req.method === 'GET' && reqUrl.pathname === '/api/preview') {
        const p = reqUrl.searchParams.get('path') || ''
        if (p.includes('FORBIDDEN')) {
          res.writeHead(403, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'Forbidden' }))
          return
        }
        if (p.includes('FALLBACK_404')) {
          res.writeHead(404)
          res.end('Not found')
          return
        }
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes 0-${previewBytes.length - 1}/${previewBytes.length}`,
          'Content-Length': previewBytes.length,
          'X-Review-Preview': '1'
        })
        res.end(previewBytes)
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/media') {
        const p = reqUrl.searchParams.get('path') || ''
        const payload = p.endsWith('.png') ? imageBytes : originalBytes
        const ct = p.endsWith('.png') ? 'image/png' : 'video/mp4'
        res.writeHead(206, {
          'Content-Type': ct,
          'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`,
          'Content-Length': payload.length,
          'X-Review-Preview': '0'
        })
        res.end(payload)
        return
      }

      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, remoteBindIp, () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://${remoteBindIp}:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: remoteUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  // 1. Remote video with quality='preview' -> /api/preview?path=... & previewActive=true
  const prevRes = await worker.request('review.mediaChunk', {
    absPath: '/remote/outputs/KHR248-V1.mp4',
    offset: 0,
    length: 4096,
    quality: 'preview'
  })
  assert.equal(prevRes.ok, true)
  assert.equal(prevRes.previewActive, true)
  assert.equal(Buffer.from(prevRes.base64 || '', 'base64').toString('utf8'), previewBytes.toString('utf8'))
  assert.ok(requestedRoutes[0].startsWith('/api/preview?path='))

  // 2. Remote video with quality='original' -> /api/media?path=... & previewActive=false
  const origRes = await worker.request('review.mediaChunk', {
    absPath: '/remote/outputs/KHR248-V1.mp4',
    offset: 0,
    length: 4096,
    quality: 'original'
  })
  assert.equal(origRes.ok, true)
  assert.equal(origRes.previewActive, false)
  assert.equal(Buffer.from(origRes.base64 || '', 'base64').toString('utf8'), originalBytes.toString('utf8'))
  assert.ok(requestedRoutes[1].startsWith('/api/media?path='))

  // 3. Remote image even with quality='preview' -> /api/media?path=... (never /api/preview)
  const imgRes = await worker.request('review.mediaChunk', {
    absPath: '/remote/outputs/KHR248-IMG.png',
    offset: 0,
    length: 4096,
    quality: 'preview'
  })
  assert.equal(imgRes.ok, true)
  assert.equal(imgRes.previewActive, false)
  assert.equal(imgRes.contentType, 'image/png')
  assert.ok(requestedRoutes[2].startsWith('/api/media?path='))

  // 4. Remote /api/preview 404 falls back cleanly to /api/media, while 403 surfaces immediately
  const fbRes = await worker.request('review.mediaChunk', {
    absPath: '/remote/outputs/FALLBACK_404.mp4',
    offset: 0,
    length: 4096,
    quality: 'preview'
  })
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.previewActive, false)
  assert.equal(Buffer.from(fbRes.base64 || '', 'base64').toString('utf8'), originalBytes.toString('utf8'))

  const forbidRes = await worker.request('review.mediaChunk', {
    absPath: '/remote/outputs/FORBIDDEN.mp4',
    offset: 0,
    length: 4096,
    quality: 'preview'
  })
  assert.equal(forbidRes.ok, false)
  assert.equal(forbidRes.statusCode, 403)

  await worker.deactivate()
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined

  // 5. Local mode reads real studio MP4 straight from disk without making HTTP media requests
  const ws = makeTempDir('pod-375-local-disk-')
  const localMp4 = path.join(ws, 'LOCAL_DIRECT.mp4')
  const localDiskContent = Buffer.from('DIRECT_LOCAL_DISK_BYTES_INSTANT', 'utf8')
  fs.writeFileSync(localMp4, localDiskContent)

  let localHttpMediaCalls = 0
  const localUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (reqUrl.pathname === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'LOCAL_DIRECT.mp4',
                batch: 'phase3b_final',
                relPath: 'phase3b_final/LOCAL_DIRECT.mp4',
                absPath: localMp4,
                sizeMB: 0.01
              }
            ],
            decisions: {},
            defectCatalog: [],
            memory: null,
            paths: {}
          })
        )
        return
      }
      if (reqUrl.pathname === '/api/memory') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, analysis: null, negativeMemoryMd: '', skillProposalsMd: '', paths: {} }))
        return
      }
      if (reqUrl.pathname === '/api/siblings') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, items: [] }))
        return
      }
      if (reqUrl.pathname === '/api/media' || reqUrl.pathname === '/api/preview' || reqUrl.pathname === '/media') {
        localHttpMediaCalls += 1
        res.writeHead(500)
        res.end('Should not be hit in local direct mode')
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const localHost = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: localUrl }
  })
  const localWorker = await mountWorker(workerModule, { host: localHost })
  const localLoaded = await localWorker.request('review.loadAll')
  assert.equal(localLoaded.online, true)
  const localChunk = await localWorker.request('review.mediaChunk', {
    absPath: localMp4,
    offset: 0,
    length: 4096,
    quality: 'preview'
  })
  assert.equal(localChunk.ok, true)
  assert.equal(localChunk.previewActive, false)
  assert.equal(
    Buffer.from(localChunk.base64 || '', 'base64').toString('utf8'),
    localDiskContent.toString('utf8')
  )
  assert.equal(localHttpMediaCalls, 0)
  await localWorker.deactivate()
})

test('Item 375: worker reuses persistent keep-alive HTTP/HTTPS agents (maxSockets=8) over single TCP socket', async () => {
  const agentsA = workerModule.getKeepAliveAgents()
  const agentsB = workerModule.getKeepAliveAgents()
  assert.ok(agentsA.httpAgent)
  assert.ok(agentsA.httpsAgent)
  assert.equal(agentsA.httpAgent, agentsB.httpAgent)
  assert.equal(agentsA.httpsAgent, agentsB.httpsAgent)
  assert.equal(agentsA.httpAgent?.keepAlive, true)
  assert.equal(agentsA.httpAgent?.maxSockets, 8)
  assert.equal(agentsA.httpsAgent?.keepAlive, true)
  assert.equal(agentsA.httpsAgent?.maxSockets, 8)

  const payload = Buffer.alloc(6 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = 0x41
  const observedSockets = new Set<unknown>()
  const observedConnHeaders: string[] = []

  const url = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const sock = (req as unknown as { socket?: unknown }).socket
      if (sock) observedSockets.add(sock)
      observedConnHeaders.push(String(req.headers.connection || ''))
      const range = String(req.headers.range || '')
      const m = /^bytes=(\d+)-(\d+)$/.exec(range)
      const start = m ? Number(m[1]) : 0
      const end = m ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1
      const slice = payload.subarray(start, end + 1)
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length,
        'X-Review-Preview': '0'
      })
      res.end(slice)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: url }
  })
  const worker = await mountWorker(workerModule, { host })

  for (let i = 0; i < 6; i += 1) {
    const chunk = await worker.request('review.mediaChunk', {
      absPath: '/virtual/not-on-disk.mp4',
      offset: i * 1024,
      length: 1024,
      quality: 'original'
    })
    assert.equal(chunk.ok, true)
    assert.equal(chunk.bytesRead, 1024)
  }

  // All 6 sequential chunks reused the exact same keep-alive TCP socket (no Connection: close)
  assert.equal(observedSockets.size, 1)
  assert.ok(observedConnHeaders.every((h) => h.toLowerCase() !== 'close'))
  await worker.deactivate()
})

test('Item 375: parallel 4-way chunk fetcher, abort cancellation, LRU 12-item/40MB cache, and next-3 prefetch selection', async () => {
  // 1. Parallel 4-way chunking: chunk 0 first, then remaining 8 chunks at concurrency=4, out-of-order reassembly
  const chunkSize = 1024
  const totalChunks = 9
  const fullBuf = Buffer.alloc(chunkSize * totalChunks)
  for (let i = 0; i < fullBuf.length; i += 1) fullBuf[i] = i % 251

  let inflight = 0
  let maxInflight = 0
  let chunk0Finished = false
  let nonZeroStartedBeforeChunk0 = false
  const progressEvents: Array<[number, number, boolean]> = []

  const mockFetchChunk = async (input: ReviewMediaChunkInput): Promise<ReviewMediaChunkResponse> => {
    if (input.offset > 0 && !chunk0Finished) {
      nonZeroStartedBeforeChunk0 = true
    }
    inflight += 1
    if (inflight > maxInflight) maxInflight = inflight
    // Deliberately reverse latency so later chunks resolve BEFORE earlier ones
    const chunkIdx = Math.floor(input.offset / chunkSize)
    const delayMs = input.offset === 0 ? 10 : Math.max(2, (totalChunks - chunkIdx) * 4)
    await new Promise((r) => setTimeout(r, delayMs))
    inflight -= 1
    if (input.offset === 0) chunk0Finished = true

    const slice = fullBuf.subarray(input.offset, Math.min(fullBuf.length, input.offset + (input.length || chunkSize)))
    return {
      ok: true,
      base64: slice.toString('base64'),
      start: input.offset,
      end: input.offset + slice.length - 1,
      bytesRead: slice.length,
      totalSize: fullBuf.length,
      contentType: 'video/mp4',
      done: input.offset + slice.length >= fullBuf.length,
      statusCode: 206,
      previewActive: input.quality === 'preview'
    }
  }

  const res = await fetchMediaChunksParallel({
    absPath: '/remote/test.mp4',
    quality: 'preview',
    chunkBytes: chunkSize,
    concurrency: 4,
    fetchChunk: mockFetchChunk,
    decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64')),
    onProgress: (loaded, total, previewActive) => {
      progressEvents.push([loaded, total, previewActive])
    }
  })

  assert.equal(nonZeroStartedBeforeChunk0, false)
  assert.equal(maxInflight, 4)
  assert.equal(res.previewActive, true)
  assert.equal(res.totalBytes, fullBuf.length)
  assert.deepEqual(Buffer.concat(res.chunks), fullBuf)
  assert.equal(progressEvents[progressEvents.length - 1]?.[0], fullBuf.length)
  assert.equal(progressEvents[progressEvents.length - 1]?.[2], true)

  // 2. Abort cancellation stops issuing further chunks cleanly
  let abortNow = false
  let abortedCalls = 0
  let caughtAbort = false
  try {
    await fetchMediaChunksParallel({
      absPath: '/remote/abort.mp4',
      quality: 'preview',
      chunkBytes: chunkSize,
      concurrency: 4,
      fetchChunk: async (inp) => {
        abortedCalls += 1
        const r = await mockFetchChunk(inp)
        if (inp.offset === 0) abortNow = true
        return r
      },
      decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64')),
      shouldAbort: () => abortNow
    })
  } catch (err) {
    caughtAbort = err instanceof MediaLoadAbortedError
  }
  assert.equal(caughtAbort, true)
  assert.equal(abortedCalls, 1)

  // 3. LRU Cache: keyed by absPath::quality, enforces max 12 items & 40 MB budget, protects active keys, revokes evicted
  const revoked: string[] = []
  const cache = new MediaLruCache<string>({
    maxItems: 12,
    maxBytes: 40 * 1024 * 1024,
    onEvict: (entry) => revoked.push(entry.value)
  })
  const keyPrev = mediaCacheKey('/v/1.mp4', 'preview')
  const keyOrig = mediaCacheKey('/v/1.mp4', 'original')
  assert.notEqual(keyPrev, keyOrig)

  // Insert 13 small items while protecting item 1 -> item 2 (oldest unprotected) is evicted
  const protectedKeys = new Set<string>([mediaCacheKey('/v/1.mp4', 'preview')])
  for (let i = 1; i <= 13; i += 1) {
    cache.set(
      mediaCacheKey(`/v/${i}.mp4`, 'preview'),
      `blob:${i}`,
      1024 * 1024,
      { previewActive: true, contentType: 'video/mp4' },
      protectedKeys
    )
  }
  assert.equal(cache.size, 12)
  assert.equal(cache.has(mediaCacheKey('/v/1.mp4', 'preview')), true)
  assert.equal(cache.has(mediaCacheKey('/v/2.mp4', 'preview')), false)
  assert.deepEqual(revoked, ['blob:2'])

  // Enforce 40 MB byte budget: inserting three 16 MB originals evicts oldest until <= 40 MB
  cache.clear()
  revoked.length = 0
  const mb16 = 16 * 1024 * 1024
  cache.set(mediaCacheKey('/big/1.mp4', 'original'), 'blob:big1', mb16, { previewActive: false, contentType: 'video/mp4' })
  cache.set(mediaCacheKey('/big/2.mp4', 'original'), 'blob:big2', mb16, { previewActive: false, contentType: 'video/mp4' })
  cache.set(mediaCacheKey('/big/3.mp4', 'original'), 'blob:big3', mb16, { previewActive: false, contentType: 'video/mp4' })
  assert.equal(cache.size, 2)
  assert.ok(cache.bytes <= 40 * 1024 * 1024)
  assert.deepEqual(revoked, ['blob:big1'])

  // 4. Next-3 video prefetch target selection skips images & duplicates
  const sampleItems: ReviewItem[] = [
    { name: 'v1.mp4', batch: 'b', relPath: 'b/v1.mp4', absPath: '/p/v1.mp4', sizeMB: 10, mediaType: 'video' },
    { name: 'img1.png', batch: 'b', relPath: 'b/img1.png', absPath: '/p/img1.png', sizeMB: 2, mediaType: 'image' },
    { name: 'v2.mp4', batch: 'b', relPath: 'b/v2.mp4', absPath: '/p/v2.mp4', sizeMB: 10, mediaType: 'video' },
    { name: 'v2_dup.mp4', batch: 'b', relPath: 'b/v2_dup.mp4', absPath: '/p/v2.mp4', sizeMB: 10, mediaType: 'video' },
    { name: 'v3.mp4', batch: 'b', relPath: 'b/v3.mp4', absPath: '/p/v3.mp4', sizeMB: 10, mediaType: 'video' },
    { name: 'v4.mp4', batch: 'b', relPath: 'b/v4.mp4', absPath: '/p/v4.mp4', sizeMB: 10, mediaType: 'video' },
    { name: 'v5.mp4', batch: 'b', relPath: 'b/v5.mp4', absPath: '/p/v5.mp4', sizeMB: 10, mediaType: 'video' }
  ]
  const next3 = pickNextPrefetchVideos(sampleItems, 'b/v1.mp4', 3)
  assert.deepEqual(
    next3.map((x) => x.name),
    ['v2.mp4', 'v3.mp4', 'v4.mp4']
  )
})

test('R1 P1-4: pre-aborted and mid-flight aborted httpRequest reject cleanly without uncaughtException', async () => {
  // 1. Pre-aborted AbortSignal must reject BEFORE creating request and emit zero uncaughtException
  const acPre = new AbortController()
  acPre.abort()
  let preErr: unknown = null
  try {
    await workerModule.httpRequest('http://127.0.0.1:1/never-opened', {
      signal: acPre.signal,
      timeoutMs: 2000
    })
  } catch (err) {
    preErr = err
  }
  assert.ok(preErr instanceof Error)
  assert.match(preErr.message, /aborted/i)

  // 2. Mid-flight abort against a stalling server rejects cleanly without uncaughtException
  const hangUrl = await new Promise<string>((resolve) => {
    server = http.createServer((_req, _res) => {
      // Intentionally never respond so AbortSignal cancels mid-flight
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}/hang`)
    })
  })

  const acMid = new AbortController()
  const reqPromise = workerModule.httpRequest(hangUrl, {
    signal: acMid.signal,
    timeoutMs: 10_000
  })
  setTimeout(() => acMid.abort(), 20)
  let midErr: unknown = null
  try {
    await reqPromise
  } catch (err) {
    midErr = err
  }
  assert.ok(midErr instanceof Error)
  assert.match(midErr.message, /aborted/i)
  await new Promise((r) => setTimeout(r, 25))
})

test('R1 P2-1: fetchMediaChunksParallel settles immediately on AbortSignal without waiting for hung IPC', async () => {
  const chunkSize = 1024
  const ac = new AbortController()
  const startedAt = Date.now()

  const fetchHung = async (input: ReviewMediaChunkInput): Promise<ReviewMediaChunkResponse> => {
    if (input.offset === 0) {
      return {
        ok: true,
        base64: Buffer.alloc(chunkSize).toString('base64'),
        start: 0,
        end: chunkSize - 1,
        bytesRead: chunkSize,
        totalSize: chunkSize * 4,
        contentType: 'video/mp4',
        done: false,
        statusCode: 206,
        previewActive: true
      }
    }
    // Simulate hung 35s IPC call that never resolves
    return await new Promise<ReviewMediaChunkResponse>(() => {})
  }

  setTimeout(() => ac.abort(), 25)
  let caught: unknown = null
  try {
    await fetchMediaChunksParallel({
      absPath: '/remote/hung.mp4',
      quality: 'preview',
      chunkBytes: chunkSize,
      concurrency: 4,
      fetchChunk: fetchHung,
      decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64')),
      abortSignal: ac.signal
    })
  } catch (err) {
    caught = err
  }
  const elapsedMs = Date.now() - startedAt
  assert.ok(caught instanceof MediaLoadAbortedError)
  assert.ok(elapsedMs < 500, `Expected immediate abort settlement (<500ms), took ${elapsedMs}ms`)
})

test('R1 P2-2: worker and fetchMediaChunksParallel reject truncated short reads and mid-transfer size changes', async () => {
  // 1. Worker rejects 206 whose body length is shorter than Content-Range span
  const truncUrl = await new Promise<string>((resolve) => {
    server = http.createServer((_req, res) => {
      const partial = Buffer.from('ONLY_20_BYTES_HERE!!', 'utf8')
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-99/200',
        'Content-Length': partial.length,
        'X-Review-Preview': '1'
      })
      res.end(partial)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: truncUrl }
  })
  const worker = await mountWorker(workerModule, { host })
  const badChunk = await worker.request('review.mediaChunk', {
    absPath: '/virtual/trunc.mp4',
    offset: 0,
    length: 100,
    quality: 'original'
  })
  assert.equal(badChunk.ok, false)
  assert.equal(badChunk.statusCode, 502)
  await worker.deactivate()

  // 2. fetchMediaChunksParallel rejects when chunk 1 is shorter than expected reqLen
  const chunkSize = 1024
  let truncErr: unknown = null
  try {
    await fetchMediaChunksParallel({
      absPath: '/remote/shrunk.mp4',
      quality: 'preview',
      chunkBytes: chunkSize,
      concurrency: 4,
      fetchChunk: async (inp) => {
        if (inp.offset === 0) {
          return {
            ok: true,
            base64: Buffer.alloc(chunkSize).toString('base64'),
            start: 0,
            end: chunkSize - 1,
            bytesRead: chunkSize,
            totalSize: chunkSize * 2,
            contentType: 'video/mp4',
            done: false,
            statusCode: 206,
            previewActive: true
          }
        }
        // Return only half of expected chunk 1
        return {
          ok: true,
          base64: Buffer.alloc(chunkSize / 2).toString('base64'),
          start: chunkSize,
          end: chunkSize + chunkSize / 2 - 1,
          bytesRead: chunkSize / 2,
          totalSize: chunkSize * 2,
          contentType: 'video/mp4',
          done: true,
          statusCode: 206,
          previewActive: true
        }
      },
      decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64'))
    })
  } catch (err) {
    truncErr = err
  }
  assert.ok(truncErr instanceof Error)
  assert.match(truncErr.message, /truncated/i)

  // 3. fetchMediaChunksParallel rejects when totalSize drifts mid-transfer
  let driftErr: unknown = null
  try {
    await fetchMediaChunksParallel({
      absPath: '/remote/drift.mp4',
      quality: 'preview',
      chunkBytes: chunkSize,
      concurrency: 4,
      fetchChunk: async (inp) => ({
        ok: true,
        base64: Buffer.alloc(chunkSize).toString('base64'),
        start: inp.offset,
        end: inp.offset + chunkSize - 1,
        bytesRead: chunkSize,
        totalSize: inp.offset === 0 ? chunkSize * 2 : chunkSize * 3,
        contentType: 'video/mp4',
        done: inp.offset > 0,
        statusCode: 206,
        previewActive: true
      }),
      decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64'))
    })
  } catch (err) {
    driftErr = err
  }
  assert.ok(driftErr instanceof Error)
  assert.match(driftErr.message, /size changed/i)
})

test('R1 P2-3: MediaLruCache strictly enforces 40 MiB cap for oversized single items and saturated protected sets', () => {
  const max40 = 40 * 1024 * 1024
  const revoked: string[] = []
  const cache = new MediaLruCache<string>({
    maxItems: 12,
    maxBytes: max40,
    onEvict: (entry) => revoked.push(entry.value)
  })

  // 1. Single 45 MiB item exceeds 40 MiB cap -> rejected cleanly, cache stays <= 40 MiB
  const storedHuge = cache.set(
    mediaCacheKey('/huge.mp4', 'original'),
    'blob:huge',
    45 * 1024 * 1024,
    { previewActive: false, contentType: 'video/mp4' }
  )
  assert.equal(storedHuge, false)
  assert.equal(cache.size, 0)
  assert.equal(cache.bytes, 0)

  // 2. Protected 32 MiB + new 16 MiB = 48 MiB > 40 MiB -> skip caching new item rather than violating cap
  const mb16 = 16 * 1024 * 1024
  const kA = mediaCacheKey('/deckA.mp4', 'original')
  const kB = mediaCacheKey('/deckB.mp4', 'original')
  const kC = mediaCacheKey('/deckC.mp4', 'original')
  assert.equal(cache.set(kA, 'blob:A', mb16, { previewActive: false, contentType: 'video/mp4' }), true)
  assert.equal(cache.set(kB, 'blob:B', mb16, { previewActive: false, contentType: 'video/mp4' }), true)
  const storedC = cache.set(
    kC,
    'blob:C',
    mb16,
    { previewActive: false, contentType: 'video/mp4' },
    new Set([kA, kB])
  )
  assert.equal(storedC, false)
  assert.equal(cache.size, 2)
  assert.equal(cache.bytes, 32 * 1024 * 1024)
  assert.ok(cache.bytes <= max40)
  assert.deepEqual(revoked, [])
})

test('R2 P2-1: review.mediaAbort immediately destroys in-flight worker HTTP socket and fetchMediaChunksParallel notifies abort', async () => {
  let reqReceivedResolve!: () => void
  const reqReceived = new Promise<void>((r) => {
    reqReceivedResolve = r
  })
  let serverSocketClosed = false

  const hangUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, _res) => {
      const sock = (req as unknown as { socket?: { on?: (ev: string, fn: () => void) => void } }).socket
      sock?.on?.('close', () => {
        serverSocketClosed = true
      })
      reqReceivedResolve()
      // Intentionally hang response so review.mediaAbort must destroy the underlying socket
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: hangUrl }
  })
  const worker = await mountWorker(workerModule, { host })

  const startedAt = Date.now()
  const chunkPromise = worker.request('review.mediaChunk', {
    absPath: '/virtual/hang-cancel.mp4',
    offset: 0,
    length: 4096,
    quality: 'original',
    requestId: 'req_r2_cancel_1'
  })

  await reqReceived
  const abortRes = await worker.request('review.mediaAbort', { requestId: 'req_r2_cancel_1' })
  assert.equal(abortRes.ok, true)
  assert.equal(abortRes.aborted, 1)

  const chunkRes = await chunkPromise
  const elapsedMs = Date.now() - startedAt
  assert.equal(chunkRes.ok, false)
  assert.equal(chunkRes.statusCode, 499)
  assert.ok(elapsedMs < 1000, `Expected immediate socket cancel (<1000ms), took ${elapsedMs}ms`)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(serverSocketClosed, true)

  // Verify fetchMediaChunksParallel invokes onAbortRequest(requestId) when AbortSignal fires
  const abortedIds: string[] = []
  const ac = new AbortController()
  setTimeout(() => ac.abort(), 15)
  let gotAbortErr = false
  try {
    await fetchMediaChunksParallel({
      absPath: '/virtual/hang.mp4',
      quality: 'preview',
      chunkBytes: 1024,
      requestId: 'req_r2_panel_9',
      abortSignal: ac.signal,
      onAbortRequest: (rid) => abortedIds.push(rid),
      fetchChunk: () => new Promise<ReviewMediaChunkResponse>(() => {}),
      decodeBase64: (b64) => new Uint8Array(Buffer.from(b64, 'base64'))
    })
  } catch (err) {
    gotAbortErr = err instanceof MediaLoadAbortedError
  }
  assert.equal(gotAbortErr, true)
  assert.deepEqual(abortedIds, ['req_r2_panel_9'])

  await worker.deactivate()
})

test('R2 P2-2: worker rejects HTTP 206 missing or mismatched Content-Range and local file short reads', async () => {
  // 1. HTTP 206 with missing Content-Range or mismatched start offset -> 502 fail closed
  const bad206Url = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const p = reqUrl.searchParams.get('path') || reqUrl.searchParams.get('p') || ''
      const body = Buffer.from('0123456789', 'utf8')
      if (p.includes('no-range-hdr')) {
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Length': body.length
        })
        res.end(body)
        return
      }
      if (p.includes('wrong-offset')) {
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 10-19/100',
          'Content-Length': body.length
        })
        res.end(body)
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: bad206Url }
  })
  const worker = await mountWorker(workerModule, { host })

  const rMissing = await worker.request('review.mediaChunk', {
    absPath: '/virtual/no-range-hdr.mp4',
    offset: 0,
    length: 1024,
    quality: 'original'
  })
  assert.equal(rMissing.ok, false)
  assert.equal(rMissing.statusCode, 502)

  const rWrongOff = await worker.request('review.mediaChunk', {
    absPath: '/virtual/wrong-offset.mp4',
    offset: 0,
    length: 1024,
    quality: 'original'
  })
  assert.equal(rWrongOff.ok, false)
  assert.equal(rWrongOff.statusCode, 502)

  await worker.deactivate()
  await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined

  // 2. Local direct disk short read fails closed with 502 instead of returning truncated bytes
  const ws = makeTempDir('pod-r2-shortread-')
  const localMp4 = path.join(ws, 'SHRINK.mp4')
  fs.writeFileSync(localMp4, Buffer.alloc(4096))

  const localUrl = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (reqUrl.pathname === '/api/items') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            items: [
              {
                name: 'SHRINK.mp4',
                batch: 'phase3b_final',
                relPath: 'phase3b_final/SHRINK.mp4',
                absPath: localMp4,
                sizeMB: 0.01
              }
            ],
            decisions: {},
            defectCatalog: [],
            memory: null,
            paths: {}
          })
        )
        return
      }
      if (reqUrl.pathname === '/api/memory') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, analysis: null, negativeMemoryMd: '', skillProposalsMd: '', paths: {} }))
        return
      }
      if (reqUrl.pathname === '/api/siblings') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, items: [] }))
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const localHost = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: localUrl }
  })
  const localWorker = await mountWorker(workerModule, { host: localHost })
  const loaded = await localWorker.request('review.loadAll')
  assert.equal(loaded.online, true)

  const realOpen = fs.promises.open
  const fsPromisesRec = fs.promises as unknown as { open: typeof fs.promises.open }
  fsPromisesRec.open = (async (p: string, flags: string | number) => {
    const realFh = await realOpen(p, flags)
    let firstReadDone = false
    return {
      stat: () => realFh.stat(),
      read: async (buf: Buffer, off: number, len: number, pos: number | null) => {
        if (!firstReadDone) {
          firstReadDone = true
          // Return only half of requested bytes, then EOF on next call (simulating truncated/shrunk file)
          return await realFh.read(buf, off, Math.min(512, len), pos)
        }
        return { bytesRead: 0, buffer: buf }
      },
      close: () => realFh.close()
    }
  }) as typeof fs.promises.open

  try {
    const shortRes = await localWorker.request('review.mediaChunk', {
      absPath: localMp4,
      offset: 0,
      length: 4096,
      quality: 'original'
    })
    assert.equal(shortRes.ok, false)
    assert.equal(shortRes.statusCode, 502)
  } finally {
    fsPromisesRec.open = realOpen
    await localWorker.deactivate()
  }
})

test('R2 New P2: BlobUrlSlotTracker refcounts shared uncached Blob URLs and never revokes prematurely', () => {
  const revoked: string[] = []
  const cachedUrls = new Set<string>()
  const tracker = new BlobUrlSlotTracker<'single' | 'compareA' | 'compareB'>({
    onRevoke: (u) => revoked.push(u),
    isCached: (u) => cachedUrls.has(u)
  })

  // 1. Same uncached URL bound in both single and compareB (refCount = 2)
  tracker.bindSlot('single', '/big.mp4::original', 'blob:shared-big')
  tracker.bindSlot('compareB', '/big.mp4::original', 'blob:shared-big')
  assert.equal(tracker.refCount('blob:shared-big'), 2)

  // Superseded late load calling releaseIfUnused must NOT revoke while still bound
  assert.equal(tracker.releaseIfUnused('blob:shared-big'), false)
  assert.deepEqual(revoked, [])

  // Switching single to another item drops refCount 2 -> 1 -> STILL NOT revoked!
  tracker.bindSlot('single', '/other.mp4::original', 'blob:other')
  assert.equal(tracker.refCount('blob:shared-big'), 1)
  assert.deepEqual(revoked, [])

  // Unbinding compareB drops refCount 1 -> 0 -> NOW revoked cleanly once!
  tracker.unbindSlot('compareB')
  assert.equal(tracker.refCount('blob:shared-big'), 0)
  assert.deepEqual(revoked, ['blob:shared-big'])

  // 2. Cached URL is NOT revoked when unbound, and IS revoked once evicted from cache
  cachedUrls.add('blob:cached')
  tracker.bindSlot('compareA', '/c.mp4::preview', 'blob:cached')
  tracker.unbindSlot('compareA')
  assert.deepEqual(revoked, ['blob:shared-big'])
  cachedUrls.delete('blob:cached')
  assert.equal(tracker.releaseIfUnused('blob:cached'), true)
  assert.deepEqual(revoked, ['blob:shared-big', 'blob:cached'])
})

test('R3 P2-1: review.mediaAbort arriving before settings resolve cancels cleanly without launching stale HTTP request', async () => {
  let httpRequestsSeen = 0
  const url = await new Promise<string>((resolve) => {
    server = http.createServer((_req, res) => {
      httpRequestsSeen += 1
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 4 })
      res.end('DATA')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  let releaseSettings!: () => void
  const settingsGate = new Promise<void>((r) => {
    releaseSettings = r
  })
  let settingsEntered!: () => void
  const settingsStarted = new Promise<void>((r) => {
    settingsEntered = r
  })

  // Directly activate worker with a custom async settings.get gate so we deterministically
  // deliver review.mediaAbort WHILE getStudioUrl(orca) is awaiting settings.get!
  const handlers = new Map<string, (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>>()
  const fakeOrca = {
    log: () => {},
    settings: {
      get: async () => {
        settingsEntered()
        await settingsGate
        return url
      },
      set: async () => {},
      onDidChange: () => ({ dispose: () => {} })
    },
    storage: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
      onDidChange: () => ({ dispose: () => {} })
    },
    panels: {
      handle: (name: string, fn: (input: unknown, ctx: { signal?: AbortSignal }) => Promise<unknown>) => {
        handlers.set(name, fn)
        return { dispose: () => handlers.delete(name) }
      }
    }
  }
  workerModule.default(fakeOrca as unknown as Parameters<typeof workerModule.default>[0])

  try {
    const mediaChunkHandler = handlers.get('review.mediaChunk')!
    const mediaAbortHandler = handlers.get('review.mediaAbort')!
    assert.ok(mediaChunkHandler)
    assert.ok(mediaAbortHandler)

    // Start mediaChunk — it registers requestId synchronously, then blocks inside settings.get()
    const chunkPromise = mediaChunkHandler(
      {
        absPath: '/virtual/pre-settings-abort.mp4',
        offset: 0,
        length: 1024,
        quality: 'original',
        requestId: 'req_r3_presettings_1'
      },
      {}
    ) as Promise<ReviewMediaChunkResponse>

    await settingsStarted
    // Abort BEFORE settings.get resolves!
    const abortRes = (await mediaAbortHandler(
      { requestId: 'req_r3_presettings_1' },
      {}
    )) as { ok: boolean; aborted: number }
    assert.equal(abortRes.ok, true)
    assert.equal(abortRes.aborted, 1)

    releaseSettings()
    const chunkRes = await chunkPromise
    assert.equal(chunkRes.ok, false)
    assert.equal(chunkRes.statusCode, 499)
    assert.equal(httpRequestsSeen, 0, 'Must NEVER launch HTTP request after pre-settings abort!')
  } finally {
    workerModule.deactivate()
  }
})

test('R3 P2-2: worker strictly rejects HTTP 206 oversized slice (1100 vs 1024) and unknown /* Content-Range total', async () => {
  const url = await new Promise<string>((resolve) => {
    server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const p = reqUrl.searchParams.get('path') || reqUrl.searchParams.get('p') || ''
      if (p.includes('oversized-206')) {
        const body = Buffer.alloc(1100)
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 0-1099/4096',
          'Content-Length': body.length
        })
        res.end(body)
        return
      }
      if (p.includes('star-total-206')) {
        const body = Buffer.alloc(1024)
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 0-1023/*',
          'Content-Length': body.length
        })
        res.end(body)
        return
      }
      if (p.includes('short-slice-206')) {
        // Server returns 500 bytes when 1024 were requested out of a 4096-byte file
        const body = Buffer.alloc(500)
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 0-499/4096',
          'Content-Length': body.length
        })
        res.end(body)
        return
      }
      res.writeHead(404)
      res.end('Not found')
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server!.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })

  const host = mockHost({
    capabilities: ['settings:own', 'storage:own'],
    settings: { studioUrl: url }
  })
  const worker = await mountWorker(workerModule, { host })

  const rOver = await worker.request('review.mediaChunk', {
    absPath: '/virtual/oversized-206.mp4',
    offset: 0,
    length: 1024,
    quality: 'original'
  })
  assert.equal(rOver.ok, false)
  assert.equal(rOver.statusCode, 502)

  const rStar = await worker.request('review.mediaChunk', {
    absPath: '/virtual/star-total-206.mp4',
    offset: 0,
    length: 1024,
    quality: 'original'
  })
  assert.equal(rStar.ok, false)
  assert.equal(rStar.statusCode, 502)

  const rShort = await worker.request('review.mediaChunk', {
    absPath: '/virtual/short-slice-206.mp4',
    offset: 0,
    length: 1024,
    quality: 'original'
  })
  assert.equal(rShort.ok, false)
  assert.equal(rShort.statusCode, 502)

  await worker.deactivate()
})

test('R3 P2-3: concurrent shared uncached Blob URL leases prevent stale consumer from revoking before active consumer binds', async () => {
  const revoked: string[] = []
  const tracker = new BlobUrlSlotTracker<'single' | 'compareB'>({
    onRevoke: (u) => revoked.push(u),
    isCached: () => false
  })
  const inflight = new Map<string, SharedInflightRecord>()

  let resolveLoad!: (entry: MediaCacheEntry<string>) => void
  const createShared = (onEntryReady: (e: MediaCacheEntry<string>) => void): SharedInflightRecord => ({
    promise: new Promise<MediaCacheEntry<string>>((resolve) => {
      resolveLoad = (e) => {
        onEntryReady(e)
        resolve(e)
      }
    }),
    controller: new AbortController(),
    requestId: 'req_shared_1',
    waiters: 1
  })

  const key = mediaCacheKey('/oversized-50mb.mp4', 'original')
  // Two concurrent consumers await the exact same uncached shared load
  const pConsumer1Stale = runSharedLeasedBlobLoad(inflight, tracker, key, createShared)
  const pConsumer2Active = runSharedLeasedBlobLoad(inflight, tracker, key, createShared)

  const uncachedEntry: MediaCacheEntry<string> = {
    key,
    value: 'blob:oversized-50mb',
    byteSize: 50 * 1024 * 1024,
    previewActive: false,
    contentType: 'video/mp4'
  }
  resolveLoad(uncachedEntry)

  // Consumer 1 (stale) wakes up FIRST and immediately releases its lease WITHOUT binding
  const res1 = await pConsumer1Stale
  assert.equal(tracker.refCount('blob:oversized-50mb'), 2)
  res1.releaseLease()
  // Consumer 2's lease MUST still protect blob:oversized-50mb from premature revocation!
  assert.equal(tracker.refCount('blob:oversized-50mb'), 1)
  assert.deepEqual(revoked, [])

  // Consumer 2 (active) wakes up NEXT, binds slot, then releases its handoff lease
  const res2 = await pConsumer2Active
  tracker.bindSlot('compareB', res2.entry.key, res2.entry.value)
  res2.releaseLease()
  assert.equal(tracker.refCount('blob:oversized-50mb'), 1)
  assert.deepEqual(revoked, [])

  // Once compareB finally unbinds, URL is cleanly revoked exactly once
  tracker.unbindSlot('compareB')
  assert.equal(tracker.refCount('blob:oversized-50mb'), 0)
  assert.deepEqual(revoked, ['blob:oversized-50mb'])
})
