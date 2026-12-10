# LaMa 前端引擎独立核查报告

- 核查人：lama-verifier（独立视角，不采信实现者自报）
- 日期：2026-12-10
- 被测对象：
  - `02_HTML版/batch_build/lama_engine.js`（引擎本体，628 行）
  - `02_HTML版/batch_build/patch_sources.py::patch_lama`
  - `02_HTML版/batch_build/build_batch.py`（注入逻辑）
  - `02_HTML版/batch_build/batch_module.js`（repairPageCanvas / runBatch）
  - `02_HTML版/净像去水印_普通版_双击即用.html`（装配结果，只读核对）
  - `08_自测/html/test_lama_gate.js`（新增自测）
- 基线测试：run.js 18/18 通过；test_flow_gate.js 35/35；test_batch_e2e.js 31/31；test_lama_gate.js 10/10。
- 新增独立 tiling 单测：`08_自测/html/_tmp/test_lama_tiling.js`（21/21 通过，其中 1 项为“故意证明 bug”）。

---

## 一、阻断级 bug（必须修，否则 AI 修复功能完全不可用）

### BUG-1 阻断：`blendTile` 引用未定义变量 `ry1` / `rx1` → ReferenceError

- 位置：`lama_engine.js:334`（函数签名）、`:338`（`py >= ry1`）、`:345`（`px >= rx1`）
- 现象：`blendTile(out, ..., rx0, ry0, roiW, roiH, ...)` 的参数表里没有 `rx1/ry1`，
  函数体却直接引用。IIFE 处于 `'use strict'`，运行时第一个 tile 的第一次循环就抛
  `ReferenceError: ry1 is not defined`。
- 影响：模型下载、推理都跑完后，进入拼图阶段立即崩溃 → 被 `runLama` 的 `.catch`
  捕获 → 永远回退智能修复。也就是说**当前 AI 修复永远出不了结果**。
- 证据：`test_lama_tiling.js` 测试 0 直接复现（原版函数抛出 ReferenceError）。
  基线 `test_lama_gate.js` 之所以全绿，是因为它只测到“未加载时 reject NOT_LOADED”，
  从未真正走 `_doInpaint` 的拼图路径。
- 修复建议（任选其一）：
  1. 函数体改 `py >= (ry0 + roiH)`、`px >= (rx0 + roiW)`；
  2. 或在签名里补 `rx1, ry1` 两个参数并在调用处传入 `roi.x1, roi.y1`。

### BUG-2 阻断：worker 结果以 ArrayBuffer 传回，`blendTile` 却按 Float32Array 索引 → 静默全黑

- 位置：`lama_engine.js:217`（worker 发 `ab` = ArrayBuffer）、`:237`（`p.resolve(m.data)`）、
  `:352-354`（`out[dp]` / `out[N+dp]` / `out[2*N+dp]`）
- 现象：worker 端 `o.data.buffer.slice(...)` 得到的是 **ArrayBuffer**，经 postMessage
  transfer 后主线程 `runInWorker` 直接 `resolve(m.data)`（ArrayBuffer）。`_run` 原样返回，
  `_inpaintRoi` 里 `var out = await self._run(input)` 得到的还是 ArrayBuffer，交给
  `blendTile` 后 `out[dp] === undefined` → `accR[lp] += undefined*w` 变成 `NaN`。
- 影响：修掉 BUG-1 之后才会暴露。`writeBack` 里 `clamp255(Math.round(NaN))` 返回 `NaN`，
  写入 `Uint8ClampedArray` 时被归 0 → **mask 区域整体变黑**，且不抛任何异常（比崩溃更难察觉）。
- 修复建议：`runInWorker` 的 resolve 改为 `p.resolve(new Float32Array(m.data))`；
  或 worker 端直接 postMessage 一个 Float32Array（transfer 其 buffer）。

> 结论：推理主链路存在两个独立且都会使功能失效的 bug，tiling 算法本身坐标正确，
> 但这两个 bug 让“正确”的 tiling 从未被真正执行过。

---

## 二、严重问题（功能语义）

### SEV-1 严重：前端整框 mask vs 后端笔画级 mask（任务方怀疑成立）

- 前端：`lama_engine.js:481` `for(...) mask[row+i] = 1;` —— 把**整个用户框**填为 mask。
- 后端：`05_后端引擎/engines/lama_engine.py:124` `mask[(gray > 140) & sub] = 255` + 3×3 膨胀 +
  与 box_union 取交 —— **笔画级 mask**（只标白字笔画）。
- 差异影响：前端整框 mask 会让 LaMa 重建整个矩形框，若框内覆盖了前景（如人物袖子、
  被半透水印压住的衣服纹理），会把前景一并重建掉；后端刻意用笔画级 mask 就是为了
  “只回写 mask 内像素、框外与袖子逐字节不变”（`lama_engine.py:11,14`）。
- 判定：**任务方判断成立**。这是前后端行为不一致的真实缺陷，直接影响“保留袖子”这类
  目标。
- 修复建议：`_doInpaint` 里改为笔画级 mask——对每个 rect 内部先转灰度，取
  `gray > 阈值(如 140)` 的像素为 1，再做 3×3 膨胀并限制在 rect 内；同时把
  `buildTileInput` 的“mask 像素 RGB 清零”保持为只清笔画像素。注意前端还需要保留一个
  阈值常量，与后端 `STROKE_THRESH=140` 对齐（或做参数化）。

### SEV-2 严重：`available()` 门槛把 WASM 路径几乎堵死，且与 worker 代码自相矛盾

- 位置：`lama_engine.js:394-401`（`available()`）、`:398`
  `else if (!(navigator && navigator.gpu) && !window.crossOriginIsolated) reason='无可用加速后端'`。
