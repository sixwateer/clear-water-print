# HTML 版深度代码审查报告

- 审查日期：2026-12-10
- 审查范围（只读）：
  - `02_HTML版/batch_build/`：batch_module.js（1071 行）、lama_engine.js（659 行）、build_batch.py、patch_sources.py、flow_gate.js、preview_section.html、batch_ui.html、batch_style.css、flow_ui/panel/style
  - `02_HTML版/净像去水印_普通版_双击即用.html`（生成物，只读）
  - `08_自测/html/` 全部测试脚本与报告
  - `README.md`、`CHANGELOG.md`、`01_文档资料/开源项目批量处理能力调研.md`
  - 跨端仅看目录结构与 README（03/04/05）
- 装配核验：生成文件 2,147,589 B，SHA256 `82ed79dc…`；`(2).html` 与 `docs/index.html` 三者哈希完全一致；`id="btnDownload"/btnConfirm/batchExport/batchConfirm/btnZip/pdfWorkerSrc`、`window.__JXB` 等锚点各出现 1 次，无重复装配。

## 结论摘要

功能面扎实（闸门、下载链路、触边算法、移动端均已按宣称落地），但发现 **4 个真 bug**、**7 项风险**、**9 项可增加能力**、**11 处测试盲区**。最需要关注的是：改框/套模板后旧结果仍可导出、失败页被当作原图静默导出、LaMa 空 mask 假成功、导出格式后缀与实际字节不一致。

---

## 一、必须修（真 bug）

### M1. 套模板 / 采用候选框后不失效旧结果，可在框已改变的情况下导出错误成品
- 证据：`02_HTML版/batch_build/batch_module.js:493-499`（applyCand）、`:749-755`（applyTpl）只改 `B.canonical` 与 `S.rects`，只调 `draw()/updateRunBtn()`；对比 `:270-276` 的 `syncFromStage()` 明确做了「清 resultPng + B.confirmed=false + syncExportGate()」。
- 复现：批量修复完成 → 点「确认满意，启用导出」→ 在仍可见的 `tplSel/candRow` 里套模板或采用候选框 → `B.confirmed` 仍为 true、`resultPng` 仍是旧框的结果 → `btnZip/btnPdf` 保持启用（`:770-777`）。
- 影响：用户看到的新框与导出内容不符，静默交付错误文件。
- 修法：抽出 `invalidateResults()`（清所有 `resultPng`、`B.confirmed=false`、`syncExportGate()`、`setFlow/preview` 复位），在 `applyCand`、`applyTpl`、`__JXB.setCanonical` 中统一调用；或禁止结果生成后再改框（禁用 tpl/cand 控件）。

### M2. 单页处理失败时，该页以「未去水印原图」混入 ZIP/PDF，且不影响确认闸门
- 证据：`:374-378` 失败仅 `p.resultPng=null` 并记入 failed；`:636` 的 `list` 只用于判空；`:656-660` 导出遍历**全部** `B.pages` 并用 `p.resultPng || p.png`；PDF 同样在 `:694-703`。确认按钮 `:942` 只要求「至少一页有结果」。
- 影响：失败页水印原样保留在成品里，用户无从在导出物中识别，误以为整份已清理。
- 修法：导出前检查 `B.pages.some(p => !p.skipped && !p.resultPng)`，有则拒绝导出并高亮失败页（或明确写入 `失败页原样保留.txt` 清单要求二次确认）；闸门的 `hasResult` 改为「所有非跳过页都有结果」；预览卡片已正确提示「本页尚未处理」，应把该提示提升到导出前硬性阻断。

