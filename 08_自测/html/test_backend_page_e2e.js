/* 后端版页面真实联调：打开页面 → 勾选授权+verify → 上传真实13页PDF → 确认质量展示
   前置：后端服务已启动（127.0.0.1:8000）
   运行：node 08_自测/html/test_backend_page_e2e.js */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '原始原型_对接后端版.html');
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
  if (!CHROME) { console.log('FAIL  找不到浏览器'); process.exit(1); }
  if (!fs.existsSync(PDF)) { console.log('FAIL  测试PDF不存在'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href + '?t=' + Date.now(), { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB || window.handlePdf', { timeout: 30000 });

  // 确认服务在线、勾选授权与验证
  await page.waitForFunction(
    () => document.getElementById('serverStatusText') &&
          /融合就绪/.test(document.getElementById('serverStatusText').textContent),
    { timeout: 15000 }).catch(() => {});
  const statusText = await page.evaluate(() => document.getElementById('serverStatusText').textContent);
  ok('页面检测到后端在线', /融合就绪/.test(statusText), statusText);
  await page.evaluate(() => {
    document.getElementById('authCheck').checked = true;
    document.getElementById('verifyCheck').checked = true;
    // 这批白纸浅灰素材应走 faint_white（smart 会整框重建伤笔画，验证工具会抓到）
    if (typeof window.setFramework === 'function') window.setFramework('faint_white');
  });

  const fwActive = await page.evaluate(() => {
    const b = document.querySelector('.fw-item.active');
    return b ? b.getAttribute('data-key') : 'none';
  });
  ok('框架已切到 faint_white', fwActive === 'faint_white', fwActive);

  // 页面内 patch fetch，可靠记录 framework 参数
  await page.evaluate(() => {
    window.__sentFw = [];
    const orig = window.fetch;
    window.fetch = function (url, opt) {
      if (/\/api\/v2\/batch\/pdf/.test(String(url)) && opt && opt.body) {
        const m = String(opt.body.get('framework') || '');
        window.__sentFw.push(m);
      }
      return orig.apply(this, arguments);
    };
  });
  const sentFramework = [];

  // 用文件输入走真实路径：loadFile → handlePdf
  const input = await page.$('#fileInput');
  await input.uploadFile(PDF);

  await page.waitForFunction(
    () => document.getElementById('pdfStat') && /共 13 页/.test(document.getElementById('pdfStat').textContent),
    { timeout: 90000 });

  const stat = await page.evaluate(() => document.getElementById('pdfStat').textContent);
  ok('PDF 结果：13 页成功 0 失败', /共 13 页/.test(stat) && /成功 13 页/.test(stat) && /失败 0 页/.test(stat), stat);

  const qbox = await page.evaluate(() => ({
    display: document.getElementById('qualityBox').style.display,
    text: document.getElementById('qualityBox').textContent
  }));
  ok('效果验证区已展示', qbox.display === 'block', qbox.display);
  const realFw = await page.evaluate(() => window.__sentFw || []);
  ok('实际请求 framework=faint_white', realFw.includes('faint_white'), realFw.join(','));
  ok('效果验证：13/13 页通过', /13\/13 页通过/.test(qbox.text), qbox.text.slice(0, 200));
  ok('逐页 verdict 均为 pass', (qbox.text.match(/pass/g) || []).length >= 13,
     `pass 出现 ${(qbox.text.match(/pass/g) || []).length} 次`);
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
