# LaMa 纯前端 ONNX 集成方案（调研 + 设计）

> 目标：把深度学习 inpainting 作为「可选 HQ 引擎」接入 `02_HTML版` 单文件 HTML，
> 换掉/增强现有 OpenCV 式算法，且后续能换 MAT / MI-GAN 等模型。
> 本文只做调研与方案设计，不修改任何生产文件。

---

## 0. 结论摘要（TL;DR）

| 项 | 推荐 | 依据 |
|---|---|---|
| 模型 | **`g-ronimo/lama` 的 `lama_512_int8.onnx`（62MB，Apache-2.0）**，桌面可另挂 `lama_512_fp16.onnx`（107MB）作 WebGPU 加速档 | 体积小、质量几乎无损、固定 512×512 便于 tiling；int8 是内存受限/移动端的首选 |
| 运行时 | **onnxruntime-web 稳定版（当前 1.31.x）+ WebGPU 优先、WASM 回退**；必须从 **`onnxruntime-web/webgpu` 子路径导入**规避负步长 Slice 的 off-by-one bug | 见 §2；WebGPU 提速 4~5×，但 Safari/Firefox 不支持 WebGPU，必须有 WASM 兜底 |
| 隔离 | **Web Worker 内跑推理**，主线程只做 UI/拼图 | 避免长推理卡死页面；file:// 下无 COOP/COEP，WASM 只能单线程 |
| 模型分发 | **不内联**（62MB 会毁掉 2MB 单文件双击体验）；首次用时从 CDN 下载 → **IndexedDB 缓存**；未下载/下载失败 → 回退现有 OpenCV 算法 | 现有约束「双击 file:// 离线可用」只能被 LaMa 作为"联网可选增强"打破 |
| tiling | 512 固定输入 + **overlap（约 32~64px）+ feather blend（线性羽化）+ mask 优先写回** | LaMa 固定输入决定必须切块；§4 |
| 换模型扩展点 | 前端 **engine registry**（镜像后端 `engine_registry.py` 模式） | §5 |

**最关键的一个取舍（需用户确认）**：LaMa 模型 62MB（或 107MB）首次需联网下载，与产品「双击即用、断网可用」的卖点冲突。建议定位为**默认关闭的 HQ 增强**：普通用户仍走零依赖的 smart/average/texture，点了「AI 修复」才下载模型；下载过一次后本地缓存（在 https 托管页下可靠，file:// 下见风险 §6）。

---

## 1. 模型选型与下载

### 1.1 候选文件（来源：<https://huggingface.co/g-ronimo/lama>）

| 文件 | 体积 | 说明 |
|---|---|---|
| `lama.onnx` | 209 MB | fp32 原始导出 |
| `lama_fp16.onnx` | 110 MB | weight-only fp16（任意 H×W，须为 32 的倍数）|
| `lama_int8.onnx` | 61.5 MB | weight-only int8（任意 H×W，32 的倍数）|
| `lama_512_fp16.onnx` | 107 MB | 全图 fp16 计算 + FFT→matmul + 固定 512×512；WebGPU 下 ~5× 加速（**桌面推荐**）|
| `lama_512_int8.onnx` | 62 MB | weight-only int8 + FFT→matmul + 固定 512×512；CPU/WASM ~1.8× 加速（**移动/内存受限推荐**）|
| `lama_512_native_fp16.bin` | 102 MB | 裸权重，供自写 WebGPU shader（不推荐，需维护 shader）|

### 1.2 输入/输出张量约定（重点，回答"[1,3]+[1,1] 还是 [1,4]"）

`g-ronimo/lama` 全系为**单输入 4 通道**，不是「图像 + mask 两个张量」：

- **输入** `input`: `[1, 4, H, W]`
  - 通道 0–2：被 mask 清零后的 RGB（0~1），即 `masked = img * (1 - mask)`
  - 通道 3：二值 mask（0 或 1）
  - H、W 必须是 **32 的倍数**；`lama_512_*` 变体要求 **H = W = 512 固定**
- **输出** `output`: `[1, 3, H, W]`，RGB 0~1（需 `*255` 截断到 uint8）

> ⚠️ 不要和 clearpix 用的 big-lama 官方导出混淆：那个是**两输入**
> `image[1,3,512,512]` + `mask[1,1,512,512]`（mask=1 表示待修复、输出 0~255 直接 cast uint8）。
> 若后续换模型（§5），每个引擎必须在 registry 里声明自己的 `inputSpec`，不能硬编码。

### 1.3 License

