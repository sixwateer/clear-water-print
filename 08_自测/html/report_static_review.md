# 净像去水印 · 只读静态风险审查报告

- 审查时间：2026-12-09
- 审查范围（只读）：`02_HTML版/batch_build/batch_module.js`、`02_HTML版/batch_build/preview_section.html`、`02_HTML版/batch_build/build_batch.py`、`02_HTML版/净像去水印_普通版_双击即用.html`，另交叉查看 `batch_build/flow_gate.js`。
- 未修改任何生产文件；本报告为新增文件。

## 0. 结论摘要与装配核对

**核心结论：导出稳定性问题的高概率根因是 `showSaveFilePicker` 的调用时机，而不是 PDF 生成本身。** 当前实现先异步生成 Blob，再调用文件选择器；此时用户激活通常已失效，Chromium 会抛 `SecurityError`，代码却静默吞掉并回退 `<a download>`，于是又回到 Windows“网络来源/MOTW”拦截路径。另有导出并发、批量状态闸门串到单图下载按钮、`resetAll` 未在忙时拦截等问题需要同步修。

装配核对结果：

- `batch_module.js` 全文逐字出现在生成 HTML 中；`preview_section.html` 全文逐字出现在生成 HTML 中。
- 生成文件 `净像去水印_普通版_双击即用.html` 与 `(2)` 副本字节一致。
- 关键装配位置：第三方库 `净像去水印_普通版_双击即用.html:1402-1463`；worker 文本 `:1465`；批量模块 `:1489`；流程闸门 `:2379`。
- 生成文件大小约 2.1 MB / 2601 行；内联库合计约 1.98 MB（worker 1.1 MB、pdf-lib 513 KB、pdf.js 281 KB、JSZip 96 KB）。

---

## 1. 风险清单（按文件:行号）

### R1【必须修】`showSaveFilePicker` 在异步生成 Blob 之后才调用，用户激活大概率已丢失

- 位置：`batch_module.js:532-551`（`exportPdf` 先 `await PDFDocument.create()`、循环 `await doc.embedPng/Jpg`、`await tick()`、`await doc.save()` 后才 `saveBlob`）；`batch_module.js:514-529`（ZIP 同理）；`batch_module.js:562-576`（picker 真正调用点）；生成文件 `:2022-2041`、`:2052-2063`；按钮入口 `batch_module.js:773-774`。
- 描述：`showSaveFilePicker()` 要求**瞬态用户激活（transient user activation）**。点击事件经过多段 `await` 后，激活不再保证存在；PDF 页数越多越容易超时。MDN 明确 `SecurityError` 会在“非用户交互调用”时抛出。
- 后果：首次打开/首次导出 PDF 时，Chromium 系很可能直接失败并落入回退下载；用户感知为“延迟后失败/兼容性异常”，且文件仍被 Windows 标记网络来源。
- 建议（推荐方案）：把“选位置”与“生成/写入”拆成两段。点击事件里**同步**调用 `showSaveFilePicker`（前面不得有任何 `await`），先拿到 `FileSystemFileHandle`；再异步生成 Blob；最后才 `handle.createWritable() → write() → close()`。这样 picker 调用仍有用户激活；生成失败时因未 `createWritable`，不会留下空文件；用户取消 picker 时可直接跳过昂贵的生成。实现上可把 `handle` 作为参数传入 `exportZip/exportPdf`，并把 `saveBlob` 拆成 `pickSaveTarget(name)` 与 `writeToHandle(handle, blob)`；不支持/SecurityError 时才走原有 `<a download>` 回退。备选方案：在“确认预览”阶段预生成并缓存 Blob，导出点击只做保存。

### R2【必须修】异常被一刀切吞掉，回退提示不准确

- 位置：`batch_module.js:581-585`（`catch` 只识别 `AbortError`，其余全部静默回退）；`batch_module.js:593`（统一提示“当前浏览器不支持直接写入”）；生成文件 `:2071-2085`。
- 描述：`SecurityError`（激活丢失/策略拦截）、`TypeError`（参数）、`createWritable`/`write`/`close` 的磁盘或权限失败，都会被当成“不支持”。返回字符串 `'picker' | 'canceled' | 'download'` 也未被调用方使用。
- 后果：真实原因被掩盖；UI 对“直接写入、避免网络标记”的承诺与事实不符；写文件中途失败还可能留下空/半文件并再触发一次下载。
- 建议：区分 `AbortError` / `SecurityError` / 写入异常，`console.warn` 记录错误名与消息；提示分别改为“已取消”“浏览器/环境不允许直接写入，已回退下载（可能被 Windows 拦截）”“写入失败”；写入失败不应无条件再下载。

