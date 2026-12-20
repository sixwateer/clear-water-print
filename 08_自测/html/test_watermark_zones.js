/* 全图分区水印检测验证：合成 左上 / 中上 / 中央 浅灰水印，验证 detectFaintCandidatesFromCanvas
   从"只看右下角"改为全图九宫格后，其它区域的水印也能被 candidates() 命中。
   同时回归：右下角水印仍命中、浅底深字（深色色带上的白字）不被误报。
   运行：node "08_自测/html/test_watermark_zones.js"
   前置：python "02_HTML版/batch_build/build_batch.py" --no-publish */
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
  else { fail++; console.log('FAIL  ' + name + (msg ? '  -> ' + msg : '')); }
}
function overlapRatio(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / Math.max(1e-9, Math.min(a.w * a.h, b.w * b.h));
}

(async () => {
  if (!CHROME) { console.log('FAIL  找不到 Chrome/Edge'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href + '?t=' + Date.now(), { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.__JXB.setBaseCanvas && window.__JXB.candidates', { timeout: 30000 });

  // 在浏览器里合成一张"白纸 + 指定位置浅灰水印"的画布，喂给候选检测。
  // 水印口径：gray=228（bg≈250 → d≈22，落 d∈[3,55] 且 gray>=210）。
  async function detectAt(nx, ny, nw, nh, extra) {
    return await page.evaluate(({ nx, ny, nw, nh, extra }) => {
      const W = 600, H = 800;
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.fillStyle = '#fafafa'; cx.fillRect(0, 0, W, H);                 // 近白纸面
      if (extra === 'darkband') {
        // 深色色带上的白字：模拟 PDF 页脚，验证不被新增区误报
        cx.fillStyle = '#292f56'; cx.fillRect(0, Math.round(H * 0.90), W, Math.round(H * 0.10));
        cx.fillStyle = '#ffffff';
        cx.fillRect(Math.round(W * 0.05), Math.round(H * 0.93), Math.round(W * 0.30), 10);
      } else {
        cx.fillStyle = '#e4e4e4';                                        // 浅灰水印 gray=228
        cx.fillRect(Math.round(nx * W), Math.round(ny * H), Math.max(14, Math.round(nw * W)), Math.max(10, Math.round(nh * H)));
      }
      window.__JXB.setBaseCanvas(cv);
      return window.__JXB.candidates().map(c => ({
        name: c.name, faint: !!c.faint, x: c.x, y: c.y, w: c.w, h: c.h
      }));
    }, { nx, ny, nw, nh, extra });
  }

  // 各分区水印：期望位置（归一化）
  const cases = [
    { name: '左上水印', box: { x: 0.08, y: 0.08, w: 0.20, h: 0.02 } },
    { name: '中上水印', box: { x: 0.42, y: 0.08, w: 0.20, h: 0.02 } },
    { name: '中央水印', box: { x: 0.42, y: 0.46, w: 0.20, h: 0.02 } },
    { name: '右下水印', box: { x: 0.62, y: 0.82, w: 0.24, h: 0.02 } }
  ];
  for (const c of cases) {
    const b = c.box;
    const cands = await detectAt(b.x, b.y, b.w, b.h, null);
    const faint = cands.filter(x => x.faint);
    const hit = faint.some(f => overlapRatio(f, b) >= 0.5);
    ok(`${c.name}：全图分区检测命中`, hit,
       JSON.stringify(faint.map(f => ({ n: f.name, x: +f.x.toFixed(2), y: +f.y.toFixed(2) }))));
  }

  // 回归：深色色带上的白字不应被新增分区误判为浅灰水印（右下区旧口径可能命中，忽略右下区）
  const bandCands = await detectAt(0, 0, 0, 0, 'darkband');
  const nonBRFalse = bandCands.filter(x => x.faint && !(x.y > 0.70 && x.x > 0.55));
  ok('深色色带上白字不被新增分区误报', nonBRFalse.length === 0,
     JSON.stringify(nonBRFalse.map(f => ({ n: f.name, x: +f.x.toFixed(2), y: +f.y.toFixed(2) }))));

  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));
  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