- 模型与 ONNX 导出：**Apache-2.0**（g-ronimo/lama 为 Apache-2.0；LaMa 原论文 Suvorov et al. WACV 2022，Samsung Research，权重 Apache-2.0）。
- 结论：**可商用/可分发**，只需保留版权声明。与项目现有内联库（MIT/Apache-2.0，见 `02_HTML版/batch_build/build_batch.py:34-38` 注释）一致，无 license 冲突。

### 1.4 量化精度损失

- **weight-only int8**（per-channel 非对称 UINT8）：max diff ≈ 48/255，**0 个像素差 >50/255**。对比对称 INT8（max 185、70 个坏像素），非对称方案基本无感。
- **weight-only fp16**：max diff 3~11/255。
- **`lama_512_*`**：与 weight-only 输出一致（README 原话 "zero pixels differing by more than 50/255 from fp32"）。
- 为什么必须 weight-only：LaMa 的 18 个 FFCResnetBlock 累积激活极大，BatchNorm `running_var` 达 ~480000，超过 fp16 上限 65504，全图量化会毁模型。→ **不要自己拿 fp32 转 fp16/int8，直接用 g-ronimo 现成导出。**

### 1.5 推荐结论

- **默认（兼顾移动端 + 体积 + 效果 + 加载）**：`lama_512_int8.onnx`（62MB）。
  - 理由：int8 在 WASM/CPU 上反而比 fp16 快（无 fp16 软件模拟开销）；62MB 对移动网络可接受；质量几乎无损。
- **桌面 WebGPU 档（可选二档）**：`lama_512_fp16.onnx`（107MB）。
  - 理由：全 fp16 计算在 WebGPU 上 ~5× 快（0.43s vs 2.18s / tile，M 系 Mac 实测）；Safari/Firefox 用不上就回退 int8/WASM。
- 固定 512×512 的代价是必须 tiling（§4），但它换来「每个 op 都有 GPU 实现、零 CPU fallback」，对浏览器是净收益。

---

## 2. 运行时选型：onnxruntime-web

### 2.1 版本

- 当前稳定版 **1.31.1**（npm `onnxruntime-web`，2026-12 时点）；WebGPU EP 自 1.19 起可用、1.30+ 明显提速。
- 建议锁 `onnxruntime-web@^1.31`，与模型分开缓存（ORT 的 `ort-wasm*.wasm` ~5MB 走 HTTP cache，不占 IndexedDB）。

### 2.2 WebGPU vs WASM 取舍（含 clearpix 踩坑）

- **兼容性矩阵**（npm 官方）：WebGPU 仅 Chrome/Edge（Windows/Mac/Android）✔；**Safari macOS/iOS ❌、Firefox ❌**。Float16 需 Chrome 121+ / Edge 122+。
- **必须 WASM 回退**：WebGPU 会话创建成功 ≠ run 一定成功；clearpix 生产实践是每次 run 挂 watchdog（LaMa 60s），超时/失败即回退 WASM。
- **关键 bug（必读）**：<https://clearpix.org/blog/lama-webgpu-slice-off-by-one>
  - 默认构建 `ort.bundle.min.js` 的**负步长 Slice 有 off-by-one**（last axis=31 会输出 30），恰好打烂 LaMa 傅里叶分支（下游 Add 63 vs 64），表现为「某些 GPU/驱动下死锁/报错」——这是被误诊了三个星期的环境问题，实为确定性 bug，1.30.0 仍存在。
  - **修复：从 `onnxruntime-web/webgpu` 子路径导入**（`ort.webgpu.min.js`），该构建 Slice 正确。
- **速度对比**（clearpix 实测，LaMa 单 tile 512×512）：WASM ~4.1s；WebGPU fp16 ~0.85s（4.7×）。
- **结论**：WebGPU 优先 + 子路径导入 + watchdog + WASM 兜底；「内存」才是浏览器推理的真正瓶颈（见 §6）。

### 2.3 Web Worker 隔离

- 推理放 **Web Worker**，主线程只负责：下载进度、拼图、写回 canvas。否则 512 tile 几秒的同步推理会冻结 UI。
- file:// 下无 HTTPS → **无法启用 COOP/COEP**，`ort.env.wasm.numThreads` 只能 =1（单线程 WASM）。这是「双击即用」场景不可绕过的性能上限。
- 托管（GitHub Pages，项目已有 `发布到Pages.py` 链路，见 `02_HTML版/batch_build/build_batch.py:188-192`）下可尝试多线程 WASM。

### 2.4 IndexedDB 缓存模型

