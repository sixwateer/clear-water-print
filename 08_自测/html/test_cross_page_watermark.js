/* 跨页水印补框验证：验证 rectsForPageAuto 对每页都能补出覆盖本页水印的框。
   专门验证"第一页去掉、后面页还有"的跨页漏检修复。
   运行：node 08_自测/html/test_cross_page_watermark.js */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const LIB = path.join(ROOT, '06_素材与示例', '测试输入', '线性代数笔记_13页');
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
  return (ix * iy) / Math.max(1, Math.min(a.w * a.h, b.w * b.h));
}

(async () => {
  if (!CHROME) { console.log('FAIL  找不到浏览器'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href + '?t=' + Date.now(), { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.__JXB.rectsForPageAuto', { timeout: 30000 });

  // 模拟用户只在第一页框一次：canonical = 第一页的浅灰候选框
  const firstB64 = fs.readFileSync(path.join(LIB, 'page01.jpg')).toString('base64');
  const firstCands = await page.evaluate(async (b64) => {
    const img = new Image(); img.src = 'data:image/jpeg;base64,' + b64; await img.decode();
    const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
    cv.getContext('2d').drawImage(img, 0, 0);
    window.__JXB.setBaseCanvas(cv);
    return window.__JXB.candidates().filter(c => c.faint);
  }, firstB64);
  ok('第一页检测到浅灰水印框', firstCands.length >= 1, JSON.stringify(firstCands));
  await page.evaluate((cands) => {
    window.__JXB.setCanonical(cands.map(c => ({ x: c.x, y: c.y, w: c.w, h: c.h })));
    const sel = document.getElementById('mode');
    if (sel) { sel.value = 'faint'; sel.dispatchEvent(new Event('change')); }
  }, firstCands);

  // 对每页：自动检测该页水印框，验证 rectsForPageAuto 返回的框能覆盖它
  let covered = 0;
  const details = [];
  for (let i = 1; i <= 13; i++) {
    const b64 = fs.readFileSync(path.join(LIB, `page${String(i).padStart(2, '0')}.jpg`)).toString('base64');
    const r = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = 'data:image/jpeg;base64,' + b64; await img.decode();
      const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
      cv.getContext('2d').drawImage(img, 0, 0);
      window.__JXB.setBaseCanvas(cv);
      // candidates() 返回归一化坐标，rectsForPageAuto 返回像素坐标，统一成像素再比
      const own = window.__JXB.candidates().filter(c => c.faint)
        .map(c => ({ x: c.x * img.width, y: c.y * img.height,
                     w: c.w * img.width, h: c.h * img.height }));
      const auto = window.__JXB.rectsForPageAuto(img.width, img.height, cv);
      return { own, auto, size: [img.width, img.height] };
    }, b64);
    // 本页检测到的水印框，应被 auto 框之一覆盖
    const hit = r.own.some(o => r.auto.some(a => overlapRatio(o, a) >= 0.5));
    if (hit) covered++;
    details.push(`p${i}:${hit ? 'ok' : 'MISS'}(auto=${r.auto.length})`);
  }
  ok('每页自动补框覆盖本页水印（≥12/13）', covered >= 12, details.join(' '));
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