### M3. LaMa 前景色水印（深色字/深色角标）生成空 mask，却报「AI 修复完成」
- 证据：`lama_engine.js:480-494` 仅把灰度 `>140` 的笔画标为 mask（注释与后端一致，针对白字）；`:495` 只检查 `rects.length`，**没有检查 mask 是否为空**；`:519-524` 逐 ROI 推理，无 mask 的 tile 被 `tileHasMask()` 跳过，`tiles=0`，`writeBack()` 全跳过，仍返回 `meta.tiles:0` 的成功结果。后端 `05_后端引擎/engines/lama_engine.py:127-130` 有 `if not mask.any(): return error` 并触发融合回退。
- 影响：最常见的「浅底深色水印」在 AI 模式下完全无效果，UI 却提示成功，且不回退 smart。
- 修法：`_doInpaint` 在膨胀后统计 mask 像素数，为 0 时抛错 `NO_STROKES`（batch 的 `:307-312` 与单图的 `lama_engine.js:623-628` 已有回退链），或自动整框 mask 重试一次。

### M4. 导出格式后缀与结果实际编码可能不一致
- 证据：`:347` `fmtMime()` 读当前 `fmtSel`；`:372` 在**修复时**按当时选择编码 `resultPng`；`:655` 在**导出时**再次读 `fmtSel` 决定 ZIP 内扩展名。`fmtSel` 修复后未锁定、无 change 监听。
- 复现：PNG 修复完成 → 把格式切到 JPG → 导出 ZIP，得到 `01.jpg` 但内容是 PNG 字节。
- 影响：部分看图软件/上传渠道按扩展名解析失败或误判。
- 修法：每个 page 存 `resultMime`，导出时以它为准；或修复后禁用 `fmtSel`，变更时提示需重新修复。

---

## 二、建议修（风险）

### R1. 导出闸门存在生产环境后门（silent 参数绕过）
- `batch_module.js:633-634`、`:673-674`：`if (!silent && !B.confirmed) throw`；`:1032-1045` 的 `__JXB.zipBase64()/pdfBase64()` 以 `silent=true` 调用，**完全跳过确认**。这些测试钩子随 `build_batch.py:164-169` 打入生产单文件。
- 影响：非 UI 路径（控制台/注入脚本）可在未确认时导出；闸门是产品契约而非安全边界，但后门存在削弱可审计性。
- 修法：构建脚本增加 `--release`，剥离 `__JXB` 或把 silent 导出改为「仅在 `location.search` 含 `?test=1` 时可用」。

### R2. 批量失败会污染单图模式（共享 S.mode 被静默改写）
- `batch_module.js:291-317`：LaMa 不可用/失败时直接 `S.mode='smart'` 并改 `#mode` 下拉。`S` 是单图的全局状态（生成文件 `:559-562`），切回单图后用户选择的 AI 模式丢失；且一旦某页失败，后续所有页都用 smart，不再尝试 AI。
- 修法：用 `originalMode` 局部变量做本次 run 的决策，不改全局 `S.mode`；记录每页实际使用的引擎，在预览/完成提示中披露。

### R3. `showPage()` 异步竞态可导致画布与页码不一致
- `:220-239`：`B.cur=i` 同步设置，随后 `await loadImg(p.png)`，回调里才写 `baseImage`、`S.rects=canonicalToStage()`、`draw()`。快速连点缩略图/上一页下一页时，先发起但后完成的加载会用 `B.pages[B.cur]`（新页码）的宽高去缩放旧图片。
- 修法：加 `seq` 令牌，回调开头 `if (seq !== ++showSeq) return;`；加载期间禁用翻页按钮。

### R4. 页数无上限 + 全量 dataURL 常驻，存在标签页崩溃风险
- `:121-125`、`:147-151` 每页保存完整 PNG dataURL（+thumb），`:372` 再存一份 `resultPng`；`:188` 仅 >40 页 toast，`:910-912` >200 页仅 toast，无硬上限。文件头 `:11` 声称「内存不随页数线性增长」仅指处理期位图，与 `B.pages` 常驻 dataURL 的事实不符。
- 估算：200 页 × 1654×2339 PNG dataURL（约 3–8 MB）≈ 0.6–1.6 GB 字符串，再加结果副本。
- 修法：硬上限（如 100 页）并提示分批；原图改用 `Blob`/`createObjectURL` 或 IndexedDB，用完释放；结果生成后释放 `png`；`renderStrip()` 虚拟化（`:560` 每次翻页重建全部缩略图 DOM）。

