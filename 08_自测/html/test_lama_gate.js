/* ============================================================
 * LaMa AI 修复引擎 · 最小自测（无模型环境）
 * ------------------------------------------------------------
 * 覆盖：
 *   1) window.__JX_HQ__ / window.__JX_ENGINES__ 已注入；
 *   2) available() 不抛异常、返回布尔；在「无可用后端」环境
 *      （无 WebGPU + file:// 无跨源隔离）返回 false 并带 reason；
 *      移动端 UA 下也返回 false 并带 reason；
 *   3) inpaint() 在模型未加载时正确回退（reject，code=NOT_LOADED），不抛同步异常；
 *   4) 「修复方式」下拉已含 lama 选项、CONFIG.modeDesc.lama 文案就位；
 *   5) 页面加载全程无外部网络请求（模型只在用户点 AI 修复时才下载）。
 *
 * 运行：node "08_自测/html/test_lama_gate.js"
 * 前置：python "02_HTML版/batch_build/build_batch.py" --no-publish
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
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox']
  });
  const page = await browser.newPage();
  const errors = [], netReqs = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (!r.url().startsWith('file://') && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) netReqs.push(r.url()); });
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JX_HQ__ && window.__JX_ENGINES__', { timeout: 30000 });

  /* ---------- 1. 引擎与注册表注入 ---------- */
  const inj = await page.evaluate(() => ({
    hq: typeof window.__JX_HQ__,
    reg: typeof window.__JX_ENGINES__,
    get: !!(window.__JX_ENGINES__ && window.__JX_ENGINES__.get && window.__JX_ENGINES__.get('lama')),
    hasOpt: !!document.querySelector('#mode option[value="lama"]'),
    modeDesc: !!(typeof CONFIG !== 'undefined' && CONFIG.modeDesc && CONFIG.modeDesc.lama)
  }));
  ok('__JX_HQ__ 已注入', inj.hq === 'object');
  ok('__JX_ENGINES__ 注册表已注入且可取到 lama', inj.reg === 'object' && inj.get);
  ok('修复方式下拉含 lama 选项', inj.hasOpt);
  ok('CONFIG.modeDesc.lama 文案就位', inj.modeDesc);

  /* ---------- 2. available()：不抛异常，返回布尔 ---------- */
  const baseAvail = await page.evaluate(() => {
    try { const r = window.__JX_HQ__.available(); return { ok: r, isBool: typeof r === 'boolean', reason: window.__JX_HQ__.reason }; }
    catch (e) { return { threw: e.message }; }
  });
  ok('available() 不抛异常且返回布尔', !baseAvail.threw && baseAvail.isBool, JSON.stringify(baseAvail));

  /* ---------- 3. 无 WebGPU 但桌面浏览器（有 Worker/WebAssembly）→ true（走 WASM 回退） ---------- */
  const noBackend = await page.evaluate(() => {
    // 在 navigator 上以自有属性遮蔽 Navigator.prototype.gpu，模拟无 WebGPU 的桌面浏览器
    const hadOwn = Object.prototype.hasOwnProperty.call(navigator, 'gpu');
    let desc = null;
    try { desc = Object.getOwnPropertyDescriptor(navigator, 'gpu'); } catch (e) { }
    Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });
    let out;
    try { const r = window.__JX_HQ__.available(); out = { ok: r, reason: window.__JX_HQ__.reason, hasWorker: typeof Worker !== 'undefined', hasWasm: typeof WebAssembly !== 'undefined' }; }
    catch (e) { out = { threw: e.message }; }
    if (hadOwn && desc) Object.defineProperty(navigator, 'gpu', desc);
    else delete navigator.gpu;
    return out;
  });
  // 无 WebGPU 的桌面浏览器仍应 available（靠 load() 的 webgpu→wasm 回退走 int8 单线程 WASM）
  ok('无 WebGPU 但桌面浏览器 available() === true（WASM 回退可用）', !noBackend.threw && noBackend.ok === true, JSON.stringify(noBackend));

  /* ---------- 4. 移动端 UA → false + reason（移动端隐藏 AI 入口） ---------- */
  const mobile = await page.evaluate(() => {
    const protoDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent');
    Object.defineProperty(Navigator.prototype, 'userAgent', {
      configurable: true,
      get() { return 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile MicroMessenger/8.0.47'; }
    });
    let out;
    try { const r = window.__JX_HQ__.available(); out = { ok: r, reason: window.__JX_HQ__.reason }; }
    catch (e) { out = { threw: e.message }; }
    if (protoDesc) Object.defineProperty(Navigator.prototype, 'userAgent', protoDesc);
    else delete Navigator.prototype.userAgent;
    return out;
  });
  ok('移动端 UA 下 available() === false 且带 reason', !mobile.threw && mobile.ok === false && /移动端/.test(mobile.reason || ''), JSON.stringify(mobile));

  /* ---------- 5. inpaint() 在模型未加载时正确回退（reject NOT_LOADED） ---------- */
  const fallback = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d'); x.fillStyle = '#7EC8E3'; x.fillRect(0, 0, 64, 64);
    try {
      const r = await window.__JX_HQ__.inpaint(c, [{ x: 8, y: 8, w: 16, h: 16 }]);
      return { resolved: true, hasImageData: !!(r && r.imageData) };
    } catch (e) {
      return { resolved: false, code: e && e.code, msg: e && e.message };
    }
  });
  ok('inpaint() 未加载时正确回退（reject NOT_LOADED）', fallback.resolved === false && fallback.code === 'NOT_LOADED', JSON.stringify(fallback));

  /* ---------- 6. 加载期无外部网络请求 ---------- */
  ok('页面加载全程无外部网络请求（模型仅按需下载）', netReqs.length === 0, netReqs.join(','));
  ok('全程无 JS 报错', errors.length === 0, errors.join(' | '));

  await browser.close();
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
