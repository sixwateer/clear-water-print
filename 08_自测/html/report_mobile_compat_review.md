# 净像去水印 · 移动端 / QQ 浏览器兼容性只读审查

- 审查时间：2026-12-09
- 审查性质：**只读**，未修改任何生产文件；仅新增本报告。
- 审查对象：
  - 生成页 `02_HTML版/净像去水印_普通版_双击即用.html`（当前 2.1 MB / 2691 行，行号以该版本为准）
  - 源 `02_HTML版/batch_build/batch_module.js`、`flow_gate.js`、`batch_ui.html`、`preview_section.html`、`batch_style.css`
  - 基准单图逻辑（内联于生成页 `:500-1400`）与既有测试报告 `08_自测/html/report_browser_compat.json`、`report_static_review.md`
- 方法：静态代码走查 + Chrome 桌面版 390×844 移动视口模拟实测（`puppeteer-core`，仅用于核对 API 表面与触摸事件默认行为）。**模拟不等于真机 X5**，下文明确区分。

## 0. 高信号结论

1. **不会因新 API 直接抛错阻断**：`showSaveFilePicker` 有存在性检测与 `<a download>` 回退（`batch_module.js:526,548-559`）；`navigator.userActivation` 生产代码从未读取，只在自测脚本里用（`test_download_activation_risk.js:65`），旧 WebView 缺失不影响运行。
2. **移动端真正的阻断风险在“回退链”和文件读取**：单图下载用未挂载 DOM 的 `<a>` + data URL（生成页 `:1378-1382`）；批量 PDF 依赖 `File.arrayBuffer()`（`batch_module.js:156`）；图片靠 `file.type` 严格前缀判断（生成页 `:650`、`batch_module.js:158`）。这三点在 QQ 浏览器 X5 / 旧 Android WebView 上可能导致“点了没反应 / 图片被拒 / PDF 读取失败”。
3. **移动端性能瓶颈是 dataURL 常驻内存**：`B.pages[].png` 全量保留（`:110-114`、`:136-140`），结果再存 `resultPng`（`:319`），`MAX_SIDE=2600`（`:95`）。多页 PDF 在 390px 低配机上比桌面更容易 OOM/闪退，与“分块处理释放位图”的注释（模块头 `:11`）并不完全一致。
4. **触摸滑块实际会带着页面一起滚**：单图与批量的对比滑块 `touchmove` 处理器都不调用 `preventDefault()`（生成页 `:1362-1376`、`batch_module.js:471-490`）；实测 `defaultPrevented=false`。这是明确的移动端体验缺陷，且批量侧还用了 `{passive:true}`，连阻止的可能都没有。
5. **`_coonsSafe` 不构成移动阻断**：已落地为替换 `_coons` 函数体（生成页 `:1045-1067`），内存与原版相同（最坏 out≈35 MB）、计算仅多入口 O(1)；先前提示的 `at()` 闭包已移除，逐像素改为直接索引，无每像素函数调用。详见第 3 节。
6. 现有浏览器实测只覆盖 Chrome/Edge 桌面 × file/http（`report_browser_compat.json:14-23`），**没有任何 QQ 浏览器 / 真机 Android WebView / iOS Safari 数据**；移动适配目前只能算“静态可达”，不能算“已验证”。

---

## 1. 新 API / Web 平台能力逐条风险