### R5. 模型完整性校验形同虚设
- `lama_engine.js:30-31` 两个 variant 的 `sha256` 均为 `null`；`:146-150` 只计算并缓存哈希，从不比对；`:116-124` 缓存命中仅按 `byteLength >= MIN_MODEL_BYTES(1MB)` 判断。
- 影响：CDN 返回错误内容、缓存被污染（>1 MB 的 HTML/LFS pointer）都会被当作模型加载。
- 修法：从官方发布页取真实 sha256 写入 VARIANTS，下载/缓存命中时比对；不符则删除缓存重下并提示。

### R6. 模板名未转义直接插入 innerHTML
- `batch_module.js:730-732`：`<option ...>' + t.name + ...`，`t.name` 来自 `prompt()`（`:736-738`），可含 `<`/`"`。属自 XSS，本地工具风险有限。
- 修法：`textContent` 建 option，或做 HTML 实体转义。

### R8. localStorage 模板缺少结构校验，损坏数据可使批量面板不可用
- `batch_module.js:512`：`B.tpl = JSON.parse(localStorage.getItem(TPL_KEY)||'[]')` 只 try/catch 语法错误，不校验是否为数组、每项是否有 `rects`。`:731` `t.rects.length`、`:751-753` `B.tpl[i].rects.map(r=>r.x…)` 遇到旧版/手改/其他脚本写入的脏数据会抛 `TypeError` 或产生 NaN 框，进入 `S.rects` 后 `draw()` 异常。
- 修法：读取后过滤 `Array.isArray(t.rects) && t.rects.every(r => 四个数均为有限数且在 0..1)`；版本号前缀（当前 `jx_batch_tpl_v1` 已有键名但无内容版本）。

### R7. PDF 导出的 DPI 语义与页面尺寸脱节
- `:676`、`:700-702`：DPI 只参与 `p.w/dpi*72`，而 `p.w` 是 `MAX_SIDE` 缩放后的渲染像素，不是 PDF 原始 pt。10 页测试断言 428×606 pt（`test_batch_e2e.js:230`），A4 实际应为 595×842 pt。用户选 300 DPI 只是把页面缩小，不改嵌入图像分辨率。
- 修法：拆页时保存原始 MediaBox，`exportPdf` 用原始 pt 作为页面尺寸；DPI 仅控制渲染分辨率（或改标签为「页面缩放」）。

---

## 三、可选增强（新能力）

### E1. 补齐 HTML 缺失的 `text` / `faint` 修复框架（跨端一致性最高优先）
- README.md:155-159 宣称 smart/texture/average/text/faint 三端一致，但生成 HTML 的下拉只有 smart/lama/average/texture（生成文件 `:404-407`）；小程序已有 `text`/`faint`（`04_小程序版/pages/index/index.js:77-78`），后端 `faint` 已是差异化能力（`api_v2.py:403`，`engines/lama_engine.py` 之外有 faint 检测）。
- 建议：把 faint 的「局部基线暗度差 → 软权重 → 只重建浅灰带」移植为构建期补丁注入的纯前端实现；至少先把 README 措辞改为「后端/小程序专用」以消除虚假宣称。

### E2. 页码范围/奇偶/隔页（对标净页 JingYe）
- `01_文档资料/开源项目批量处理能力调研.md:69-70` 明确竞品支持「全部/奇偶/隔页/自定义页码」，当前只有逐页 skip（`:917-930`）。低成本：加 `1-5,8,10-12` 解析，生成 `skipped` 掩码。

