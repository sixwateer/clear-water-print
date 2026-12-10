# 后端引擎 + 小程序版深度代码审查报告

- 审查范围：`05_后端引擎/`（API、编排器、引擎、pipeline、tests）与 `04_小程序版/`（app.js、pages/index、utils、tests）；对照 `02_HTML版/batch_build/patch_sources.py` 与正式单文件 HTML。
- 性质：**只读审查**，未修改任何源码；本报告为新增文件。
- 结论先行：当前全绿测试主要覆盖“纯函数 + 合成图”，有 9 项真 bug（含事件循环阻塞、合规绕过、v2 未使用重写 LaMA、多框覆盖、小程序批量首图失败/黑填充）与 10 项风险；最大能力缺口是**后端无批量 API**、**v2 的 LaMA 与 framework 双轨混乱**、**HTML/小程序无 text/faint 对齐或 LaMA 缺失**。

---

## 一、必须修（真 bug）

### B1. `async def` 端点内做 CPU 密集同步计算，单请求会阻塞整个服务事件循环
- 证据：`05_后端引擎/api_v2.py:390`（`async def process_fusion`）、`:434`（`polygon_inpaint` 同步调用）、`:462`（`orch.process(ctx)` 同步调用）；`05_后端引擎/server.py:125,152` 的 v1 `/api/inpaint` 同样；`05_后端引擎/engines/line_inpaint.py:371`（`_diffuse` 逐像素 Python 循环，`iters>=150`，最高 640）。
- 影响：任何一张大图/轮廓修复会让 `uvicorn` 单 worker 的事件循环停住数秒到数十秒；并发的 `/api/v2/task/{id}`、`/health`、其他上传全部排队；用户看到的是“卡死”而不是慢。
- 修法：把 `process_fusion`、`process_fusion_json`、`inpaint` 改为普通 `def`（FastAPI 自动放线程池），或保持 async 但用 `await run_in_threadpool(orch.process, ctx)` / `await run_in_threadpool(polygon_inpaint, ...)`；`engine_registry.build_orchestrator` 也应在线程内构建。改后 `_TASKS` 的读写要加 `threading.Lock`。

### B2. `effect=contour` 绕过授权校验
- 证据：`05_后端引擎/api_v2.py:420-457` 在 contour 分支直接返回，未调用编排器；授权校验只在 `05_后端引擎/pipeline/orchestrator.py:216-218` 的 `_validate` 中执行。
- 影响：不勾选/不传 `authorized=true` 也能对图片做轮廓去除，合规 gate 形同虚设；v2 文档声称 `authorized=false → 终止` 不成立。
- 修法：在 `_build_context` 之后、contour 分支之前统一校验 `authorized`，失败返回与编排器一致的 403/422 `unauthorized` 结构；补 API 级测试。

### B3. `strict_box` 写回的是被 AI 检测覆写后的框，可能修改用户未框选区域
- 证据：`05_后端引擎/ai_pipeline.py:235` 把 YOLO 检测框写回 `ctx.rects`；`05_后端引擎/api_v2.py:487-489` 用 `ctx.rects` 做 `compose_strict`。
- 影响：用户只框了一个水印，但 YOLO 检出多个水印时，最终写回范围扩大到所有检测框，违反“仅对框选目标执行去除，框外逐像素不变”的核心承诺。
- 修法：在 `_build_context` 中保存 `ctx.user_rects = list(rect_list)`，响应阶段始终用 `ctx.user_rects` 合成；`ai_pipeline` 不应覆盖 `ctx.rects`，可改用 `ctx.detected_rects`。

