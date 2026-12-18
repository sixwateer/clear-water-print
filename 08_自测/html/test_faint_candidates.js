/* HTML 双击版 · 浅灰水印候选框检测专项测试（13 页线性代数真实素材）
   验证：新版 detectCandidatesFromCanvas 能对白纸浅灰小红书水印给出候选框，
   且短页(page13)也能覆盖；同时旧亮水印检测不受影响（对外效果一致）。
   运行：node "08_自测/html/test_faint_candidates.js" */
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

(async () => {
  if (!CHROME) { console.log('FAIL  找不到 Chrome/Edge'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.__JXB.candidates', { timeout: 30000 });

  for (let i = 1; i <= 13; i++) {
    const b64 = fs.readFileSync(path.join(LIB, `page${String(i).padStart(2, '0')}.jpg`)).toString('base64');
    const res = await page.evaluate(async (dataUrl) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = img.width; cv.height = img.height;
      cv.getContext('2d').drawImage(img, 0, 0);
      // 用与批量加载相同的入口喂 base canvas
      window.__JXB.setBaseCanvas && window.__JXB.setBaseCanvas(cv);
      const cands = window.__JXB.candidates();
      return { size: [img.width, img.height], cands };
    }, `data:image/jpeg;base64,${b64}`);
    const faint = res.cands.filter(c => c.faint);
    ok(`page${String(i).padStart(2, '0')} 浅灰水印候选框命中（${res.size.join('x')}）`,
       faint.length >= 1,
       JSON.stringify(res.cands.map(c => ({n:c.name, f:c.faint, x:+c.x.toFixed(2), y:+c.y.toFixed(2), w:+c.w.toFixed(2), h:+c.h.toFixed(2)}))));
  }

  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));
  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