### E3. 保留图片原始文件名（多图批量）
- `:571` 导出统一 `净像_批量修复_时间戳.{zip,pdf}`，`:659` zip 内为 `01.png`。文件夹导入后丢失文件名。低成本：image page 记录 `file.name`，ZIP 用原名、冲突时加序号；PDF 不变。

### E4. 本地模型导入（离线 AI）
- 当前 `lama_engine.js:26-32,152-187` 必须联网下载 62/107 MB。增加「选择本地 .onnx」入口，复用 IndexedDB `cachePut` 与同一 sha 校验即可；对隐私敏感/无网场景价值高，改动小。

### E5. 模型选择 UI 与推理进度细化
- 引擎注册表已有（`lama_engine.js:35-40,378-390`），但用户无法选 int8/fp16；`:568-575` 进度只显示下载百分比。加下拉 + 「第 x/y 个 tile」可显著降低 60s 超时（`:22`）导致的误回退焦虑。

### E6. 失败页重试 / 断点续跑
- `runBatch()` 每次重跑全部未跳过页（`:360-384`）。可按 `resultPng` 缓存跳过已完成页，仅重试失败页，配合 M2 的硬阻断形成完整闭环。

### E7. PDF 物理尺寸保真（与 R7 配套）
- 存 `vp1.width/height/rotation`，导出 PDF 用原始 pt，输出可搜索性之外的版式一致性更好。

### E8. 可复用模块抽出（调研建议 #2）
- `01_文档资料/开源项目批量处理能力调研.md:169-171`：把「跨页框选同步 / PDF 拆页 / ZIP-PDF 导出」抽成独立 ESM 模块并附最小示例。当前 `batch_module.js` 深度依赖 `window.S/CONFIG/stage/draw`（如 `:215-217,229,984-999`），抽出需先做依赖注入。

### E9. 跨端批量能力对齐
- 调研 `:160` 已指出 Skill/后端缺批量；现状：HTML 有 PDF/文件夹批量 + ZIP/PDF，小程序仅 ≤9 张图片且只能逐张存相册（`04_小程序版/pages/index/index.js:879,883`），Skill 无批量，后端 `api_v2.py` 无 batch 路由。低成本高价值：后端加 `POST /api/v2/batch`（多图 + 共用 rects），Skill 加 `--batch-dir`。

---

## 四、测试盲区

### 已覆盖（避免重复投入）
`run.js` 18 项算法；`test_normal_page.js` 22 项等价；`test_batch_e2e.js` 31 项（拆页/同步/跳过/ZIP/PDF/模式切换）；`test_flow_gate.js` 35 项；`test_download_flow.js` 7 项（含用户激活、并发导出、写权限拒绝）；`test_browser_compat.js` 4 项；`test_mobile_compat.js` 4 项；`test_lama_gate.js` 10 项；`test_folder_import.js` 10 项。

### 未覆盖 / 覆盖不充分

1. **LaMa 真实推理从未端到端跑过**：`test_lama_gate.js:101-112` 只测未加载时 `NOT_LOADED`；`_tmp/test_lama_tiling.js` 用 mock `_run`（`:115-119`），没有下载模型、没有 ORT 会话、没有验证 `[1,4,512,512]` 输入与真实模型 output 的通道顺序/归一化。M3 这类空 mask 假成功正是漏在此处。
2. **上述 21 项 tiling 单测位于 `08_自测/html/_tmp/`**，而 `.gitignore:79` 忽略该目录 → 干净检出无法复跑，CHANGELOG v2.4 中「tiling 单测 21 项」不可复现。
3. **无失败路径测试**：损坏/加密 PDF、单页渲染失败、图片解码失败、部分页失败后导出（M2）、导出写入失败后的状态恢复。
4. **无 concurrent/竞态测试**：快速连点缩略图（R3）、处理中点模式切换（代码有 toast 守卫但无测试）、处理中点「重新选择」、连点套用模板（M1）。
5. **无大规模测试**：>40 / >200 页、单张 8000×6000 图、内存峰值、ZIP 生成时的 `atob` 长字符串（`:40-48`）稳定性。
6. **无「确认后再改框/换格式」测试**（M1、M4）——正是一组高概率用户操作。
7. **无 silent 导出后门测试**（R1）——现有闸门测试只走 UI。
8. **无 LaMa 批量路径测试**：batch 的 `repairPageCanvas` LaMa 分支（`:291-318`）在 batch e2e 中未启用；S.mode 污染（R2）无断言。
9. **无 SHA 校验/缓存污染测试**（R5）；`test_lama_gate.js:114-115` 只验证加载期零网络请求。
10. **无真实跨浏览器测试**：`test_browser_compat.js` 仅 Chrome/Edge × file/http；Firefox/Safari 的 `showSaveFilePicker`、`webkitdirectory`（`batch_module.js:884`）、IndexedDB 降级均未实跑。
11. **`docs/index.html` / `(2).html` 同步性无自动断言**：本次手工核验三者哈希一致，但构建后若手工改主文件不会 fail。建议把哈希一致性加入 `test_normal_page.js`。