### B4. LaMA 重写版（笔画级 mask + 分 ROI）没有接入 v2 主流程；两套 LaMA 并存且 framework 在真模型路径被忽略
- 证据：`05_后端引擎/engine_registry.py:20-23` 装配的是 `AIPipelineEngine`；`05_后端引擎/ai_pipeline.py:133-146` 直接 `SimpleLama(ctx.image, 整框mask)`，全图推理；重写版 `05_后端引擎/engines/lama_engine.py:9-16,117-158` 只在 v1 使用（`05_后端引擎/server.py:54,80-86`）。`ai_pipeline.py:152-157` 只有 OpenCV 降级路径才传 `framework`。
- 影响：README/CHANGELOG 宣传的“笔画级 mask + 分 ROI 推理、避免整图暗化/段错误”对推荐 API `/api/v2/process` **完全无效**；安装模型后用户选 `faint/text` 仍走整框 LaMA，浅水印连笔画一起抹掉，且响应头 `X-Framework-Used: faint` 与实际算法不符。
- 修法：把 `LamaEngine` 注入 `AIPipelineEngine` 替换 `LamaInpainting` 的实现；或在 `LamaInpainting.run` 中委托 `LamaEngine.inpaint(ctx.image, rects, ...)`，并让 `framework in (faint,text,average)` 强制走对应 OpenCV 框架（或扩展 LaMA mask 策略）。加测试断言 v2 的 `meta.roi`/`masked_pixels` 来自重写版。

### B5. `framework=texture` 多框处理时前一个框的修复被后一个框丢弃
- 证据：`05_后端引擎/engines/opencv_engine.py:397` 初始化 `out=bgr.copy()`；`:424` 笔画分支 `out = cv2.inpaint(bgr, fine, ...)` 从**原始 bgr** 重算；`:427` Coons 分支也从 `bgr` 取样。
- 影响：多个框混合场景（如一框纹理笔画、一框纯色块）会回滚先前的修复，输出与框顺序相关；单框测试 `test_framework_drives_engine.py` 完全测不到。
- 修法：把 `:424`/`:427` 的源从 `bgr` 改为累积的 `out`（Coons 边界同样从 `out` 取），并补两框互不影响的正反顺序测试。

### B6. 小程序 `averageFill` 在无有效背景样本时会填黑
- 证据：`04_小程序版/utils/inpaint.js:31-37`：帧边采样经 clamp/镜像后，若全部越界或落回框内则 `n=0`，`r/=n||1` 得 0，直接把框写为黑色。
- 影响：整图框选、超大框、四边全贴边的框（批量归一化框在极端尺寸下也可能触发）会得到纯黑修复区。
- 修法：`n===0` 时改为取框内边缘像素均值，或跳过该框并在 UI 提示“框选区域无可用背景”；补 `n=0` 的单测。

### B7. 小程序批量首图读取失败时仍进入批量并停留在无效第 0 页
- 证据：`04_小程序版/pages/index/index.js:911-920` 只用 `valid` 判断是否进入批量，但 `batchImages` 存的是**未过滤的 list**；`:926-940` 失败项仅 `skip=true`、`width=0`；随后 `_batchShowPage(0)`（`:983-1005`）把 `displayW=0` 写入画布。
- 影响：第一张图损坏/读取失败时，进入批量后画布尺寸为 0，页面空白甚至 `canvas.width=0` 异常；用户不知道该翻页。`test_batch.js` 没有失败图用例。
- 修法：过滤掉 `width<=0` 的项后再 setData，或 `_batchShowPage` 定位到首个 `width>0 && !skip` 的索引；在进度文案中列出被忽略的图片。

### B8. 小程序 texture 框架的高频回注采样的是“已修复”像素，不是原图背景
- 证据：`04_小程序版/utils/inpaint.js:214-225` 的 `repairStrict` 先在外扩框上执行 `laplaceFill` 改写 `work`；`:253-256` 随后调用 `injectTextureDetail(work,...)`；`:481-488` 从 `work[y-2]`/`work[y+h+1]` 采样——这些行位于外扩区（grow≥3）内，已被改写。注释 `:475` 声称“采样行在框外，未被修复改写”，与代码矛盾。
- 影响：纹理重建回注的是平滑后的伪高频，木纹/衣物细节不能恢复，甚至把扩散伪影放大；与后端 `_texture_fill` 的笔画级纹理口径也不一致。
- 修法：把修复前的 `new Uint8ClampedArray(dst)` 副本传给 `injectTextureDetail` 作为采样源；或在 `repairStrict` 内保留 `original`，`injectTextureDetail(work, original, ...)`。

