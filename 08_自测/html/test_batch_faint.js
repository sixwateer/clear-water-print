/* ============================================================
 * 批量 faint 回归：浅灰水印去除 + 深色数字逐字节保真 + 跨页同算法
 * ------------------------------------------------------------
 * 运行：node "08_自测/html/test_batch_faint.js"
 * 前置：python "02_HTML版/batch_build/build_batch.py" --no-publish
 *
 * 验收点（硬性）：
 * 1) 构造 ImageData：浅灰带（gray≈225）+ 深色数字（gray≈30）；
 *    faint 后浅灰带被拉回纸面，深色数字逐字节不变，框外逐字节不变。
 * 2) 两张不同尺寸的图片走真实 __JXB.run()，均调用同一 faint 引擎，
 *    不因 LaMa/smart 回退而抹掉数字。
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

let pass = 0, fail = 0;
function ok(name, cond, msg) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (msg ? '  → ' + msg : '')); }
}
function grayOf(r, g, b) { return (r * 4899 + g * 9617 + b * 1868 + 8192) >> 14; }

(async () => {
  if (!CHROME) { console.log('FAIL  找不到 Chrome/Edge'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.__JX_FAINT__ && window.__JX_BATCH_FAINT__', { timeout: 30000 });

  /* ---------- 1. 引擎口径与 UI 入口 ---------- */
  const env = await page.evaluate(() => ({
    cfg: window.__JX_FAINT__.config,
    sameEngine: window.__JX_FAINT__ === window.__JX_BATCH_FAINT__,
    option: !!document.querySelector('#mode option[value="faint"]'),
    hint: !!document.getElementById('faintBatchTip'),
    desc: (typeof CONFIG !== 'undefined' && CONFIG.modeDesc && CONFIG.modeDesc.faint) || ''
  }));
  ok('faint 引擎注入且与后端同口径（21×21 / d∈[3,55] / gray<150 / taper35~55）',
    env.cfg.radius === 10 && env.cfg.dLo === 3 && env.cfg.dHi === 55 &&
    env.cfg.strokeThreshold === 150 && env.cfg.softFrom === 35 &&
    env.cfg.alphaDivisor === 8 && env.sameEngine, JSON.stringify(env.cfg));
  ok('修复方式下拉新增 faint 选项 + 批量场景提示 + 文案',
    env.option && env.hint && /逐像素/.test(env.desc));

  /* ---------- 2. 构造 ImageData：浅灰水印 + 深色数字 ---------- */
  const direct = await page.evaluate(() => {
    const W = 120, H = 80, rect = { x: 20, y: 18, w: 70, h: 36 };
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    const img = x.createImageData(W, H), d = img.data;
    const set = (px, py, v) => {
      const i = (py * W + px) * 4;
      d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
    };
    for (let y = 0; y < H; y++) for (let px = 0; px < W; px++) set(px, y, 250);
    // 浅灰胶囊水印：gray=225 → d≈25
    for (let y = 28; y < 44; y++) for (let px = 26; px < 84; px++) set(px, y, 225);
    // 深色手写数字/下标笔画：gray=30（硬保护）
    for (let y = 24; y < 52; y++) [34, 35, 48, 62].forEach(px => set(px, y, 30));
    for (let px = 34; px < 46; px++) { set(px, 30, 30); set(px, 50, 30); }
    const before = new Uint8ClampedArray(d);
    const info = window.__JX_FAINT__.applyToImageData(img, [rect]);
    const g = (i, arr) => (arr[i] * 4899 + arr[i + 1] * 9617 + arr[i + 2] * 1868 + 8192) >> 14;
    let faintBefore = 0, faintAfter = 0, darkChanged = 0, outsideChanged = 0;
    for (let y = 0; y < H; y++) for (let px = 0; px < W; px++) {
      const i = (y * W + px) * 4;
      const inRect = px >= rect.x && px < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      const gb = g(i, before), ga = g(i, d);
      if (inRect && gb >= 200 && gb <= 240) {
        faintBefore++; if (ga >= 248) faintAfter++;
      }
      if (gb < 150) for (let c = 0; c < 3; c++) if (before[i + c] !== d[i + c]) darkChanged++;
      if (!inRect) for (let c = 0; c < 3; c++) if (before[i + c] !== d[i + c]) outsideChanged++;
    }
    return { info, faintBefore, faintAfter, darkChanged, outsideChanged };
  });
  ok('浅灰水印被去除（浅灰带拉回纸面基线）',
    direct.faintBefore > 500 && direct.faintAfter / direct.faintBefore > 0.95,
    `before=${direct.faintBefore} after=${direct.faintAfter}`);
  ok('深色数字逐字节不变（gray<150 硬保护）', direct.darkChanged === 0, 'changed=' + direct.darkChanged);
  ok('框外逐字节不变', direct.outsideChanged === 0, 'changed=' + direct.outsideChanged);
  ok('引擎统计：掩膜像素 / 笔画像素均有效',
    direct.info.maskedPixels > 0 && direct.info.strokePixels > 0 &&
    direct.info.strokeCorePreserved === true, JSON.stringify(direct.info));

  /* ---------- 3. 只读识别接口 ---------- */
  const det = await page.evaluate(() => {
    const W = 80, H = 60, c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    const img = x.createImageData(W, H), d = img.data;
    for (let i = 0; i < d.length; i += 4) { d[i] = d[i + 1] = d[i + 2] = 250; d[i + 3] = 255; }
    for (let y = 36; y < 52; y++) for (let px = 40; px < 74; px++) {
      const i = (y * W + px) * 4; d[i] = d[i + 1] = d[i + 2] = 225;
    }
    for (let y = 38; y < 50; y++) for (let px = 44; px < 48; px++) {
      const i = (y * W + px) * 4; d[i] = d[i + 1] = d[i + 2] = 30;
    }
    const before = Uint8ClampedArray.from(d);
    const r = window.__JX_FAINT__.detect(img, [{ x: 36, y: 32, w: 42, h: 24 }]);
    return { r, readOnly: d.every((v, i) => v === before[i]) };
  });
  ok('detect() 报告 hasFaint 且不改图像', det.r.hasFaint && det.r.faintRatio > 0.01 && det.readOnly,
    JSON.stringify(det.r));

  /* ---------- 4. 真实批量：两页不同尺寸，同一 faint 引擎 ---------- */
  const batch = await page.evaluate(async () => {
    function mk(W, H) {
      const c = document.createElement('canvas'); c.width = W; c.height = H;
      const x = c.getContext('2d', { willReadFrequently: true });
      const img = x.createImageData(W, H), d = img.data;
      for (let i = 0; i < d.length; i += 4) { d[i] = d[i + 1] = d[i + 2] = 250; d[i + 3] = 255; }
      const x1 = Math.floor(W * 0.5), y1 = Math.floor(H * 0.7);
      // 浅灰胶囊 + 平台小字：细带（<21px），确保 21×21 邻域内一定含纸面基线
      for (let y = y1; y < Math.min(H - 4, y1 + 8); y++)
        for (let px = x1; px < W - 4; px++) {
          const i = (y * W + px) * 4; d[i] = d[i + 1] = d[i + 2] = 228;
        }
      for (let y = y1 + 12; y < Math.min(H - 2, y1 + 15); y++)
        for (let px = x1 + 8; px < W - 12; px++) {
          const i = (y * W + px) * 4; d[i] = d[i + 1] = d[i + 2] = 228;
        }
      // 浅灰带上的深色数字（下标 / 竖笔画）
      for (let y = y1 - 2; y < y1 + 18; y++) [x1 + 6, x1 + 10, x1 + 16].forEach(px => {
        const i = (y * W + px) * 4; d[i] = d[i + 1] = d[i + 2] = 28;
      });
      x.putImageData(img, 0, 0);
      return c;
    }
    const toFile = (c, n) => new Promise(res => c.toBlob(b => res(new File([b], n, { type: 'image/png' })), 'image/png'));
    const n = await window.__JXB.loadImageList([
      await toFile(mk(240, 160), 'faint1.png'),
      await toFile(mk(180, 240), 'faint2.png')
    ]);
    const sel = document.getElementById('mode');
    sel.value = 'faint'; sel.dispatchEvent(new Event('change'));
    window.__JXB.setCanonical([{ x: 0.45, y: 0.65, w: 0.5, h: 0.3 }]);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
    window.__JX_FAINT__.resetStats();
    const run = await window.__JXB.run();
    const stats = window.__JX_FAINT__.stats();
    async function decode(url) {
      const im = new Image();
      await new Promise((res, rej) => { im.onload = res; im.onerror = rej; im.src = url; });
      const c = document.createElement('canvas');
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      c.getContext('2d').drawImage(im, 0, 0);
      return c.getContext('2d').getImageData(0, 0, c.width, c.height);
    }
    const per = [], pages = window.__JXB.state.pages;
    for (let p = 0; p < 2; p++) {
      const before = await decode(pages[p].png), after = await decode(pages[p].resultPng);
      const W = before.width, H = before.height, b = before.data, a = after.data;
      const rc = window.__JXB.state.canonical[0];
      const rx = Math.round(rc.x * W), ry = Math.round(rc.y * H);
      const rw = Math.round(rc.w * W), rh = Math.round(rc.h * H);
      const g = (i, arr) => (arr[i] * 4899 + arr[i + 1] * 9617 + arr[i + 2] * 1868 + 8192) >> 14;
      let faintBefore = 0, faintAfter = 0, darkChanged = 0, outsideChanged = 0;
      for (let y = 0; y < H; y++) for (let px = 0; px < W; px++) {
        const i = (y * W + px) * 4;
        const inRect = px >= rx && px < rx + rw && y >= ry && y < ry + rh;
        const gb = g(i, b), ga = g(i, a);
        if (inRect && gb >= 200 && gb <= 240) { faintBefore++; if (ga >= 248) faintAfter++; }
        if (gb < 150) for (let c = 0; c < 3; c++) if (b[i + c] !== a[i + c]) darkChanged++;
        if (!inRect) for (let c = 0; c < 3; c++) if (b[i + c] !== a[i + c]) outsideChanged++;
      }
      per.push({ size: W + 'x' + H, faintBefore, faintAfter, darkChanged, outsideChanged });
    }
    return { n, run, stats, per, mode: sel.value };
  });
  ok('两张不同尺寸图片均成功修复', batch.n === 2 && batch.run.ok === 2, JSON.stringify(batch.run));
  ok('跨页走同一 faint 算法（每页 1 次调用，参数完全一致，无 smart 回退）',
    batch.stats.calls === 2 && batch.stats.configs.length === 2 &&
    JSON.stringify(batch.stats.configs[0]) === JSON.stringify(batch.stats.configs[1]) &&
    batch.mode === 'faint', JSON.stringify({ calls: batch.stats.calls, mode: batch.mode }));
  batch.per.forEach((p, i) => {
    ok(`第 ${i + 1} 页(${p.size})：浅灰水印去除`,
      p.faintBefore > 200 && p.faintAfter / p.faintBefore > 0.95, JSON.stringify(p));
    ok(`第 ${i + 1} 页(${p.size})：深色数字逐字节不变 + 框外不变`,
      p.darkChanged === 0 && p.outsideChanged === 0, JSON.stringify(p));
  });

  ok('全程无 JS 报错', errors.length === 0, errors.join(' | '));
  console.log(`\n[结果] ${pass} 项通过，${fail} 项失败`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL  测试异常：' + (e && e.stack || e)); process.exit(1); });