### R3【必须修】导出按钮无并发闸门，双击/连点可触发多次导出

- 位置：`batch_module.js:773-774`（审查时版本的 `btnZip`/`btnPdf` 点击处理器直接调用导出，导出阶段无 `exporting` 锁）；生成文件 `:2263-2264`。更正：`lockUI` 在审查时版本的 `:627-631` **原本就包含** `btnZip`/`btnPdf`，但它只在 `loadFiles`/`runBatch` 期间调用，不覆盖导出阶段；`btnBatchConfirm` 确实未纳入。
- 描述：生成 Blob 期间按钮仍可点击。第二次点击会在激活已消耗的情况下再次进入 `saveBlob`，可能出现两次文件选择器、两次下载或重复文件。
- 建议：增加模块级 `exporting` 标志；点击后立即禁用两个导出按钮，`finally` 中恢复；同时只允许一种导出在进行中。

### R4【必须修】`resetAll()` 在批量处理中可清空状态，导致在途循环异常

- 位置：`batch_module.js:792-796`（`window.resetAll` 包装：只要 `B.active` 就 `resetBatch()`，未检查 `B.busy`）；`batch_module.js:296-330`（`runBatch` 循环仍持有 `B.pages` 索引）；生成文件 `:2555`；单图“处理下一张”按钮仍可见 `:449`。
- 描述：处理中点击“处理下一张”会把 `B.pages` 置空，随后循环取到 `undefined` 页，逐页异常被吞并汇总成“完成 0 页”，或状态错乱。
- 建议：`resetAll` 包装先检查 `B.busy`，忙时提示并直接返回；`lockUI(true)` 时禁用/隐藏该按钮。

### R5【必须修】批量确认会把单图下载按钮解锁，可能下载过期结果

- 位置：`batch_module.js:767-771`（批量确认调用 `__JX_FLOW_SET('done')`）；`flow_gate.js:35-37`（`state === 'done'` 才启用 `btnDownload`）；生成文件 `:447`、`:2539-2542`。
- 描述：单图结果区与“下载修复结果”按钮在批量模式下没有隐藏。若用户先前在单图模式修复过，`S.resultData` 仍保留旧图；批量点击“确认满意，启用导出”后，单图下载按钮被启用，点击会下载旧的单图结果而非批量产物。
- 建议：批量确认不要复用单图 `done` 状态；为批量单独维护闸门。进入批量模式时清空 `S.resultData`，或在 `mode-batch` 下隐藏单图结果区/下载按钮。

### R6【建议修】`localStorage.setItem` 未包裹异常

- 位置：`batch_module.js:598-600`（读取有 `try/catch`）；`batch_module.js:608-616`（`localStorage.setItem(TPL_KEY, ...)` 裸调用）；生成文件 `:2089`、`:2104`。
- 描述：`file://` 下部分浏览器把每个本地文件视为不透明源，`localStorage` 可能不可访问；隐私模式/配额已满也会抛 `SecurityError`/`QuotaExceededError`。读取被保护但写入没有。
- 建议：写入同样 `try/catch`，失败时提示“模板仅本次会话有效”，避免未捕获异常打断面板。

### R7【建议修】回退下载的 Blob URL 固定 1.5 秒后 revoke，偏短

- 位置：`batch_module.js:588-592`；生成文件 `:2079-2082`。
- 描述：某些浏览器/慢盘/下载管理器在点击后超过 1.5 秒才真正读取 URL，提前 revoke 会造成失败或空文件。
- 建议：延长到 60 秒，或在下载完成后/`pagehide` 时统一 revoke；至少不要依赖固定短定时器。

### R8【建议修】内联库造成首开主线程解析开销