### B9. 重写版 LamaEngine 的失败路径静默返回原图
- 证据：`05_后端引擎/engines/lama_engine.py:112-115`（空框）、`:127-130`（未检出笔画）、`:146-149`（推理异常）均返回 `EngineResult(image=image, meta={"error":...})`，不抛错；`test_lama_engine.py:70-83` 反而把这种行为固化为预期。
- 影响：v1 接口返回 200 + 未处理原图，用户以为成功；一旦接入 v2，编排器质量校验默认关闭（`orchestrator.py:237-246` 仅 `strict_quality=True` 才检查），会把这种结果判为 `succeeded`，不会回退到 OpenCV。
- 修法：改为抛 `InpaintingError`（可回退）或至少在 `meta.status="noop"` 并由 API 转成明确警告头/字段；同步更新测试。

---

## 二、建议修（风险）

### R1. faint 的 detection 与 removal 口径并不“严格一致”
- 证据：`05_后端引擎/engines/opencv_engine.py:219-225`：`faint = (3<=d<=55)&~strong&box`，但 `has_faint` 额外要求 `faint_ratio>0.01 且 stroke_ratio>0.002`；`:494-500` 的 removal 只用 `d` 判据，不消费 `has_faint`；`:495` 只对 `rects[0]` 做检测。
- 影响：① 纯浅水印、没有深色笔画的图会被判 `has_faint=False`（假阴性），但 removal 其实能去；② 多框时诊断只看第一框；③ 文档 `opencv_engine.py:196-199` 声称“口径严格一致”不成立。
- 修法：`has_faint` 只看 `faint_ratio`（或把 stroke 条件作为独立字段 `has_strokes`）；逐框检测并汇总；在 meta 中标明 detection 与 removal 是否同口径。

### R2. 小程序 faint 只有 removal，没有 detection 诊断
- 证据：`04_小程序版/utils/inpaint.js:390-470` 只有 `faintWatermarkRemove`；对比后端 `detect_faint_watermark`（`opencv_engine.py:190-232`）输出 `faint_ratio/stroke_ratio/overlap_ratio/bg_level`。
- 影响：前端无法提示“水印与笔画重叠、部分残影不可避免”，误检/能力边界不可解释；与后端 `X-Framework-Used` 的可观测性不对等。
- 修法：移植一个纯 JS `detectFaintWatermark`（复用现有 21×21 max 滤波），在 UI 显示 `overlap_ratio` 提示；或统一由后端 `/detect/faint` 提供。

### R3. 提示词规则跨端漂移，现有跨端测试只覆盖 1 个示例
- 证据：`05_后端引擎/api_v2.py:67-76` 的 faint 关键词为 `AI标识|平台水印|小红书|浅灰|角标…` 且 faint 规则排第一；`04_小程序版/utils/prompt.js:13-20` 为 `AI生成|平台标识|水印logo…` 且 text 规则排第一；`test_framework_strict.py:51-60` 只比对示例提示词。
- 影响：同一句“水印相机 + AI标识/角标”后端选 faint、小程序选 text；`prompt.js:66` 注释称“未命中时保留用户所选框架”，但 `parsePrompt` 与 `index.js:682,1052` 实际都回退 `smart`，语义不一致。
- 修法：抽取共享规则表（后端生成 JS 或测试生成对照表），补 10~20 条 golden prompt 的跨端断言；明确空提示词回退策略。

### R4. 上传无大小/尺寸上限，存在内存放大与 decompression bomb 风险
- 证据：`api_v2.py:277,357` 直接 `await file.read()` + `Image.open(...).convert("RGB")`；`server.py:136-137` 同样；无 `Content-Length`/像素数限制。
- 影响：一张 8000×8000 图解码后约 192MB，加上 `compose_strict` 的 numpy 拷贝、`repairStrict` 的多份副本，本机服务易 OOM；恶意上传可打满内存。
- 修法：限制请求体（如 20MB）、限制 `w*h`（如 1600 万像素）并捕获 `PIL.Image.DecompressionBombError`，超限返回 413；小程序侧对 >4000px 的图先压缩再处理并提示。

