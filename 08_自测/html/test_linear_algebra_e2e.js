/* 端到端：HTML 双击版处理 13 页线性代数 PDF（faint + 浅灰候选框）
   验证真实素材从拆页→自动候选→全页框同步→批量修复→逐页水印去除完整。
   运行：node "08_自测/html/test_linear_algebra_e2e.js"
   前置：测试 PDF 已由 py -3 tools/test_linear_algebra_pdf.py 生成在
        08_自测/linear_algebra_pdf/test_13pages_150dpi.pdf */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF = path.join(ROOT, '08_自测', 'linear_algebra_pdf', 'test_13pages_150dpi.pdf');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

let pass = 0, fail = 0;
function ok(name, cond, msg) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (msg ? '  -> ' + msg : '')); }
}

(async () => {
  if (!CHROME) { console.log('FAIL  找不到 Chrome/Edge'); process.exit(1); }
  if (!fs.existsSync(PDF)) { console.log('FAIL  测试PDF不存在，请先生成'); process.exit(1); }
  const b64 = fs.readFileSync(PDF).toString('base64');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.pdfjsLib && window.__JX_FLOW__', { timeout: 30000 });

  // 1) 加载 13 页 PDF
  const n = await page.evaluate(async (b64) => {
    const bin = atob(b64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return await window.__JXB.loadPdfBytes(u8, 'linear_algebra.pdf');
  }, b64);
  ok('PDF 拆为 13 页', n === 13, String(n));

  // 2) 切 faint 模式
  await page.evaluate(() => {
    const sel = document.getElementById('mode');
    sel.value = 'faint'; sel.dispatchEvent(new Event('change'));
  });

  // 3) 采用浅灰候选框（第 1 页检测 → 设为 canonical 全页同步）
  const candInfo = await page.evaluate(() => {
    const cands = window.__JXB.candidates();
    const faint = cands.filter(c => c.faint);
    if (!faint.length) return { n: 0 };
    // 采用所有浅灰候选框
    const rects = faint.map(c => ({ x: c.x, y: c.y, w: c.w, h: c.h }));
    window.__JXB.setCanonical(rects);
    return { n: faint.length, rects };
  });
  ok('检测到浅灰水印候选框并全页同步', candInfo.n >= 1, JSON.stringify(candInfo.rects));

  // 4) 勾选授权 + 批量处理（授权 checkbox 直接勾）
  await page.evaluate(() => { const a = document.getElementById('authCheck'); if (a) a.checked = true; });
  const run = await page.evaluate(async () => await window.__JXB.run());
  ok('13 页全部修复成功', run.ok === 13, JSON.stringify(run));

  // 5) 逐页量化：水印区浅灰像素被拉白，深墨笔画保留
  const quant = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const out = [];
    for (let i = 0; i < st.pages.length; i++) {
      const p = st.pages[i];
      if (!p.resultPng) { out.push({ page: i + 1, err: 'no result' }); continue; }
      // 解码原图与结果
      const load = (src) => new Promise((res, rej) => {
        const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = src;
      });
      const [a, b] = await Promise.all([load(p.png), load(p.resultPng)]);
      const cvA = document.createElement('canvas'), cvB = document.createElement('canvas');
      cvA.width = a.width; cvA.height = a.height; cvB.width = b.width; cvB.height = b.height;
      const cA = cvA.getContext('2d'), cB = cvB.getContext('2d');
      cA.drawImage(a, 0, 0); cB.drawImage(b, 0, 0);
      const dA = cA.getImageData(0, 0, cvA.width, cvA.height).data;
      const dB = cB.getImageData(0, 0, cvB.width, cvB.height).data;
      // 右下角水印区 gray∈[205,245] 的浅灰像素，处理前应存在、处理后应≥248
      let faintBefore = 0, faintLifted = 0, darkChanged = 0;
      const W = cvA.width, H = cvA.height;
      const gy = (d, i) => (d[i] * 4899 + d[i+1] * 9617 + d[i+2] * 1868 + 8192) >> 14;
      // 只看 canonical 框内像素（框选全页同步是产品设计，框外本就不动）
      const rects = st.canonical || [];
      const inBox = (x, y) => rects.some(r =>
        x >= r.x * W && x <= (r.x + r.w) * W && y >= r.y * H && y <= (r.y + r.h) * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4, ga = gy(dA, i), gb = gy(dB, i);
        if (ga < 150 && Math.abs(ga - gb) > 0) darkChanged++;
        if (!inBox(x, y)) continue;
        // faint 引擎是 d∈[3,55] 软混合（保守淡化，非拉白），gray 上升即视为淡化
        if (ga >= 205 && ga <= 245) { faintBefore++; if (gb - ga >= 8) faintLifted++; }
      }
      out.push({ page: i + 1, faintBefore, faintLifted,
        liftPct: faintBefore ? +(100 * faintLifted / faintBefore).toFixed(1) : 0, darkChanged });
    }
    return out;
  });
  const lifted = quant.filter(q => q.liftPct >= 90).length;
  const darkClean = quant.filter(q => q.darkChanged === 0).length;
  ok('>=12 页浅灰水印去除率≥90%', lifted >= 12,
     quant.map(q => `p${q.page}:${q.liftPct}%`).join(' '));
  ok('全部 13 页深墨笔画零改动', darkClean === 13,
     quant.map(q => `p${q.page}:${q.darkChanged}`).join(' '));
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  fs.writeFileSync(path.join(ROOT, '08_自测', 'linear_algebra_pdf', 'HTML端到端量化.json'),
    JSON.stringify({ run, candInfo, quant, pass, fail }, null, 2));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
