/* 后端版单图效果对比区真实联调（用户截图"对比不见了"）
   上传单图 → 拖框 → 修复 → 断言对比区可见且 before/after 都有图。
   运行：node 08_自测/html/test_backend_compare_e2e.js */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '原始原型_对接后端版.html');
const IMG = path.join(ROOT, '06_素材与示例', '测试输入', '线性代数笔记_13页', 'page01.jpg');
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
  if (!CHROME) { console.log('FAIL  找不到浏览器'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1400 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href + '?t=' + Date.now(), { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction(
    () => document.getElementById('serverStatusText') && /融合就绪/.test(document.getElementById('serverStatusText').textContent),
    { timeout: 15000 });
  await page.evaluate(() => {
    const a = document.getElementById('authCheck'); a.checked = true; a.dispatchEvent(new Event('change'));
  });
  // 上传单图
  const input = await page.$('#fileInput');
  await input.uploadFile(IMG);
  await page.waitForFunction(() => document.getElementById('editor').classList.contains('active'), { timeout: 10000 });
  // 拖框
  await page.$eval('#stage', el => el.scrollIntoView({ block: 'center' }));
  await new Promise(r => setTimeout(r, 200));
  const box = await page.$eval('#stage', el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.mouse.move(box.x + box.w * 0.56, box.y + box.h * 0.88);
  await page.mouse.down();
  await page.mouse.move(box.x + box.w * 0.99, box.y + box.h * 0.99, { steps: 8 });
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 300));
  // 修复
  await page.click('#btnProcess');
  await page.waitForFunction(
    () => document.getElementById('compare').classList.contains('active') &&
          document.getElementById('imgAfter').src.length > 0,
    { timeout: 60000 });
  const st = await page.evaluate(() => ({
    compareActive: document.getElementById('compare').classList.contains('active'),
    boxDisplay: document.getElementById('compareBox').style.display,
    handleDisplay: document.getElementById('handle').style.display,
    afterLen: document.getElementById('imgAfter').src.length,
    beforeLen: document.getElementById('imgBefore').src.length,
    meta: document.getElementById('resultMeta').textContent
  }));
  ok('对比区激活', st.compareActive, String(st.compareActive));
  ok('对比框可见', st.boxDisplay === 'block', String(st.boxDisplay));
  ok('拖动手柄可见', st.handleDisplay === '', String(st.handleDisplay));
  ok('修复后图已载入', st.afterLen > 20, String(st.afterLen));  // blob URL 约 40-60 字符
  ok('修复前图已载入', st.beforeLen > 100, String(st.beforeLen));
  ok('结果元信息展示', st.meta.length > 0, st.meta.slice(0, 80));
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));
  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