| 能力 | 代码位置 | X5 / 移动 Chromium / 旧 WebView 风险 | 结论 |
|---|---|---|---|
| `showSaveFilePicker` | `batch_module.js:526,536-544`；生成页 `:2016,2026` | MDN 标为**有限可用 / 实验性 / 仅安全上下文 / 需要瞬态用户激活**，非 Baseline；X5、多数移动 WebView、Firefox、Safari 通常不提供。代码只在 `:526` 做存在性判断，不能证明可调用；`SecurityError`/`TypeError` 已在 `:541-545` 捕获并回退。桌面 Chrome 移动模拟仍返回 `function`，**不能据此推断真机可用**。 | 可接受风险：保留回退，但 UI 文案“选择位置保存”（`preview_section.html:26-28`）在移动端兑现不了，需诚实提示。 |
| `navigator.userActivation` | 生产代码无引用；`test_download_activation_risk.js:65`、`test_flow_gate.js:211` | 旧 WebView 可能是 `undefined`；测试脚本需自行判空（`test_flow_gate.js:211` 已判空）。生产路径不依赖它，不会阻断。 | 可接受风险：仅影响测试可移植性。 |
| File System Access API（`createWritable/write/close`） | `batch_module.js:562-575` | 仅在拿到 handle 后执行；环境不支持则根本不会进入。`write` 失败有独立分支与提示（`:570-574`），不会静默再下载。 | 可接受风险：设计正确。 |
| Blob URL / `URL.createObjectURL` | 下载回退 `:550`、worker `:88-89`；生成页 `:1578-1579,2040` | 移动浏览器普遍支持；本次移动模拟 `typeof URL.createObjectURL === "function"`。风险是**生命周期**：worker URL 从不 revoke（`:88-89`，约 1.06 MB 文本常驻）；下载 URL 固定 60 秒后 revoke（`:553`），大 ZIP/PDF 在 60 秒内占着底层 Blob 内存。 | 建议修：worker URL 在 `pdf.destroy()` 后释放；60 秒虽比原 1.5 秒安全，但低端机可考虑 `pagehide` 兜底。 |
| `URL.revokeObjectURL` | `:553`；worker 路径缺失 | 同上。60 秒比原 1.5 秒更稳，但移动浏览器切后台/被杀时定时器不可靠，泄漏只持续到页面销毁，非阻断。 | 建议修（非阻断）。 |
| `localStorage` | `:669`（读有 try）、`:684-690`（写已有 try）；生成页 `:2159,2175` | `file://` 下部分移动 WebView 视为不透明源，或隐私模式/配额满会抛异常。当前读写**都已保护**，写失败会提示“模板仅本次会话有效”。本次 Chrome file:// 模拟可写。 | 已可接受；无需再修。 |
| Canvas `toDataURL` | 单图 `:971`；拆页 `:111,137`；结果 `:319`；图标 `:111`（flow_gate）/生成页 `:2580,2618` | `image/png`/`image/jpeg` 支持广泛，不阻断。但大图 dataURL 是**移动内存与预览失败**的主因：2600px 页约 6.8 MP，PNG base64 常达数 MB，`B.pages` 同时持有全部页。 | 建议修（多页场景升级为必须修，见 M5）。 |
| `getContext('2d',{willReadFrequently:true})` | 生成页 `:557,941`；`batch_module.js:268,356` | 旧浏览器把未知选项忽略、照样返回 2D context，**不阻断**；移动模拟返回正常。代价是可能走软件光栅化，`drawImage`/pdf 渲染略慢，但此处本来就要反复 `getImageData`，总体合理。 | 可接受风险。 |
| `File.prototype.arrayBuffer()` | `batch_module.js:156`（`await f.arrayBuffer()`） | 这是较新的 Promise API；`FileReader.readAsArrayBuffer` 自 2015 年即 Baseline，覆盖旧 WebView 更广。X5 老内核/旧 WebView 缺失时直接 `TypeError`，PDF 批量整条链路失败（异常被 `:174-176` 吞成“读取失败”）。 | **必须修**（M3）。 |
| `file.type` 前缀判断 | 单图生成页 `:650`；批量 `batch_module.js:158`（PDF 有文件名兜底 `:155`，图片没有） | 部分移动 WebView / 第三方文件管理器返回的 `File.type` 为空字符串，导致合法图片被判为“请选择图片文件”或被跳过。 | **必须修**（M2）。 |
| `Element.closest()` | `batch_module.js:822,832,837` | 现代 X5/Chromium WebView 支持；很旧的 Android WebView 不支持，会让缩略图/候选框点击失效（不崩，但批量交互失灵）。 | 建议修（可用简单 `dataset` 遍历兜底）。 |
| `clip-path: inset()` | 生成页 `:140,1358,1367`；`batch_module.js:454,477` | 移动模拟 Chrome `CSS.supports('clip-path','inset(0 50% 0 0)') === true`；旧 X5/WebKit 可能只认 `-webkit-clip-path`。不支持时对比层不裁切，用户看到的是“原图盖住修复图”，误以为修复没生效。 | 建议修（补 `-webkit-` 前缀）。 |
| `scrollIntoView({behavior:'smooth'})` | 生成页 `:932,1388`；`batch_module.js:340` | 老 WebView 忽略 options 退化为瞬时滚动，极老实现可能抛错；非阻断。 | 可接受风险（可加 try/catch 更稳）。 |
| `prompt()` 存模板 | `batch_module.js:680` | 部分内嵌 WebView 屏蔽 `prompt`，返回 `null` 后直接 return，仅“存模板”不可用。 | 建议修（用页面内输入替代）。 |
| Worker from Blob（`pdf.js`） | `batch_module.js:81-99`；生成页 `:1577-1588` | `Blob` + `URL.createObjectURL` + `Worker` 在移动模拟均可用；既有实测 Chrome/Edge 四场景均真实创建 worker（`report_browser_compat.json` 各场景 `worker.created=true`、`fakeWorkerFallback=false`）。但 X5 对 `file://` 下 blob worker 的限制未验证；失败时会冒泡到 `:174-176` 只提示“读取失败”。 | 建议修（补明确诊断与图片模式引导），不是已知阻断。 |
| `<a download>` + data URL / Blob URL | 单图生成页 `:1380`（**未 append、data URL**）；批量回退 `:548-553`（append、Blob URL、60s revoke） | 桌面 Chromium 容忍游离 `<a>`；移动端（特别 iOS Safari / 部分 X5）对游离节点或 data URL 的 `download` 更挑剔，可能改为打开新标签/预览而不下载。批量路径的写法更稳。 | **必须修**（M1）：统一到批量写法。 |