- ORT 官方明确推荐大模型用 IndexedDB 缓存（<https://onnxruntime.ai/docs/tutorials/web/deploy.html>）。
- 实现要点：`fetch(url)` 拿 `ArrayBuffer` → 算 **SHA-256** → 存 `{key: sha256, bytes}` → 下次直接 `InferenceSession.create(bytes)`；带进度回调 + 断点校验（hash 不符则重下），缓存按 origin 隔离。
- **file:// 风险**：file:// 下 IndexedDB 在不同浏览器/版本行为不一（Chrome 新版可用、老版及部分环境抛 SecurityError）。→ 缓存逻辑必须 try/catch，失败则退化为「每次重下」或「内存缓存本会话」。

---

## 3. 与现有架构的集成点（读码结论）

### 3.1 现有算法在哪里

单图算法全在权威基准 HTML 里（`00_使用指南/版本库/v1.0_基准_20261208/净像去水印_普通版_双击即用.html`）：

- 状态与参数：`CONFIG`（`:316`，`autoIterations` 在 `:318`，`modeDesc` 在 `:321`）、`S`（`:349`，`mode:'smart'` 在 `:351`）。
- **修复入口 `repair()`**（`:739-774`）：`S.rects.forEach` 里按 `S.mode` 分发到 `fillAverage`（`:757`）/ `fillTexture`（`:757`）/ `smartFill`（`:758`），`smartFill` 内部再调 `fillLaplace`。
- 算法实现：`fillAverage` `:777`、`smartFill` `:880`、`fillLaplace` `:1072`、`fillTexture` `:1111`、`sharpen` `:1123`。
- 结果进入预览/下载流：`repair()` 返回 `c.toDataURL('image/png')`（`:773`）→ `showResult(dataUrl)`（`:1156`）写入 `S.resultData`，供对比滑块与 `downloadResult()` 使用。

批量模式在 `02_HTML版/batch_build/batch_module.js`：

- **`repairPageCanvas(canvas, rectsPx)`**（`:290-317`）：复制整页到新 canvas → `getImageData` → 逐框按 `S.mode` 分发（`fillAverage`/`fillTexture`/`smartFill` 在 `:302-304`）→ 可选 `sharpen`（`:306`）→ `putImageData` → 返回 canvas。
- **`runBatch()`**（`:322-373`）：对每页 `decodeToCanvas`（`:342`）→ `repairPageCanvas`（`:343`）→ `out.toDataURL(fmtMime(), 0.92)`（`:344`）存入 `p.resultPng`，预览卡 `renderPreview()`（`:474`）与导出 `exportZip/exportPdf`（`:605/:645`）都读 `p.resultPng`。

构建期装配在 `02_HTML版/batch_build/build_batch.py`：

- 第三方库内联在 `:140-144`（顺序：主脚本之后、batch 模块之前），worker 内联在 `:150-151`，batch 模块注入在 `:154`，流程闸门在 `:158`。
- **校验锚点** `:172`：`'function smartFill' / 'function repair(' / 'function sharpen'` 必须存在——**新增引擎不得破坏这三个函数名**。
- 算法补丁在 `02_HTML版/batch_build/patch_sources.py:167-196`（`patch_algorithm`，只做锚点文本替换）。

### 3.2 LaMa 如何作为「可选 HQ 引擎」接入

设计原则：**单图与批量都复用同一个异步 HQ 入口，不破坏 `repair`/`smartFill`/`sharpen` 锚点。**

1. **新增独立模块 `lama_engine.js`**（新文件，放在 `batch_build/`，构建期注入，参照 batch 模块注入方式 `build_batch.py:154`）。它暴露：
   - `window.__JX_HQ__ = { name:'lama', available(), load(onProgress), inpaint(imageData|canvas, rectsPx) -> Promise<{dataUrl|ImageData, meta}> }`
   - 内部：下载/缓存模型 → Worker 内 `InferenceSession` → 组装 4 通道输入（§1.2）→ tiling 推理（§4）→ 只写回 mask 内像素。