### R5. 任务状态存储语义与并发安全不足
- 证据：`api_v2.py:39-52` 全局 dict + FIFO，无 TTL/锁；`:459` 直接 `_TASKS[ctx.task_id]["status"]="processing"`（若刚好被淘汰会 KeyError）；`:572-575` 未找到任务返回 200。
- 影响：长跑进程任务元数据无时间淘汰；B1 改为线程池后会出现竞态；调用方无法凭 HTTP 状态码区分“任务不存在”。
- 修法：改用 `OrderedDict + Lock`，记录 `updated_at` 并按 TTL 清理；`/task` 未命中返回 404；`_remember_task` 统一更新而不是直接下标赋值。

### R6. LaMA 模型扩展点文档与实现不符，失败后永不重试
- 证据：`lama_engine.py:16` 宣称支持 `LAMA_MODEL_URL`，全仓库仅此一处出现（`Grep LAMA_MODEL_URL`）；`:55-67` 一旦 `_err` 被设置永久返回 False；`:62` 修改全局 `os.environ["LAMA_MODEL"]`。
- 影响：按文档配置 URL 下载不会生效；瞬时加载失败后必须重启服务；多实例不同模型路径会互相污染环境变量。
- 修法：实现 URL 下载缓存到 `_MODEL_DIR`；把模型路径显式传给 `SimpleLama`（若支持）而不是写全局 env；`_err` 改为带退避的可重试状态。

### R7. 小程序批量失败与“跳过”不可区分，成功文案夸大
- 证据：`index.js:1063-1085`：`_runBatchItem` 失败回调 `cb('')`，仅把结果置空；结束文案 `:1071` 仍报“N 张已修复（跳过 M 张）”。
- 影响：处理失败的页被算作“跳过”，用户可能以为故意没处理；无法重试单张。
- 修法：维护 `batchFailed[]`，结束文案区分“失败 N 张”，结果页提供“重试当前张”按钮；失败项不要写入 `batchResults`。

### R8. 小程序批量高分辨率内存压力
- 证据：`index.js:1091-1123` 每张创建 `width×height` 离屏画布；`inpaint.js:250` `repairStrict` 再复制一份 `Uint8ClampedArray`；`textWatermarkRemove` 还额外分配 `Float32Array(data.length)`（`inpaint.js:326`）。
- 影响：4000×3000 图单次处理峰值约 150MB+，9 张串行时临时文件路径与 canvas 回收不及时，低端机易闪退。
- 修法：批量入口先压缩到长边 ≤2500 并提示；串行每张后主动把 canvas 引用置空；提供“质量/速度”档位。

### R9. contour 分支的 framework 实际被降级但响应头仍报用户所选值
- 证据：`api_v2.py:430-431`：`line_mode = fw_used if fw_used in ("smart","average","texture") else "smart"`；`:448` 响应头仍写 `X-Framework-Used: fw_used`。
- 影响：用户选 `faint/text/prompt→faint` 时，实际跑 smart，但头部与任务元数据说用了 faint，排查困难。
- 修法：新增 `X-Framework-Applied: line_mode`（或 `meta.framework_applied`），并在 UI/文档说明轮廓仅支持三模式。

### R10. OpenCV `text` 框架 mask 膨胀存在图像边缘回绕
- 证据：`05_后端引擎/engines/opencv_engine.py:341-343` 用 `np.roll` 多方向偏移，未屏蔽跨边界像素；对比小程序 `inpaint.js:318-323` 有边界检查。
- 影响：框靠近图像边缘时，笔画 mask 被卷到对侧；虽然 API 最终 `compose_strict` 限制了写回范围，但引擎直接调用/未来去掉严格合成时会污染无关区域。
- 修法：用带边界检查的 `cv2.dilate` 或先裁 ROI 再偏移。

---

## 三、可选增强（低成本高价值）