实测补充（Chrome 移动模拟，非 X5）：`showSaveFilePicker=function`、`userActivation=object`、`File/Blob.arrayBuffer=function`、`clip-path inset` 支持、`localStorage` 可写、`innerWidth=docScrollWidth=bodyScrollWidth=390`（无横向溢出）、`#stage` 的 `touch-action:none` 生效。这组数据只说明**当前桌面 Chromium 的移动布局没有溢出**，不能外推到 X5。

---

## 2. 触摸、按钮、文件选择、预览、布局的阻断检查

### 必须修

- **M1 单图“下载修复结果”在移动端可能无反应**：生成页 `:1378-1382` 创建 `<a>` 后直接 `a.click()`，既没 `appendChild`，`href` 还是 data URL。批量回退 `:548-559` 已经是更兼容的 Blob URL + append + 延迟 revoke。建议把单图下载也改成同一 helper（可复用 `fallbackDownload`），完全一致地 append/remove。
- **M2 图片 MIME 空值被拒**：生成页 `:650` `file.type.startsWith('image/')`；`batch_module.js:158` `f.type.indexOf('image/') === 0`。建议改为 `type` 为空时按扩展名 `/\.(png|jpe?g|webp|gif|bmp)$/i` 判定，仍失败再交给解码器报错。PDF 在 `:155` 已有文件名兜底，图片应对齐。
- **M3 PDF 批量读取依赖较新 API**：`batch_module.js:156` `await f.arrayBuffer()`。建议加 `typeof f.arrayBuffer === 'function' ? ... : new Promise(...FileReader.readAsArrayBuffer...)` 兜底，避免旧 WebView 上“读取失败”且无有效诊断。
- **M4 对比滑块触摸拖拽会滚动页面**：单图 `:1361-1376`、批量 `batch_module.js:470-490`。两处 `slide()/bpSlide()` 都不 `preventDefault()`；批量还是 `{passive:true}`，被浏览器明确禁止阻止。实测合成 `touchmove` 的 `defaultPrevented=false`。建议在拖拽态的 `touchmove` 中调用 `e.preventDefault()` 并把批量监听器改为 `{passive:false}`；同时补 `touchcancel` 复位 `dragging/bpDrag`，避免来电/系统手势打断后状态卡住。
- **M5 多页 PDF 的内存增长可能触发移动端崩溃**：`batch_module.js:95`（`MAX_SIDE=2600`）、`:110-114` 与 `:136-140`（每页 PNG dataURL 常驻）、`:319`（结果 dataURL 再常驻）。`CONFIG.maxDisplayWidth=760`（生成页 `:515`）只限制**显示**，不限制源数据。10 页 A4 在实测夹具里每页 1190×1684（`report_browser_compat.json` 的 `firstPage`），base64 常驻已是数十 MB 量级；低端移动 WebView 堆上限更低。建议移动端按 `deviceMemory`/视口宽度降低 `MAX_SIDE`，或拆页阶段只保留首屏页 + 懒加载其余页，并在结果导出后释放中间 dataURL。

### 建议修

