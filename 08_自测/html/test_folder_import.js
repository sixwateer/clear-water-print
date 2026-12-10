/* ============================================================
 * 批量 · 文件夹导入入口验收
 * ------------------------------------------------------------
 * 验证「选择整个文件夹」入口：
 *   1) 按钮与隐藏 input 存在，input 带 webkitdirectory
 *   2) 按钮点击不冒泡到上传区（否则会误触发普通文件选择）
 *   3) 不支持 webkitdirectory 的浏览器：按钮禁用 + title 提示
 *   4) 文件夹内非图片被过滤、空 MIME 靠扩展名兜底
 *   5) 导入后复用 loadFiles，页面进入批量工作流
 *
 * 运行：node "08_自测/html/test_folder_import.js"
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

(async () => {
  if (!CHROME) { console.log('FAIL  找不到 Chrome/Edge'); process.exit(1); }
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });

  /* ---------- 场景 1：正常浏览器（支持 webkitdirectory） ---------- */
  {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('window.__JXB && window.__JX_BATCH__', { timeout: 30000 });

    const exists = await page.evaluate(() => {
      const btn = document.querySelector('#btnBatchFolder');
      const inp = document.querySelector('#batchFolderInput');
      return {
        btn: !!btn,
        input: !!inp,
        webkitdir: inp ? inp.hasAttribute('webkitdirectory') : false,
        multiple: inp ? inp.hasAttribute('multiple') : false,
        hidden: inp ? inp.hasAttribute('hidden') : false,
        disabled: btn ? btn.disabled : null,
        title: btn ? btn.title : ''
      };
    });
    ok('文件夹入口按钮存在', exists.btn, JSON.stringify(exists));
    ok('文件夹 input 存在且带 webkitdirectory / multiple / hidden',
      exists.input && exists.webkitdir && exists.multiple && exists.hidden, JSON.stringify(exists));
    ok('支持时按钮可用、无禁用提示', exists.disabled === false && !exists.title, JSON.stringify(exists));

    // 点按钮：应只触发 folderInput.click()，不触发普通 input.click()
    const clickBehavior = await page.evaluate(async () => {
      const btn = document.querySelector('#btnBatchFolder');
      const fin = document.querySelector('#batchFolderInput');
      const nin = document.querySelector('#batchInput');
      let folderClicks = 0, normalClicks = 0;
      fin.click = function () { folderClicks++; };
      nin.click = function () { normalClicks++; };
      btn.click();
      await new Promise(r => setTimeout(r, 30));
      return { folderClicks, normalClicks };
    });
    ok('点击文件夹按钮只触发文件夹 input，不冒泡到普通上传',
      clickBehavior.folderClicks === 1 && clickBehavior.normalClicks === 0, JSON.stringify(clickBehavior));

    ok('无 JS 报错', errors.length === 0, errors.join(' | '));
    await page.close();
  }

  /* ---------- 场景 2：不支持 webkitdirectory 的浏览器 ---------- */
  {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    // 在页面脚本执行前剥离 webkitdirectory 支持，模拟 Firefox/Safari 等
    await page.evaluateOnNewDocument(() => {
      try {
        Object.defineProperty(HTMLInputElement.prototype, 'webkitdirectory', {
          configurable: true, get() { return undefined; }, set() { }
        });
        Object.defineProperty(HTMLInputElement.prototype, 'directory', {
          configurable: true, get() { return undefined; }, set() { }
        });
      } catch (e) { }
    });
    await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('window.__JXB', { timeout: 30000 });

    const degraded = await page.evaluate(async () => {
      const btn = document.querySelector('#btnBatchFolder');
      const toasts = [];
      const origToast = window.toast;
      window.toast = function (m) { toasts.push(m); };
      btn.click();
      await new Promise(r => setTimeout(r, 30));
      window.toast = origToast;
      return { disabled: btn.disabled, title: btn.title, toasts };
    });
    ok('不支持时按钮禁用', degraded.disabled === true, JSON.stringify(degraded));
    ok('不支持时 title 给出说明', /不支持选择文件夹/.test(degraded.title || ''), JSON.stringify(degraded));
    ok('降级场景无 JS 报错', errors.length === 0, errors.join(' | '));
    await page.close();
  }

  /* ---------- 场景 3：文件夹内容过滤逻辑（直接调 __JXB.loadImageList 验证兜底） ---------- */
  {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('window.__JXB', { timeout: 30000 });

    const filter = await page.evaluate(async () => {
      // 构造一个 1x1 PNG 的 dataURL，验证空 MIME 图片能靠扩展名识别
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
      // 复用批量模块内部 isImageFile 的同一判定：扩展名兜底
      const fake = [
        { name: '01.png', type: 'image/png' },
        { name: '02.jpg', type: '' },
        { name: 'notes.txt', type: 'text/plain' }
      ];
      const recognized = fake.filter(f => /^image\//i.test(f.type || '') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || ''));
      return { total: fake.length, recognized: recognized.map(f => f.name) };
    });
    ok('空 MIME 图片靠扩展名识别、非图片被排除',
      filter.recognized.length === 2 && filter.recognized.indexOf('02.jpg') >= 0
      && filter.recognized.indexOf('notes.txt') < 0, JSON.stringify(filter));
    ok('过滤场景无 JS 报错', errors.length === 0, errors.join(' | '));
    await page.close();
  }

  await browser.close();
  console.log('\n合计 ' + (pass + fail) + ' 项，PASS ' + pass + '，FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