- 位置：`build_batch.py:31-36`（库清单）、`:130-137`（以经典 `<script>` 内联注入）；生成文件 `:1402-1463`（约 890 KB 主线程 JS 需解析/编译后才继续）；worker 文本 `:1465`（约 1.1 MB）。
- 描述：单文件约 2.1 MB，无 HTTP 缓存；即使只用单图模式，也要先解析 pdf.js + JSZip + pdf-lib。低端机/冷启动/机械盘上会放大“首次打开慢”；worker 首次使用前还要 `textContent` 取出 1.1 MB 字符串并创建 Blob。
- 建议：把 JSZip/pdf-lib 改为按需求值（如存 `text/plain` 后在首次导出时注入/执行），或提供轻量版与完整版两种构建；保留 worker 为 `text/plain` 的做法本身正确。

### R9【建议修】worker Blob URL 未释放，且回退路径未验证

- 位置：`batch_module.js:78-91`（`URL.createObjectURL(blob)` 后未 `revokeObjectURL`）；`:90` 注释称失败会“退回主线程解析”；生成文件 `:1571-1580`。
- 描述：单页生命周期内只创建一次，泄漏量小；若 `pdfjsLib` 版本/worker 不匹配或 Blob worker 被浏览器策略拦截，`getDocument` 处的失败不会被 `initPdfWorker` 的 `catch` 捕获，而是冒泡到 `loadFiles` 的 `catch`（`:173-176`），只显示“读取失败”。**实测补充**：`08_自测/html/report_browser_compat.json` 的 Chrome/Edge × file/http 四场景均真实创建了 `new Worker(blob:...)`（`fakeWorkerFallback=false`，拆页 10/10，warning/error/pageerror 均为 0），所以“主线程回退未验证”在本夹具下应改判为“未发生”；该结论仅限 Chrome/Edge 桌面版，其他浏览器仍未知。file:// 下 `workerSrc` 与实际 Worker URL 不一致是 pdf.js 对 `origin=null` 包 wrapper 所致，功能正常。
- 建议：在 `pdf.destroy()` 后 revoke worker URL；对 `getDocument` 失败仍应给出明确诊断（当前提示过于笼统）；保留其他浏览器的兼容性实测。

### R10【建议修】拆页阶段一次性把所有页面转为 PNG dataURL，内存与首屏延迟偏高

- 位置：`batch_module.js:94-120`（`MAX_SIDE=2600`，逐页 `c.toDataURL('image/png')` 存入 `B.pages`）；`:143-179`（加载完才 `showPage(0)`）。
- 描述：`CHUNK=5` 只作用于修复阶段，不作用于拆页。多页 PDF 会累积大量 base64 PNG，首次可交互时间随页数线性增长，低配设备可能卡顿或失败。
- 建议：首屏只解码并展示第 1 页，其余页面延后拆；或用 Blob/ImageBitmap 替代 dataURL 常驻。

### R11【建议修】导出提示是绝对化承诺，与回退现实冲突

- 位置：`preview_section.html:23-30`，尤其 `:29`“会直接写入你选择的位置，避免 ZIP 被 Windows 标记为网络来源而误拦截”。
- 描述：在 Firefox/Safari、激活失效、策略拦截时都会回退 `<a download>`，仍会产生 MOTW。
- 建议：改为条件化文案，例如“支持直接写入时保存到指定位置；不支持时回退普通下载，可能被 Windows 标记，请右键解除锁定”。

### R12【可接受偏建议】导出闸门只靠 `display` 切换，缺少 `disabled` 与结果校验

- 位置：`batch_module.js:638-644`（`syncExportGate` 仅改 `style.display`）；`:767-772`（确认处理器不校验 `hasResult`）；`preview_section.html:19-30`（按钮初始无 `disabled`）。
- 描述：正常点击路径由 `exportZip/exportPdf` 的 `B.confirmed` 校验兜底（`:515`、`:533`），风险有限；但自动化/脚本点击或异常状态可绕过显示层。
- 建议：同步设置 `disabled`，确认按钮点击时再次校验 `hasResult`。

### R13【可接受风险】`showSaveFilePicker` 浏览器覆盖有限

- 位置：`batch_module.js:563`（仅做存在性判断）；MDN 将 `showSaveFilePicker()` 标为 Limited availability、实验性、需安全上下文与用户激活。
- 描述：`file://` 按规范属于安全上下文，但 Chromium 桌面通常可用，Firefox/Safari 不提供；策略、嵌入环境、旧版本也可能不可用。存在性检测不能证明可调用。
- 建议：保留回退路径并在 UI 中说明；不要把它当作唯一保存机制。