- **画布触摸状态缺 `touchcancel`**：生成页 `:867` 与 `batch_module.js:870` 只监听 `touchend`。系统手势打断后 `S.drawing`/`lineState.active` 可能残留；补 `window.addEventListener('touchcancel', up)`（批量侧同时触发 `syncFromStage` 要判空）。
- **框选手柄命中区**：`HANDLE=8/HIT=12`（生成页 `:555`）在 `pos()`（`:755`）按 `stage.width/boundingRect.width` 换算，390px 视口下显示 760px 画布会被 CSS 缩到约 342px，`hitHandle` 的 `14*k` 机制（`:770-774`）能补偿到约 14 CSS px；但 `.pg-skip` 只有 `font-size:10px;padding:3px 0`（`batch_style.css:30`），触控靶远小于 44px，容易误触切页而非跳过。建议加大移动端命中区。
- **文件选择入口**：`batch_ui.html:8` 的 `accept="application/pdf,image/*" multiple hidden` 在移动文件选择器上 `multiple` 常被忽略、混合 MIME 过滤表现不一；文案“拖入 PDF”（`batch_ui.html:4`）在手机上无从操作。点击入口本身（`:812`）可用；建议文案改为“点击选择”，并提示一次选多张可能受限。
- **预览大 dataURL**：`batch_module.js:452-453` 直接把多 MB dataURL 赋给 `<img>`，单图 `:1354-1359` 同理；低端机首帧可能白屏。可改用 Blob URL 或减少同时可见的 `<img>` 数量。
- **提示文案**：`preview_section.html:29` 已改为条件化文案（比旧“直接写入避免 MOTW”好）；但移动端几乎没有 picker，实际总是“普通下载，可能被 Windows 标记”，对手机用户语义错位。建议按 `window.showSaveFilePicker` 是否存在动态改文案。

### 可接受风险 / 非阻断

- 布局：生成页 `:5` viewport、`:162-165` 860px 断点、`:238-241` 560px 断点、`batch_style.css:72-75`；390px 模拟无横向溢出，截图 `08_自测/html/移动端_390px.png` 也未见重叠。Hero 标题在 390px 下末字换行，属观感问题。
- `#stage{touch-action:none}`（生成页 `:106`）与 `down/move` 的 `preventDefault()`（`:787,826`）配对正确，画布框选在触摸下不会被页面滚动抢走。
- 按钮禁用链路：`flow_gate.js:35-44` 用 `disabled` 而非仅样式；`batch_module.js:517-521,713-721` 同步 `disabled` 与显示，移动端同样生效。
- `<input type=file>` 由用户点击触发 `.click()`（生成页 `:564`、`batch_module.js:812`），X5/Chromium 允许，非阻断。

---

## 3. `_coonsSafe` 类补丁对移动端性能 / 内存的评估

仓库当前 grep 仍无 `_coonsSafe` 字符串；据 algo-edge-researcher 2026-12-09 定型信息，补丁是**替换 `_coons` 函数体**（生成页 `:1045-1060`），签名 `(region,w,h,edge)`；`edge` 省略或四边都不触边时 `il=ir=it=ib=0`，与原版逐字节一致（对方实测非触边 `diffBytes=0`）。`smartFill` 两处 smooth 分支（生成页 `:1111-1114`、`:1117-1120`）传 `edge`，`lineRemove` 调用不传；无递归、不碰 DOM / Web API / 新标准，语法基线已大量使用。

- **内存无增量**：只保留原有 `out = new Float32Array(region.length)`（约 12 字节/像素），不新增 Uint8Array 或其他大数组、无逐像素分配。最坏画满 1280×2278 时 out≈35 MB，与原版完全相同。基准触边 ROI 为 137×77≈1.05 万、273×106≈2.89 万、258×106≈2.73 万像素；超大框 1036×846≈87.6 万但不触边不生效；极端全画布≈2.92M 像素本就是原算法规模。移动端不新增 OOM 面。
- **计算增量接近 0**：循环层数不变（`for c → for j → for i`），每像素仍是 top/bot/lf/rt + 4 角共 8 次取样与同样算术；只在入口多 O(1) 的 `m/il/ir/it/ib` 计算，无新增逐像素遍历。
- **实现细节已复核**：生成页 `:1045-1067` 的 `_coons(region,w,h,edge)` 使用 `const t=(j*w+i)*3` 与 `region[(it*w+i)*3+c]` 等**纯直接索引**，已无 `at()` 闭包/每像素函数调用（algo 侧确认生成页无 `const at`）。循环层数、取样次数、out 缓冲与 `_diffuse` 迭代均未变。
- 仍需守住：①不新增逐像素分配/数组（避免 GC 抖动）；②不提高 `_diffuse` 迭代（生成页 `:1121` 已 `max(iters,150)`，配置最高 640，`:516`）——移动端耗时主要在这里；③不做全图扫描，仅在 `x1..x2, y1..y2`（生成页 `:1080-1083`）。
- **结论：移动端可接受，不列为必须修**。10 页夹具在 390px 移动模拟下 `run.ms=3277`、10/10 成功、页面错误 0（`report_mobile_compat.json`），与桌面约 3.0s 同一量级；无FAIL。