1. **后端批量 API（最高价值缺口）**：新增 `POST /api/v2/batch/process`，接收 `files[]`、`rects[]`（每图一组）、共享 `framework/prompt/strength`，返回 ZIP 或逐图 JSON（含 `task_id/meta/error`）。复用 `_build_context`，按 B1 丢线程池，逐图隔离失败。当前三端只有 HTML（`02_HTML版` 有 batch UI）与小程序（`index.js:876-1189`）支持批量，后端缺位导致小程序无法走统一后端能力。
2. **暴露 faint 检测端点**：`POST /api/v2/detect/faint` 复用 `detect_faint_watermark`，让小程序/HTML 能显示“浅灰占比 / 笔画重叠率 / 预期残影”，与 R2 一起形成“先识别→再处理”的完整闭环。
3. **统一 framework 可观测字段**：在 `/process` 响应头、`/process/json` 的 `meta`、任务状态里统一加 `framework_requested`、`framework_applied`、`engine_path`（opencv/lama/lama-fallback），避免 B4/R9 这类“说一套做一套”。
4. **小程序批量支持线条**：`processBatch` 目前明确拒绝 line（`index.js:1042-1044`）；可复用 `lineInpaint.repairLines` 并把归一化轨迹同步到各页，补齐与单图/HTML 的能力对齐。
5. **后端批量 + 小程序“后端增强模式”可选开关**：在检测到本机 `127.0.0.1:8000` 可用时，让用户选择把大图/复杂纹理交给 v2 API（真正的 LaMA），纯本地模式仍默认；注意需在 UI 明示“本地服务未启动时不上传”。
6. **错误恢复与重试提示**：小程序保存相册 `_saveToAlbum`（`index.js:1127-1145`）只在 `errMsg` 含 `auth` 时引导设置，建议同时识别 `errCode`/`denied`；批量失败项补“重试当前张”。

---

## 四、测试盲区

### 后端（`05_后端引擎/tests/`）
- **无 HTTP 级测试**：78 项全部直接调模块函数，`TestClient`/真实 uvicorn 未覆盖 multipart、`authorized` 默认拒绝、响应头、CORS、404 语义（B2/R5）。
- **无真实图片/大图/OOM 用例**：夹具均为 programmatic 小图（如 `test_faint_watermark.py:25-45`、`test_framework_drives_engine.py:23-36`），没有 JPEG 实测、EXIF 旋转、透明通道、超大尺寸。
- **无 LaMA 真推理**：`test_lama_engine.py:32-53` 用 `_FakeLama`；`:61-68` 的“无 torch 测试”实际是空断言（`pass` + `assertIsInstance(bool)`），无法证明优雅降级。
- **无并发/阻塞测试**：没有并发请求、任务竞态、事件循环阻塞检测（B1）。
- **无多框轮廓/多框 texture 测试**：`test_line_inpaint.py:126` 与 `test_framework_strict.py:156-171` 都是单多边形；B5 的多框覆盖未被覆盖。
- **faint 盲区**：没有“faint-only 无笔画”、多框首框无浅水印、`residual_estimate` 非白纸基线用例（R1）。
- **没有断言 v2 使用的是重写版 LamaEngine**：B4 这类“代码存在但未接线”的回归只能靠人工审查发现。

### 小程序（`04_小程序版/tests/`）
- **Node mock 替代真实 canvas**：`test_batch.js:49-75` 的 `getImageData` 是合成数据，未验证真实 `wx.canvasToTempFilePath` 的 dpr/尺寸/透明通道行为。
- **批量失败路径未测**：`_loadBatch` 某张读取失败（B7）、`_runBatchItem` 导出失败（R7）、`saveBatchAll` 授权中断都没有用例；`test_batch.js:164-178` 只测授权拦截。
- **相册授权失败分支未测**：`saveResult`/`saveCompare`/`_saveToAlbum` 的 `openSetting` 路径无断言。
- **faint 检测缺失未被测出**：`test_faint_edge.js:52-98` 只测 removal 与“框外不变”，没有 detection 口径对齐用例（R2）。
- **触边线条 Coons 未测**：`test_line_inpaint.js` 有“贴边多边形不越界”，但没有与 HTML/后端同图的像素比对；跨端不一致（矩阵第 7 行）因此漏网。
- **内存/大图未测**：9 张 4000×3000 的批量场景、低端机 OOM 无模拟。