- 现象：本工具是 file:// 双击即用，`window.crossOriginIsolated` 恒为 false。于是
  available() 只有在 `navigator.gpu` 存在（Chrome/Edge ≥113 且有 WebGPU）时才为 true。
  Firefox（稳定版长期无 WebGPU）、Chrome<113、以及任何无 WebGPU 的环境一律被判“不可用”，
  即便 WASM 单线程能跑。
- 矛盾点：worker 源码里明确写了 `if(!self.crossOriginIsolated){ort.env.wasm.numThreads=1;}`（`:201`），
  即代码**本来就支持无跨源隔离的单线程 WASM**，但 `available()` 又在更上层把它拦掉，
  使该分支成为死代码，也让 `int8/wasm` 变体（`engine.model.url` 默认值 `VARIANTS.int8.url`）
  几乎永远不可达。
- 判定：功能可达性缺陷（多数桌面浏览器点开“AI 修复”只会看到“无可用加速后端”）。
  若意图是“只允许 WebGPU / 多线程 WASM”，则应删掉 `numThreads=1` 分支并改文案；
  否则应放宽门槛为 `typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined'`
  （让 `load()` 的 webgpu→wasm 回退真正生效，并评估 60s 超时对单线程大模型是否够）。

---

## 三、建议（不影响正确性，但值得改进）

### SUG-1：桌面 QQ 浏览器 / 微信 Windows 客户端可能被误判为移动端
- 位置：`lama_engine.js:55` `/MicroMessenger|MQQBrowser|QQBrowser| qq\//i`。
- 桌面 QQ 浏览器 UA 含 `QQBrowser`，会被 `isMobileWebView()` 判真 → AI 修复入口被隐藏、
  `available()` 恒 false。属“误伤桌面”真实案例。建议只对移动平台前缀（Android/iOS）
  或同时要求移动 UA 特征才判移动。

### SUG-2：`sha256` 全为 null，Integrity 校验实际未生效
- 位置：`lama_engine.js:30-31`（`sha256: null`）、`:145-150`（`finalizeModel` 计算了 sha 但从不比对）。
- 模型走 HTTPS 固定 URL，风险低；但注释写“Integrity 校验”有误导。建议填入真实 sha256
  并在 `finalizeModel` 比对，或去掉相关注释/字段。

### SUG-3：模型 input/output 名依赖 `inputNames[0]` / `outputNames[0]`
- 位置：`lama_engine.js:205-206`。
- g-ronimo/lama 文档标注单输入 `[1,4,512,512]`、单输出 `[1,3,512,512]`，动态取名对
  单输入/单输出模型是安全的（本次无法联网复核具体字符串，但取名方式已规避）。
  建议在 worker 加 shape 断言（`inputNames.length===1` 且 `dims[1]===4`）防止未来误接多输入模型。

### SUG-4：批量路径无 `confirmSize` 确认
- 位置：`batch_module.js:291-306`（repairPageCanvas 直接 `hq.load()`），对比单图
  `lama_engine.js:545-554` 有 62/107MB 下载确认。
- 用户在单图下拉选了 lama 后切到批量，会静默下载大模型而无提示。建议复用确认。

### SUG-5：`isImageData` 的 `o.width === o.width` 写法
- 位置：`lama_engine.js:60`。它是笨拙但有效的 NaN 排除（`NaN===NaN` 为 false），无害；
  建议改写为 `Number.isFinite(o.width)` 提升可读性。

### SUG-6：webgpu→wasm 回退会二次下载另一变体模型
- 位置：`lama_engine.js:446-457`。webgpu(fp16,107MB) 初始化失败后 `_ensureSession('wasm')`
  会再下 int8(62MB)。功能正确，但属资源浪费；可考虑失败时直接复用已缓存或提示。

---

## 四、逐项结论（对应任务审查清单）

| 审查项 | 结论 |
|---|---|
| 1. tiling 索引/坐标 | **坐标数学正确**（步长 480、overlap 32、feather 线性互补、无越界/无漏写/无重复累计，accW≤1）。但被 BUG-1/BUG-2 挡住从未真正生效；修复后经独立单测 21 项全绿。 |
| 2. mask 语义 | **成立**：前端整框 mask ≠ 后端笔画级 mask，会误重建框内前景。应改笔画级（SEV-1）。 |
| 3. worker 张量 | 动态 `inputNames[0]/outputNames[0]` 安全；**但结果类型是 ArrayBuffer 未还原为 Float32Array（BUG-2）**。 |
| 4. 外部依赖变量 | 全部真实存在且语义正确：`baseImage`(Image)、`showResult(dataUrl)`、`setFlow(n)`、`lineState`、`S.{mode,scale,rects}`、`toast`、`CONFIG.modeDesc` 均核实。 |
| 5. available() | `navigator.gpu`+`crossOriginIsolated` 门槛导致 WASM 基本不可达（SEV-2）；QQ 桌面 UA 误伤（SUG-1）；`confirm` 在无头环境返回 false，不崩、不下载，可接受。 |
| 6. 构建装配 | 正确：lama 引擎注入在批量模块之前（libs→worker→lama→module→gate），`window.__JX_HQ__` 有校验；`patch_lama` 两处 `replace_once` 锚点唯一、构建成功。 |
| 7. 降级 | 单图/批量两条路径在推理失败时都会回退 smart 并复位 `S.mode`，无半成品残留（但前提是 BUG-1/BUG-2 修好后才有意义）。 |

---

## 五、修复优先级

1. **立即修**：BUG-1（`blendTile` 缺 `rx1/ry1`）、BUG-2（ArrayBuffer→Float32Array）。
2. **上线前修**：SEV-1（笔画级 mask）、SEV-2（available 门槛与 worker 逻辑对齐）。
3. **择机改**：SUG-1 ~ SUG-6。