---

## 附：跨端一致性一览（仅结构/文档级核对）

| 能力 | HTML 普通版 | 小程序版 | 后端引擎 | Skill 版 |
|---|---|---|---|---|
| PDF 多页拆页 + 跨页框同步 | ✅ | ❌ | ❌ | ❌ |
| 文件夹批量导入 | ✅ | 多选 ≤9 张 | ❌ | ❌ |
| ZIP / PDF 合成导出 | ✅ | ❌（逐张存相册） | ❌ | ❌ |
| 预览确认闸门 | ✅ | 未见对应实现 | N/A | N/A |
| smart/texture/average | ✅ | ✅ | ✅ | ✅ |
| text / faint | ❌ | ✅ | ✅ | 部分 |
| LaMa | ✅（可选下载） | ❌ | ✅ | ❌ |
| 图标替换 | ✅ | ❌ | N/A | ❌ |

### 补充：触边 Coons 内缩仅 HTML 的 smartFill 有，三端线条轮廓不一致
- HTML：`patch_sources.py:12-13` 注释「edge 由 smartFill 传入；lineRemove 不传，保持原行为」，生成文件 `:1131,1137` 是 smartFill 传 edge，`:1265,1270` 的 lineRemove 仍 `_coons(rgb,rw,rh)` 不传。
- 后端：`05_后端引擎/engines/line_inpaint.py:275` 明确构造 `edge` 并在 `:361` 等处传入 `_coons(..., edge)`，与注释「对齐 HTML 构建期补丁」不符。
- 小程序：`04_小程序版/utils/lineInpaint.js:80` 的 `_coons` 只接受 3 参，`:221,226` 不传 edge。
- 结论：触边多边形轮廓修复后端与 HTML/小程序结果不同；后端注释与 HTML 实际行为也不一致。建议按「以 HTML 为权威」统一为三端都传或都明确不传，并补一条跨端一致性测试。

### 候选框 / 模板 / 闸门三处雏形的健壮性（回应产品缺口分析）
- 候选框：只识别「比周围更亮」（`batch_module.js:446-447` v>18 且 lum>120）且只扫右下/底/顶三区（`:432-436`）；深色水印、居中/左侧水印检测不到，属于启发式能力边界，非 bug。
- 模板：除 M1（套用后旧结果不失效）外，R6（模板名未转义）、R8（本地存储无结构校验）为真实边界问题。
- 预览闸门：M1、R1（silent 后门）为闸门可绕过/状态不一致点；UI 路径本身（`test_flow_gate.js` 35 项）覆盖良好。

来源：`README.md:155-162`、`04_小程序版/pages/index/index.js:74-101,879-883`、`05_后端引擎/api_v2.py:390-403`、`03_Skill版/watermark-remover/scripts/remove_watermark.py`、`01_文档资料/开源项目批量处理能力调研.md:160`。