建议新增一组**跨端像素回归**：同一张合成图 + 同一组 rects/polygons，分别跑 HTML build、后端 engine、小程序 Node 版，比较框内均值与框外逐字节一致性（允许 1~2 级舍入差）。

---

## 五、跨端一致性矩阵

| 能力 | HTML 单文件 | 后端 v2 API | 小程序 | 备注/证据 |
|---|---|---|---|---|
| 矩形框修复 | ✓ | ✓ | ✓ | `api_v2.py:390`；`inpaint.js:200` |
| 轮廓/线条去除 | ✓ lineRemove | ✓ `effect=contour` | ✓ tool=line | 三端 mask 参数一致；触边 Coons 不一致（下条） |
| 触边 Coons 内缩 | ✓ 仅 smartFill（`patch_sources.py:12-36,172-179`） | ✓ smartFill **且** lineRemove（`line_inpaint.py:275,361`） | ✓ 矩形（`inpaint.js:68-73,132-137`）；✗ 线条（`lineInpaint.js:80-95,221`） | 后端 lineRemove 与 HTML/小程序不同；需统一（已同步 html-deep-reviewer 核对） |
| framework=smart/average/texture | ✓ | ✓ | ✓ | HTML `option value` 仅这三项 + lama |
| framework=text（文字水印） | ✗ | ✓（`opencv_engine.py:298-348`） | ✓（`inpaint.js:285-370`） | HTML 正式版 modeDesc 无 text |
| framework=faint（浅淡水印） | ✗ | ✓（`opencv_engine.py:189-296`） | ✓（`inpaint.js:390-470`） | 同上；小程序无 detection 诊断 |
| framework=prompt 提示词引导 | ✗ | ✓（`api_v2.py:83-121`） | ✓（`prompt.js`） | 两端规则漂移（R3） |
| faint 识别/诊断指标 | ✗ | ✓ `/detect` 内部 `detect_faint_watermark` | ✗ | 建议增强 2 |
| LaMA 真模型 | ✓（`lama` 引擎选项 / `patch_lama`） | ✓ 但两套实现，v2 未用重写版（B4） | ✗ | v2 有真模型时忽略 framework |
| 智能内容识别 `/detect` | ✗（单文件未见入口） | ✓ `api_v2.py:270-288` | ✗ | 后端独有 |
| 批量处理 | ✓（batch UI / folder import） | ✗（仅单图端点） | ✓ 9 张、矩形、跳过（`index.js:876-1189`） | 后端批量 API 是最大缺口 |
| strict_box（框外逐字节不变） | ✓ | ✓ 但 AI 检测框会扩大写回（B3） | ✓ | 后端需修 |
| 授权确认 gate | 后端页有勾选 | ✓ 除 contour 绕过（B2） | ✓ | 三端语义应统一 |
| 保存相册/下载 | ✓ 浏览器下载 | N/A | ✓ 含授权引导（R6 边界） | — |

> 矩阵中 HTML 项基于正式单文件 `02_HTML版/净像去水印_普通版_双击即用.html` 的 `modeDesc`/`<option>` 与 `patch_sources.py`；已请 html-deep-reviewer 复核，如发现隐藏入口须同步修正本报告。

---

## 六、修复优先级建议（投入产出）

| 优先级 | 事项 | 预计工作量 | 收益 |
|---|---|---|---|
| P0 | B1 事件循环阻塞 + B4 LaMA 接线统一 | 中 | 直接决定“能不能并发用”和“宣传能力是否真的生效” |
| P0 | B2 contour 授权绕过 + B3 strict_box 越界 | 小 | 合规与核心承诺，必须堵住 |
| P0 | B7 批量首图失败 + B6 average 填黑 + B8 纹理回注采样 | 小 | 小程序用户可感知的明显错误 |
| P1 | B5 多框覆盖 + B9 LaMA 静默失败 + R1 faint 口径 | 中 | 修复质量与可解释性 |
| P1 | 增强 1：后端批量 API（配合 P0 的线程化） | 中 | 补齐三端最大能力缺口 |