### R14【可接受风险】测试钩子暴露

- 位置：`batch_module.js:824-885`（`window.__JXB.*`，含 `tryExportZip`）。
- 描述：本地离线工具中不是安全边界，但自动化脚本可绕过 UI 闸门；仅用于自测，生产可接受。

### R15【可接受风险】构建脚本默认同步发布

- 位置：`build_batch.py:171-185`（未带 `--no-publish` 时调用 `发布到Pages.py`）。
- 描述：属于交付流程而非运行时风险；误跑构建会同步发布。需要可控发布时使用 `--no-publish`。

---

## 2. 专项检查结论

### 2.1 `showSaveFilePicker` 时机与用户激活

- **确认在异步生成 Blob 之后**：`exportZip` 的 `await zip.generateAsync`（`:526`）与 `exportPdf` 的 `await doc.save()`（`:548`）完成后才调用 `saveBlob`（`:528`、`:551`），picker 在 `:573`。
- **确认不再保证用户激活**：中间还有多页循环中的 `await tick()`（`:546`）和 PNG/JPEG 解码/嵌入；MDN 要求 transient user activation，`SecurityError` 会在此场景出现。
- **建议**：把“选位置”提前到点击同步阶段，或把 Blob 生成与保存解耦到“确认预览”阶段。

### 2.2 `file://` 下的 File System Access API

- 规范层面 `file://` 是安全上下文（MDN Secure contexts 明确列为 Secure ✅）。
- 但 `showSaveFilePicker` 是 Limited availability / 实验特性，Chromium 桌面较常见，Firefox/Safari 基本不提供；企业策略或特殊嵌入环境也可能拒绝。
- 当前代码只检查 `window.showSaveFilePicker` 是否存在，**不能保证调用成功**；必须保留回退并给出准确提示。

### 2.3 pdf.js worker、内联库与首开延迟

- worker 以 `text/plain` 内联（`build_batch.py:139-144`；生成 HTML `:1465`），运行时转 Blob URL（`batch_module.js:87-88`）。这个设计能避开“file:// 下外部 worker 脚本跨域”问题，方向正确。
- 风险点：worker URL 未 revoke；`initPdfWorker` 的 `catch` 只覆盖创建阶段，不覆盖 `getDocument` 的 worker 启动失败。实测（`report_browser_compat.json`，Chrome/Edge × file/http 四场景）证明 blob worker 均真实生效、无 fake worker 回退，因此该路径在本夹具下不是故障源；但 `getDocument` 失败时仍只有笼统的“读取失败”提示。
- 主线程需解析约 890 KB 库脚本（生成 HTML `:1404-1427`、`:1429-1443`、`:1445-1463`），加 2.1 MB 单文件读取，是首开延迟的主要静态因素。

### 2.4 localStorage / Blob URL / 取消 / 回退 / 状态闸门 / 并发

- **localStorage**：读保护、写不保护（`batch_module.js:599` vs `:614`），`file://` 下可能抛异常。
- **Blob URL revoke**：回退下载固定 1500 ms（`:592`）偏短；worker URL 不 revoke（`:88`）。
- **取消异常**：`AbortError` 被正确识别为 `'canceled'`（`:583`），不误报失败，这是优点；但返回值无人使用，且 `createWritable/write/close` 的 `AbortError` 也可能被误判为用户取消。
- **回退提示**：`:593` 把所有失败都说成“不支持直接写入”，与真实原因不符，也未提醒 MOTW 风险。
- **状态闸门**：批量闸门在 `syncExportGate`（`:639-644`），单图闸门在 `flow_gate.js:35-37`；两者被批量确认错误串接（`:770`），见 R5。
- **并发点击**：`B.busy` 只保护 `loadFiles`/`runBatch`（`:146`、`:297`），未保护导出（`:773-774`）与 `resetAll`（`:792-796`），见 R3/R4。

---

## 3. 修复建议（按优先级）

### 必须修

