# POD 审片台 V3（Orca Panel Plugin）

在 Orca 顶栏提供专业三栏审片工作台（**`v0.2.0`**，对标 Frame.io / Kitsu / Linear 视觉与交互工艺），100% 兼容本地 Review Studio V2（默认 `http://127.0.0.1:8765/`）的 `/api/items`（含 `/api/state` 回退）与 `/api/decision` 数据契约。

## V3 核心能力

1. **专业三栏 Studio 布局（自适应宽/窄屏、零双滚动条）**
   - **左栏（250px 素材导航树）**：自动按分组折叠（`自制成片 · phase3b_final`、`H4 静图 · h4_statics`、`竞品对标 · competitor_videos_for_review`），支持实时搜索、状态/媒体类型筛选胶囊（全部 / 待审 / Go / Fix / Reject / 视频 / 静图）、SKU 与平台徽章、审批圆点、已打标数，以及底部批统计分段进度条。
   - **中栏（高工艺播放器 + 工具栏 + 时间轴评论轨）**：
     - **TikTok / Meta 安全区透明蒙版一键开关**：按实际渲染 9:16 画面像素坐标精确叠绘 TikTok 右侧互动栏（`x > 948`）与底部字幕/按钮警戒区（`y > 1480`），以及 Meta Reels 警戒区。
     - **画布 Loupe 缩放（`1× / 2× / 4×` 平移拖动）**：直接放大检查球衣号码、车牌拼写、手部细节与毛毯纹路，双击复位。
     - **精细播控**：`0.5× / 1× / 1.5× / 2×` 变速、逐帧进退（`←/→` ±1/30s）、`0–3s Hook` A/B 循环区间高亮。
     - **Frame.io 同款时间轴打点评论轨**：进度条上方展示彩色时间戳图钉（悬停预览、点击秒跳、「当前秒打点」自动抓 `MM:SS.s`），并自动同步保存至 `8765` 的 `timestampSec` + `note`。
     - **双片同步对比模式（Side-by-Side Compare）**：左屏自选任意竞品原视频（默认优先 `v1_mogcustom_game_day.mp4`），右屏放自制成片，支持同步播放/暂停、同步归零、统一进度条拖动与独立 A/B 静音切换。
   - **右栏（340px 3-Tab 审片与情报面板）**：
     - **Tab 1「审片与批注」**：三态分段判定按钮（`Go [G]` / `Fix [F]` / `Reject [R]`）、快捷键提示、分组缺陷标签 + 高频一键打标、时间轴打点列表、防抖自动保存备注。
     - **Tab 2「QC & 参数」**：分辨率/时长/体积/编码/声学参数、完整 64 位 SHA-256 一键复制、只读解析同批次 `MANIFEST_3B_DELIVERY.json` 与 `QC_V3_R2_FINAL_REVIEW.md` / `QC_V3_FINAL_REVIEW.md` 结论、历史审片记录。
     - **Tab 3「避坑 & 提案」**：实时展示 `NEGATIVE_MEMORY` 活跃避坑规则与 `SKILL_ITERATION_PROPOSALS` 提案卡片（含优先级徽章、命中案例与一键复制给 AI / 采纳 / 忽略）。

## 架构与权限

- **Node Worker（`src/worker.ts`）**：代理 `127.0.0.1:8765` 的 `/api/items`（支持 `/api/state` 回退）、`/api/memory`、`/api/decision`、`/api/proposal-status`、`/api/export-md` 及 512 KiB HTTP `Range` 分片媒体流；并在不改动 `serve_review.py` 的前提下，自动只读发现同工作区 `h4_statics` / `competitor_videos_for_review` 媒体与批次 `MANIFEST` / `QC_V3` 报告（严格路径白名单）。
- **HTML Panel（`src/panel.html` + `src/panel.ts` + `src/studio-logic.ts` + `src/icons.ts`）**：零外部 CDN 依赖，全部使用统一 stroke-width 内联 Lucide SVG 图标与语义化 Design Tokens，完全满足 Orca CSP。
- **最小权限声明**：仅申请 `settings:own` 与 `storage:own`。

## 验证与安装

```bash
orca plugin validate tools/orca-pod-review-plugin
orca plugin check tools/orca-pod-review-plugin
orca plugin test tools/orca-pod-review-plugin
```

安装更新（需老板核对指纹后自行执行 `--approve`）：

```bash
orca plugin install /绝对路径/tools/orca-pod-review-plugin
```