---

## 4. 分级建议（优先避免阻断）

### 必须修（阻断 / 高概率功能失效）

1. **M1** 单图下载统一为 Blob URL + append 到 body + 延迟 revoke（生成页 `:1378-1382` → 复用 `batch_module.js:548-559`）。
2. **M2** 图片类型判定加扩展名兜底（生成页 `:650`；`batch_module.js:158`），对齐 PDF 的 `:155` 写法。
3. **M3** `f.arrayBuffer()` 加 `FileReader.readAsArrayBuffer` 兜底（`batch_module.js:156`）。
4. **M4** 两处对比滑块 `touchmove` 拖拽时 `preventDefault()`、批量改 `{passive:false}`、补 `touchcancel`（生成页 `:1361-1376`；`batch_module.js:471-490,870`）。
5. **M5** 移动端批量内存上限：按设备/视口降低 `MAX_SIDE=2600`（`:95`）或懒加载页面，避免多页 dataURL 常驻崩页。

### 建议修（体验 / 可诊断性）

6. 补 `touchcancel` 复位（生成页 `:867`、`:870`）；加大 `.pg-skip` 触控靶（`batch_style.css:30`）。
7. worker Blob URL 在 `pdf.destroy()` 后 revoke（`batch_module.js:88-89,120`），并为 `getDocument` 失败给明确提示（`:98,174-176`）。
8. `clip-path` 补 `-webkit-`（生成页 `:140,1358,1367`；`batch_module.js:454,477`）。
9. `Element.closest` 兜底（`batch_module.js:822,832,837`）、`prompt()` 替代（`batch_module.js:680`）、`scrollIntoView` options 包 try/catch（`:340`）。
10. 按 `showSaveFilePicker` 能力动态改导出文案（`preview_section.html:26-29`）。
11. `_coonsSafe` 已内联直接索引并通过 390px 性能回归（10 页 3277ms、10/10、0 错误）；非阻断项。

### 可接受风险（保留 + 说明即可）

12. `showSaveFilePicker` / File System Access API 在 X5 与多数移动浏览器缺失：已有能力检测 + 回退 + 异常分类（`batch_module.js:526,541-545,562-575`），不会抛到页面。
13. `navigator.userActivation` 只用于测试（生产无引用），旧 WebView 缺失不影响用户。
14. `localStorage` 读写均已有 try/catch（`batch_module.js:669,684-690`）。
15. `willReadFrequently` 未知选项被忽略不阻断；390px 布局无横向溢出；`disabled` 闸门在移动端有效。
16. `window.__JXB` 测试钩子暴露（`batch_module.js:914-974`）：本地离线工具可接受。

---

## 5. 测试缺口（给后续真机验证的清单）

- 现有浏览器报告仅 Chrome/Edge 桌面 × file/http（`report_browser_compat.json:14-23`），未点击真实保存按钮；下载与激活验证是 stub（`report_download_flow.json:8`、`report_download_activation_risk.json:23`）。
- 需要真机/模拟器覆盖：QQ 浏览器 X5、Android WebView（旧版）、iOS Safari / 微信 WKWebView；场景为：①单图下载是否落盘；②空 MIME 图片能否上传；③多页 PDF 能否拆页并导出；④对比滑块拖动是否带动页面滚动；⑤10 页以上是否闪退。
- 本次 Chrome 390px 模拟下 `showSaveFilePicker` 仍存在，说明**桌面浏览器移动模拟无法替代真机能力探测**；报告中“可接受风险”均建立在回退路径可达的前提上。

## 参考事实

- MDN `Window.showSaveFilePicker()`：有限可用、实验性、仅安全上下文、需瞬态用户激活；`SecurityError` 在非用户交互时抛出。
- MDN `FileReader.readAsArrayBuffer()`：Baseline，2015-07 起主流浏览器可用；`Blob.arrayBuffer()` 是较新的 Promise API。
- 既有仓库实测：`08_自测/html/report_browser_compat.json`、`report_download_activation_risk.json`、`report_static_review.md`（后者第 4 节确认导出时机/异常分类/并发闸门已修，本报告不再重复计为风险）。