2. **模式入口**：给 `S.mode` 增加一个 `'lama'` 值（在 `CONFIG.modeDesc` 加文案；不删旧三项）。渲染层（`$('mode')` 下拉）需要加一个 `<option>`，由 patch 或新模块注入。
3. **单图接入点**：在 `$('btnProcess').onclick`（基准 HTML `:719-737`）里，当 `S.mode==='lama'` 时改走异步路径（`await __JX_HQ__.inpaint(...)`），否则维持原 `repair()`。注意 `repair()` 是**同步**的（`toDataURL`），LaMa 是异步（下载+推理），所以需在入口处做一次 `if/else` 分支，而不是改 `repair()` 本体（保住 `build_batch.py:172` 锚点）。
4. **批量接入点**：`repairPageCanvas`（`batch_module.js:290`）改为 async（或在 `runBatch` `:343` 前判断 mode），当 `S.mode==='lama'` 时 `await __JX_HQ__.inpaint(cv, rectsForPage(p))` 得到结果 canvas，其余逻辑（`toDataURL` → `p.resultPng` → 预览/导出）完全不变。**批量页多、每页都要跑 LaMa 会非常慢**，需要在 UI 上提示（见 §6 风险）。
5. **回退策略**：`__JX_HQ__.available()` 为 false（模型未缓存且下载失败、或 ORT 初始化失败、或 Worker 不支持）时，`toast` 提示「AI 模型不可用，已用智能修复」，并把 `S.mode` 临时落到 `'smart'` 走原路径——保证用户永远能出结果。
6. **下载 UI**：点「AI 修复」前先弹体积提示（62MB/107MB）与下载进度条；模型**绝不预取**（clearpix 同策略：HQ 是显式 opt-in）。

---

## 4. 分块（tiling）策略

LaMa 固定 512×512，用户图常是 1280×1800 或更大（批量 PDF 拆页最长边可达 2600，见 `batch_module.js:101-106` 的 `MAX_SIDE`）。必须 tiling：

1. **只对水印框邻域做推理，不做全图**（复用后端 `lama_engine.py` 的「分 ROI」思想，`05_后端引擎/engines/lama_engine.py:132-141`）：对每个框取「框 ∪ 上下文边距」（建议 32~64px，后端用 `CONTEXT_PAD=80`）作为 ROI，避免整图 tiling 的算力爆炸。多个框相距近时合并 ROI。
2. **ROI 内 tiling**：ROI 仍可能 >512 → 按 512 网格切块，块间 **overlap**（推荐 32~64px，取 32 的倍数，与模型「H/W 为 32 倍数」约束对齐）。每个 tile 组装 `[1,4,512,512]`：tile 图 resize 到 512（或直接裁 512 输入，避免 resize 质量损失——**优先裁 512 输入**）。
3. **拼接（blend）**：tile 输出按 overlap 区做**线性 feather blend**（权重随到块边距离线性衰减），消除接缝；重叠区多个 tile 取加权平均。
4. **mask 优先写回**：只把**原 mask 内的像素**写回结果（同后端 `lama_engine.py:155-158` 的「仅写回 mask」），tile 边界/非 mask 区逐字节不动——这样即使接缝有瑕疵也不会污染框外内容，且与现有 `sharpen` 的 touched-region 逻辑（`sharpen` 只增强 touched 区域，基准 HTML `:1123`）天然兼容。
5. **上下文填充**：tile 边缘不足 512 时，用镜像/反射填充（clearpix 用 mirror padding），避免黑边干扰 FFC 全局感受野。
6. 每个 tile 在 Worker 内顺序推理（避免同时开多个 session 撑爆内存），主线程只做拼图。

参考：clearpix 的 tiling 与内存实践 <https://clearpix.org/blog/running-lama-realesrgan-in-the-browser>；LaMa 官方 demo 的 mask+图像预处理（mask 通道 concat，§1.2）。

---

## 5. 换模型扩展点：前端 engine registry

镜像后端 `05_后端引擎/engine_registry.py:15-26` + `05_后端引擎/engines/base.py:20-53`（`BaseEngine`：`name/label/requires_model/available/inpaint`）的设计：

```js
// 前端引擎接口（新增 lama_engine.js 内定义，全局唯一）
window.__JX_ENGINES__ = {
  _map: {},
  register(eng) { this._map[eng.name] = eng; },
  get(name) { return this._map[name]; },
  list() { return Object.values(this._map); }
};

// 每个引擎必须声明：
{
  name: 'lama',                    // 唯一 id
  label: 'LaMa AI 智能修复（HQ）',
  requiresModel: true,             // 是否需下载模型
  model: { url, sizeBytes, sha256, cacheKey },   // 分发元数据
  inputSpec: {                      // 换模型的关键：张量约定各异
    kind: '4ch_packed',             // g-ronimo/lama 是单输入 [1,4,H,W]
    size: 512,                      // 固定输入尺寸
    norm: { img: '0-1', mask: '0-1', hole: 'zeroed' }
  },
  outputSpec: { shape: [1,3,512,512], norm: '0-1' },
  available() -> bool,
  load(onProgress) -> Promise,     // 下载+缓存+建 session+启 Worker
  inpaint(imageData, rectsPx) -> Promise<{imageData, meta}>
}
```

