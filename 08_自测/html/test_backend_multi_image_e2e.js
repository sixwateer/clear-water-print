/* 后端版页面真实多图批量联调：上传3张真实图 → 画布拖框 → 批量修复 → 质量验证
   前置：后端服务已启动
   运行：node 08_自测/html/test_backend_multi_image_e2e.js */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '原始原型_对接后端版.html');
const LIB = path.join(ROOT, '06_素材与示例', '测试输入', '线性代数笔记_13页');
const IMGS = [path.join(LIB, 'page01.jpg'), path.join(LIB, 'page02.jpg'), path.join(LIB, 'page03.jpg')];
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

  // 勾选授权 + verify，切 faint_white
  await page.evaluate(() => {
    const a = document.getElementById('authCheck');
    a.checked = true; a.dispatchEvent(new Event('change'));
    document.getElementById('batchVerifyCheck').checked = true;
    if (typeof window.setFramework === 'function') window.setFramework('faint_white');
  });

  // 上传 3 张
  const input = await page.$('#fileInput');
  await input.uploadFile(...IMGS);
  await page.waitForFunction(
    () => document.getElementById('fileInfo') && /共 3 张/.test(document.getElementById('fileInfo').textContent),
    { timeout: 15000 });
  ok('多图导入：识别为 3 张', /共 3 张/.test(await page.$eval('#fileInfo', e => e.textContent)));

  // 在画布上拖一个框（右下角水印区）。画布显示尺寸从元素读取。
  await page.$eval('#stage', el => el.scrollIntoView({ block: 'center' }));
  await new Promise(r => setTimeout(r, 200));
  const box = await page.$eval('#stage', el => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  // 框住右下角水印区（page01 水印在 y≈0.92h 附近）
  await page.mouse.move(box.x + box.w * 0.56, box.y + box.h * 0.88);
  await page.mouse.down();
  await page.mouse.move(box.x + box.w * 0.99, box.y + box.h * 0.99, { steps: 8 });
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 300));

  // 点修复
  await page.click('#btnProcess');
  await page.waitForFunction(
    () => document.getElementById('batchImgStat') && /共 3 张/.test(document.getElementById('batchImgStat').textContent),
    { timeout: 90000 });

  const stat = await page.$eval('#batchImgStat', e => e.textContent);
  ok('批量结果：3 张成功 0 失败', /成功 3 张/.test(stat) && /失败 0 张/.test(stat), stat);
  const cmpActive = await page.$eval('#compare', e =>
    e.classList.contains('active') && getComputedStyle(e).display !== 'none');
  ok('批量模式不显示空白对比区', !cmpActive, String(cmpActive));
  const q = await page.$eval('#batchImgQuality', e => ({ display: e.style.display, text: e.textContent }));
  ok('效果验证区展示', q.display === 'block', q.display);
  ok('质量：3/3 通过', /3\/3 张通过/.test(q.text), q.text.slice(0, 160));
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
