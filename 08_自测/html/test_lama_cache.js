/* LaMa 模型缓存校验测试（R1/R2/R3 修复验证）
   验证：截断/损坏缓存被拦截、合法缓存放行、手动清除入口存在。
   运行：node 08_自测/html/test_lama_cache.js */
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
  await page.waitForFunction('window.__JX_HQ__ && window.__JX_HQ__._testCacheValid', { timeout: 30000 });

  const r = await page.evaluate(async () => {
    const E = window.__JX_HQ__;
    const v = E._testVariants.int8;
    const expect = v.sizeBytes;
    const mkBuf = (len) => new Uint8Array(len);
    const fakeSha = 'abc123';
    const out = {};
    // 1) 截断缓存（远小于预期）→ 应判无效
    out.truncated = await E._testCacheValid({ bytes: mkBuf(2 * 1024 * 1024), sha256: fakeSha }, v);
    // 2) 大小合格但无 sha 的旧缓存 → 放行（兼容）
    out.noSha = await E._testCacheValid({ bytes: mkBuf(expect), sha256: '' }, v);
    // 3) 大小合格但 sha 不符 → 判无效（损坏缓存）
    out.badSha = await E._testCacheValid({ bytes: mkBuf(expect), sha256: 'deadbeef' }, v);
    // 4) 空记录 → 无效
    out.nullRec = await E._testCacheValid(null, v);
    return out;
  });

  ok('截断缓存被拦截', r.truncated === false, String(r.truncated));
  ok('旧缓存无sha但大小合格→放行', r.noSha === true, String(r.noSha));
  ok('sha不符的损坏缓存被拦截', r.badSha === false, String(r.badSha));
  ok('空缓存记录判无效', r.nullRec === false, String(r.nullRec));

  const hasClear = await page.evaluate(() => typeof window.__JX_HQ__.clearModelCache === 'function');
  ok('手动清缓存入口存在', hasClear, String(hasClear));
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
