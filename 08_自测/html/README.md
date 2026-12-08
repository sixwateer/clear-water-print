# HTML 普通版 · 自测套件

对 `02_HTML版/净像去水印_普通版_双击即用.html` 的**可复跑**自测，属于
"自我测试 → 提问 → 修复 → 验证"闭环的执行部分。问题清单见 `ISSUES.md`。

## 运行

```bash
cd 08_自测/html
python prepare.py     # 把真实测试图转成 _tmp/wood.bin（8.3MB，临时文件）
node run.js           # 18 项断言（6 场景 × 3 模式），有失败时退出码为 1
python compare.py     # 生成 对比图.png（前 3 个场景，上原图下修复后）
python make_e2e.py    # 生成浏览器端到端测试页 _tmp/e2e.html
node test_backend_page.js   # 后端对接版：框架/提示词/多框/线条去除 18 项
node test_backend_align.js  # 后端版 vs 11:06 定稿：lineRemove/repair/交互逐字节一致 14 项
node test_normal_page.js    # 普通版：优化前后行为等价 + 结构回归 22 项

# —— PDF / 多页批量（真实 Chrome 端到端，31 项）——
python ../fixtures/make_test_pdf.py   # 生成 10 页测试 PDF（纯标准库）
node test_batch_e2e.js                # 拆页→同步框选→跳过→修复→ZIP/PDF 全流程
node batch_visual.js                  # 生成界面截图与前后对比图（人工复核用）

# —— 交付流程闸门（预览确认后才可下载，24 项）——
node test_flow_gate.js                # 状态提示/确认前禁用/无自动下载/图标替换
node real_pdf_demo.js                 # 真实 PDF 实测：去角标、加图标、生成脱敏素材
```

批量模式依赖 `08_自测/_tools/node_modules/puppeteer-core`（只装客户端，不下载浏览器，
复用本机 Chrome/Edge）。首次运行：

```bash
cd 08_自测/_tools && npm install puppeteer-core@23 --no-audit --no-fund
```

`test_batch_e2e.js` 覆盖：库内联可用、单图模式回归、拆页页数与尺寸、缩略图条、
候选框命中、跨页等比同步、跳过页在 ZIP 中等于原图（逐字节）、
**批量结果与单图 `repair()` 逐像素一致**、水印区亮像素下降、ZIP 条目数、
PDF 页数与 DPI 换算、多图输入、模板存取、模式来回切换、无 JS 报错、无外部网络请求。

`test_normal_page.js` 测的是当前交付文件
`02_HTML版/净像去水印_普通版_双击即用.html`：它把优化前备份
`_tmp/normal_before_optimize.html` 与新版本同时载入沙箱，对三模式共 72 组
随机输入逐字节比对 `lineRemove` 输出，并断言 11 个矩形/共用算法函数逐字未变、
`S`/`CONFIG` 字段未变、`FILL` 常量数值与矩形路径一致、贴边/退化多边形边界安全。
备份缺失时等价性部分自动跳过，结构回归仍会执行。

浏览器端到端（验证真实页面逻辑：识别/框选/三模式/三档/整图框）：

```bash
"/c/Program Files/Google/Chrome/Application/chrome.exe" --headless=new \
  --disable-gpu --virtual-time-budget=40000 \
  --dump-dom "file:///D:/去水印/08_自测/html/_tmp/e2e.html" | grep -o "<title>[^<]*</title>"
```

注意必须用 `file:///` 绝对路径：新版 Chrome 把相对路径当网址解析，会报
`ERR_NAME_NOT_RESOLVED` 且不输出任何内容。

`node run.js` 是 HTML 普通版的**算法**断言（6 场景 × 3 模式 = 18 项）；
`make_e2e.py` 生成的浏览器端到端页现在覆盖 15 项：贴边识别、自动框、方向键微调、
**最多三框、删当前框、三框修复、闭合轮廓去除还原**、整图框、三模式、三档力度、关闭锐化。

结果在 `<title>` 里：`E2E|OK 贴边识别(...)|OK 自动框(...)|...|DONE`。

依赖：Node ≥ 16；Python 3 + Pillow + NumPy（prepare/compare/make_e2e 需要）。

`test_backend_page.js` 测的是**后端对接版**页面：从 HTML 抽取 `<script>` 在 Node 沙箱里
用最小 DOM mock 执行，验证四框架切换与 `S.mode` 同步、示例提示词解析（并与小程序 `utils/prompt.js`
的示例做跨端一致性比对）、换图保留设置、`lineState` 线条入列不污染 `S.rects`、
统一选中态删除、以及 `FormData` 是否带上 `framework/prompt/strict_box` 并正确读取新响应头。

`test_backend_align.js` 把**定稿普通版**与**后端对接版**两份脚本同时载入隔离沙箱，
对同一输入比对：`lineRemove` 三形状 × 三模式逐字节一致、`repair()` 三模式输出一致、
矩形/线条的 8 手柄缩放结果一致。它证明后端版"除界面外"的修复效果与定稿完全等价
（在线走 API 时由后端 `engines/line_inpaint.py` 保证同样等价）。

## 测的是什么

- **测真代码**：`run.js` 用正则从交付的 HTML 里抽取 `fillLaplace` /
  `fillAverage` / `sharpen` / `growRect` / `injectTexture` 等函数源码，
  在 Node 里执行——不是抄一份副本，改了 HTML 断言立即跟着变。
- **测真实图**：`06_素材与示例/测试输入/test_wood_texture_watermark.jpg`
  （木桌 + 手 + 半透明水印，1280×2278）。
- **指标**：
  | 指标 | 含义 | 判定 |
  |------|------|------|
  | 残影率 | 修复区内"高亮 + 低饱和"像素占比（水印特征） | < 修复前的 25%，或 <2% |
  | 边界色差 | 修复区最外沿与框外 2px 的平均色差 | 越小过渡越自然（仅记录） |
  | 平滑度 | 修复区平均梯度（条带/残留笔画会拉高） | 超大框 < 8 |
  | 与原图均色差 | 对照区（无水印）修复前后均色差 | smart < 45 |
- **场景**：正常框 / 贴底边 / 贴右下角 / 贴左上角（对照）/ 超大框 / 极小框。

## 产出

- `report.json`：每项指标的机器可读结果（含时间戳，便于对比不同版本）。
- `_tmp/out_*.ppm`：各场景裁剪图（PPM 无损，方便脚本拼图）。
- `对比图.png`：人工复核用（每次 `compare.py` 覆盖）。
- `浏览器实跑_修复前后.png`：真实浏览器里走完整流程（选图→框选→修复）
  后截的对比图，用于人工确认最终观感。
- `移动端_390px.png`：390×844 手机视口渲染结果（用同源 iframe 定宽模拟，
  媒体查询与 vw 都按 390 生效）。用于确认窄屏下导航不挤压、步骤条 2×2 不竖排、
  无横向溢出。

`_tmp/` 已在 `.gitignore` 中忽略，不进仓库。

## 最近一次结果

```
18 项，PASS 18，FAIL 0
超大框 1582ms → 40ms（多尺度）
贴底边 边差 44.9 → 6.9（镜像采样）
```
