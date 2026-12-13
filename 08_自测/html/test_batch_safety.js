/* ============================================================
 * 批量安全闸门回归：M1 / M2 / M3 / M4
 * ------------------------------------------------------------
 * M1 改框/套模板后必须作废旧结果并关闭导出闸门
 * M2 任一非跳过页无结果时，不得确认/导出，也不得把原图静默混入
 * M3 LaMa 空 mask（深色水印）必须 reject NO_STROKES（无需真实模型）
 * M4 导出扩展名按生成时锁定的 resultMime，不随导出前 fmtSel 改变
 *
 * 运行：node "08_自测/html/test_batch_safety.js"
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

// 在页面内生成两张带亮色水印的图片并进入批量模式
async function setupBatch(page) {
  return await page.evaluate(async () => {
    function mk(color) {
      const c = document.createElement('canvas'); c.width = 600; c.height = 400;
      const x = c.getContext('2d');
      x.fillStyle = color; x.fillRect(0, 0, 600, 400);
      x.fillStyle = '#fff'; x.font = 'bold 30px sans-serif'; x.fillText('MARK', 330, 350);
      return c;
    }
    const toFile = (c, name) => new Promise(res => c.toBlob(b => res(new File([b], name, { type: 'image/png' })), 'image/png'));
    const n = await window.__JXB.loadImageList([
      await toFile(mk('#2b4a7a'), 'm1.png'),
      await toFile(mk('#5a3a6e'), 'm2.png')
    ]);
    window.__JXB.setCanonical([{ x: 0.5, y: 0.78, w: 0.48, h: 0.2 }]);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
    await window.__JXB.run();
    return { pages: n, ok: window.__JX_BATCH__.pages.filter(p => !!p.resultPng).length };
  });
}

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
  await page.waitForFunction('window.__JXB && window.__JX_HQ__ && window.JSZip', { timeout: 30000 });

  /* ---------- M3：LaMa 空 mask（无模型依赖） ---------- */
  const m3 = await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = c.height = 64;
    const x = c.getContext('2d');
    x.fillStyle = '#202020'; x.fillRect(0, 0, 64, 64);
    x.fillStyle = '#101010'; x.fillRect(8, 8, 20, 20);   // 深色笔画：灰度全 <= 140
    let dark;
    try { await window.__JX_HQ__.inpaint(c, [{ x: 8, y: 8, w: 20, h: 20 }]); dark = { rejected: false }; }
    catch (e) { dark = { rejected: true, code: e && e.code, msg: e && e.message }; }
    // 对照：亮笔画应越过 mask 检查，落到 NOT_LOADED（未加载模型）
    const c2 = document.createElement('canvas'); c2.width = c2.height = 64;
    const x2 = c2.getContext('2d');
    x2.fillStyle = '#101010'; x2.fillRect(0, 0, 64, 64);
    x2.fillStyle = '#ffffff'; x2.fillRect(8, 8, 20, 20);
    let light;
    try { await window.__JX_HQ__.inpaint(c2, [{ x: 8, y: 8, w: 20, h: 20 }]); light = { rejected: false }; }
    catch (e) { light = { rejected: true, code: e && e.code }; }
    return { dark, light };
  });
  ok('M3 深色水印空 mask → reject NO_STROKES',
    m3.dark.rejected && m3.dark.code === 'NO_STROKES', JSON.stringify(m3.dark));
  ok('M3 亮色笔画仍越过 mask 检查（NO_STROKES 未误伤）',
    m3.light.rejected && m3.light.code === 'NOT_LOADED', JSON.stringify(m3.light));

  /* ---------- 准备批量结果（供 M1 / M2 / M4） ---------- */
  const setup = await setupBatch(page);
  ok('前置：2 页批量修复全部成功', setup.pages === 2 && setup.ok === 2, JSON.stringify(setup));

  /* ---------- M1：确认后改框，必须失效结果并关闭闸门 ---------- */
  const m1 = await page.evaluate(async () => {
    document.getElementById('btnBatchConfirm').click();
    const before = window.__JXB.gateInfo();
    const zipBefore = document.getElementById('btnZip').disabled;
    // 通过测试入口改框（与 applyCand/applyTpl 共用 invalidateResults）
    window.__JXB.setCanonical([{ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }]);
    const after = window.__JXB.gateInfo();
    const zipAfter = document.getElementById('btnZip').disabled;
    const results = window.__JX_BATCH__.pages.map(p => !!p.resultPng);
    const flow = window.__JX_FLOW__.state;
    return { before, after, zipBefore, zipAfter, results, flow };
  });
  ok('M1 确认后闸门打开、ZIP 按钮启用',
    m1.before.confirmed === true && m1.before.hasResult === true && m1.zipBefore === false, JSON.stringify(m1.before));
  ok('M1 改框后 B.confirmed=false 且导出按钮禁用',
    m1.after.confirmed === false && m1.zipAfter === true, JSON.stringify({ after: m1.after, zipAfter: m1.zipAfter }));
  ok('M1 改框后全部 resultPng 已清空', m1.results.every(v => !v), JSON.stringify(m1.results));
  ok('M1 改框后流程状态退回 preview', m1.flow === 'preview', m1.flow);

  /* ---------- M1b：套用模板也必须失效（走 applyTpl 本体） ---------- */
  const m1b = await page.evaluate(async () => {
    window.prompt = () => '安全测试模板';
    document.getElementById('btnTplSave').click();
    await window.__JXB.run();
    document.getElementById('btnBatchConfirm').click();
    const before = window.__JXB.gateInfo();
    const sel = document.getElementById('tplSel');
    sel.value = String(sel.options.length - 1);
    document.getElementById('btnTplApply').click();
    return { before, after: window.__JXB.gateInfo(), zipDisabled: document.getElementById('btnZip').disabled };
  });
  ok('M1b 套模板同样失效结果并锁导出',
    m1b.before.confirmed === true && m1b.after.confirmed === false && m1b.zipDisabled === true,
    JSON.stringify(m1b));

  /* ---------- M2：失败页不得确认/导出 ---------- */
  const m2 = await page.evaluate(async () => {
    await window.__JXB.run();
    window.__JXB.failPage(1);
    const gated = window.__JXB.gateInfo();
    const guardMsg = await window.__JXB.tryExportZip();
    let silentThrew = false, silentMsg = '';
    try { await window.__JXB.zipBase64(); } catch (e) { silentThrew = true; silentMsg = e && e.message; }
    document.getElementById('btnBatchConfirm').click();
    const confirmBlocked = window.__JXB.gateInfo().confirmed === false;
    window.__JXB.setSkip(1, true);
    const afterSkip = window.__JXB.gateInfo();
    return { gated, guardMsg, silentThrew, silentMsg, confirmBlocked, afterSkip };
  });
  ok('M2 一页失败 → 闸门 hasResult=false、pending=1',
    m2.gated.hasResult === false && m2.gated.pending === 1, JSON.stringify(m2.gated));
  ok('M2 非静默导出被拒绝（确认闸门先拦截）',
    /请先预览|未成功修复/.test(m2.guardMsg || ''), String(m2.guardMsg));
  ok('M2 silent 导出同样被拒绝且错误含「未成功修复」',
    m2.silentThrew === true && /未成功修复/.test(m2.silentMsg || ''), String(m2.silentMsg));
  ok('M2 失败页未确认时点确认不放行', m2.confirmBlocked === true, String(m2.confirmBlocked));
  ok('M2 标记跳过后闸门恢复可确认', m2.afterSkip.hasResult === true && m2.afterSkip.pending === 0,
    JSON.stringify(m2.afterSkip));

  /* ---------- M4：修复时 PNG → 导出前切 JPG，条目仍为 .png ---------- */
  await page.evaluate(async () => {
    document.getElementById('fmtSel').value = 'png';
    await window.__JXB.run();
  });
  const m4a = await page.evaluate(async () => {
    document.getElementById('fmtSel').value = 'jpeg';
    const b64 = await window.__JXB.zipBase64();
    const zip = await JSZip.loadAsync(b64, { base64: true });
    return Object.keys(zip.files);
  });
  ok('M4 PNG 结果在切到 JPG 后导出仍是 .png',
    m4a.length === 2 && m4a.every(n => /\.png$/.test(n)), JSON.stringify(m4a));

  const m4b = await page.evaluate(async () => {
    window.__JXB.setSkip(1, false);   // M2 里跳过的页恢复，确保两页都是新生成的 JPG
    document.getElementById('fmtSel').value = 'jpeg';
    await window.__JXB.run();
    document.getElementById('fmtSel').value = 'png';
    const b64 = await window.__JXB.zipBase64();
    const zip = await JSZip.loadAsync(b64, { base64: true });
    return Object.keys(zip.files);
  });
  ok('M4 JPG 结果在切到 PNG 后导出仍是 .jpg',
    m4b.length === 2 && m4b.every(n => /\.jpg$/.test(n)), JSON.stringify(m4b));

  ok('全程无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '));

  await browser.close();
  console.log('\n合计 ' + (pass + fail) + ' 项，PASS ' + pass + '，FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试异常：', e); process.exit(1); });