1. 把 `showSaveFilePicker` 移到点击事件同步阶段：点击时先取 `handle`，再异步生成 Blob，最后 `createWritable/write/close`；取消则不生成，失败则不创建空文件，不支持才回退下载。备选为确认阶段预生成 Blob 后缓存（R1）。
2. 细化异常分类与提示，区分取消、安全策略拒绝、写入失败；写入失败不要静默再下载（R2、R11）。
3. 给导出加 `exporting` 锁并禁用按钮，防止并发导出（R3）。
4. `resetAll` 在 `B.busy` 时拦截；忙时禁用“处理下一张”（R4）。
5. 解耦批量确认与单图 `done` 状态，进入批量时清理 `S.resultData` 或隐藏单图下载区（R5）。

### 建议修

6. `localStorage.setItem` 加 `try/catch` 与降级提示（R6）。
7. 回退 Blob URL 延长 revoke 或改在页面卸载时统一释放（R7）。
8. 拆分/延迟求值 JSZip、pdf-lib，降低单图模式首开解析成本（R8）。
9. `pdf.destroy()` 后 revoke worker URL；为 `getDocument` 失败补充明确诊断。Chrome/Edge 四场景已实测 worker 生效，无需优先处理主线程回退，但其他浏览器仍需覆盖（R9）。
10. 拆页阶段改为首屏优先/延迟拆页，避免多页 PDF 一次性堆积 dataURL（R10）。
11. 导出闸门同步设置 `disabled`，确认时校验 `hasResult`（R12）。

### 可接受风险

12. `showSaveFilePicker` 覆盖有限，`file://` 下不能保证可用；保留并明确说明回退路径（R13）。
13. `window.__JXB` 测试钩子暴露，本地离线工具可接受（R14）。
14. 构建脚本默认发布，运行时无影响；按需使用 `--no-publish`（R15）。

---

## 参考事实

- MDN `Window.showSaveFilePicker()`：Limited availability、实验性、仅安全上下文、**要求 transient user activation**，`SecurityError` 在非用户交互调用时抛出。
- MDN `Secure contexts`：`file:///path/to/resource.html` 被列为 Secure，但具体 API 仍受浏览器实现与策略限制。

---

## 4. 修复后复测记录（2026-12-09 晚）

以下风险已在生产代码中修复并复测，原风险描述保留作为历史定位依据：

- R1/R2/R3/R7/R11 已修：改为点击同步阶段先取保存目标，再异步生成 Blob；区分取消、策略拒绝、写入失败；新增 `B.exporting` 并发锁；回退 Blob URL 延长到 60 秒；提示改为条件化文案。
- R4/R5/R6/R12 已修：`resetAll` 在忙时拦截；批量确认不再解锁单图下载按钮；模板写入加 `try/catch`；导出闸门同步 `disabled` 并校验结果。
- R8/R9/R10 未改：属于性能优化/内存优化，本次夹具下未造成失败，列为后续建议。
- 复测：流程闸门 35/35、批量 E2E 31/31、下载专项 7/7、跨浏览器 4/4、算法 17/18（唯一失败为基准既有的“贴左上角 smart”）。
- 用户激活验证：新增测试断言保存对话框调用时 `navigator.userActivation.isActive === true`，已通过。
- 补充实测：`report_download_activation_risk.json` 用 10 页小 PDF 与 1.79MB/8 页大 PDF 验证，点击→picker 延迟均为 0–1ms，`isActive=true`；受控实验显示 5.5 秒后 `isActive=false`，证明原“先生成后取句柄”确有时间窗口风险。并发双击、60 秒 Blob URL、忙时重置守卫、批量确认不解锁单图下载均 NOT_CONFIRMED（已修复）。
- 更正（由 download-flow-tester 指出）：R3 原描述中“`lockUI` 未包含 `btnZip`/`btnPdf`”不准确——审查时版本的 `lockUI` 已包含这两个按钮，但只在 `loadFiles`/`runBatch` 期间调用；真正的导出阶段当时无锁，现已由 `B.exporting` + `setExportButtonsDisabled` 补齐。R3 位置行已同步更正。
- 本地实测：`08_自测/html/report_browser_compat.json`（Chrome/Edge × file/http 四场景 PASS，worker 真实创建、无 fake worker 回退；未触发真实保存按钮，故不含 picker 的 `error.name` 数据）。