换模型 = 新增一个实现 `inputSpec/outputSpec/inpaint` 的对象并 `register`，**主流程（repair 入口分支、repairPageCanvas、预览/导出）零改动**。候选：
- **MI-GAN**（~29.5MB，clearpix 小水印更快更干净，但大空洞重建弱）→ 可作「快速 AI」档；
- **MAT / 其他 ONNX**：只要导出为 ONNX、声明 input/output spec 即可。

`inputSpec.kind` 支持枚举：`'4ch_packed'`（g-ronimo/lama）、`'img_mask_separate'`（clearpix 的 big-lama 官方导出，`image[1,3,512,512]+mask[1,1,512,512]`、mask=1 表待修复、输出 0-255）。

---

## 6. 风险清单

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | **file:// 下 IndexedDB 不可用**（Chrome 老版/部分环境抛 SecurityError） | 模型无法持久缓存，每次重下 62MB | try/catch 降级为「内存缓存本会话」；引导用户用 Pages 托管版（已有发布链路）获得稳定缓存 |
| R2 | **file:// 下 WebGPU 无保障**（secure context 判定、无 COOP/COEP） | WebGPU 不可用 → WASM 单线程，单 tile 4s 级 | 永远 WASM 兜底；在托管页优先 WebGPU |
| R3 | **QQ 浏览器 X5 / 微信内置 WebView 兼容性** | WebGPU 基本无、WASM 老内核性能差、大 ArrayBuffer 分配可能崩溃 | 移动端**默认不启用 LaMa**，`available()` 做 UA/能力探测（`navigator.gpu`、`WebAssembly`、`crossOriginIsolated`），失败即回退 smart |
| R4 | **下载失败/被墙/CDN 不可达** | 模型拿不到 | 双 CDN（jsDelivr + HF/本地镜像）轮询 + hash 校验 + 回退 smart；下载走 `<a download>` 或 fetch 均可 |
| R5 | **内存峰值**：模型权重 + WASM 线性内存 + tile 张量 + 源图 + canvas 全在一个进程，Chrome 可能直接杀 tab | 页面消失无报错 | 单 session 常驻、tile 逐个推理、推理完立即释放 ImageData；限制批量页数×HQ 并发为 1；4K 大图先降采样到 `MAX_SIDE` |
| R6 | **首次加载等待**：62MB 下载 + Worker 启动 + 首 tile 编译 shader | 首用体验差 | 明确进度条 + 「体积提示 + 是否继续」二次确认；模型不预取 |
| R7 | **批量页数多 × LaMa 每页慢** | 20 页 PDF 用 HQ 可能 20×几秒 | UI 明确提示耗时；建议 HQ 只用于单图，批量默认 smart |
| R8 | **破坏构建锚点** | `build_batch.py:172` 校验失败 | 新引擎不重命名 `smartFill/repair/sharpen`；走 patch 注入而非改基准 |

---

## 7. 需要用户确认的取舍

1. **「双击即用、断网可用」要破例吗？** LaMa 必须联网下载 62MB（或 107MB）。建议定位为「默认关闭的可选 AI 增强」，普通功能零依赖不变。→ 请确认接受。
2. **模型档位**：只做 int8（62MB，全平台）还是 int8+fp16 双档（桌面 WebGPU 用 107MB）？建议先只上 int8，双档留到 engine registry 里加。
3. **移动端策略**：QQ/微信内置 WebView 大概率跑不动 LaMa（R3）。建议移动端直接隐藏 HQ 入口，只保留现有算法。→ 请确认。
4. **缓存依赖**：模型持久缓存依赖 IndexedDB，在 file:// 双击下不保证生效；稳定缓存需用 GitHub Pages 托管版。→ 是否接受「AI 修复在托管版体验更完整」？
5. **换模型优先级**：MI-GAN（29.5MB、小水印更快）是否作为第二引擎一并设计进 registry？（本方案已预留接口，实现可后续。）

---

## 附：关键来源

- 模型与张量约定/量化：<https://huggingface.co/g-ronimo/lama>（Apache-2.0）
- WebGPU Slice off-by-one 修复：<https://clearpix.org/blog/lama-webgpu-slice-off-by-one>
- 浏览器 tiling/内存/速度实测：<https://clearpix.org/blog/running-lama-realesrgan-in-the-browser>
- ORT Web 部署与 IndexedDB 缓存官方文档：<https://onnxruntime.ai/docs/tutorials/web/deploy.html>
- ORT Web 兼容矩阵与版本：<https://www.npmjs.com/package/onnxruntime-web>
- 后端 LaMa 引擎（分 ROI/仅写回 mask 参考）：`05_后端引擎/engines/lama_engine.py`
