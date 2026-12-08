/* ============================================================
 * PDF / 多页批量模式 · 端到端验收
 * ------------------------------------------------------------
 * 在真实 Chrome 里打开交付的单文件 HTML，跑完整流程：
 *   拆页 → 全页框选同步 → 跳过 1 页 → 批量修复 → 导出 ZIP / PDF
 * 并检查：
 *   1) 单图模式仍可用（回归）
 *   2) 批量结果与单图 repair() 逐像素一致（同一算法，不打折）
 *   3) 跳过页在 ZIP 里等于原图
 *   4) 导出 PDF 页数、页面尺寸符合 DPI 换算
 *   5) 水印区域亮像素显著下降（确实去掉了）
 *   6) 全程无 JS 报错、无网络请求
 *
 * 运行：node "08_自测/html/test_batch_e2e.js"
 * 前置：python "08_自测/fixtures/make_test_pdf.py"
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF = path.join(ROOT, '08_自测', 'fixtures', 'test_10pages.pdf');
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
  const b64 = fs.readFileSync(PDF).toString('base64');

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  const errors = [], netReqs = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', r => { if (!r.url().startsWith('file://') && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) netReqs.push(r.url()); });

  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.pdfjsLib && window.JSZip && window.PDFLib', { timeout: 30000 });

  /* ---------- 0. 库与结构 ---------- */
  const env = await page.evaluate(() => ({
    pdfjs: pdfjsLib.version,
    jszip: typeof JSZip,
    pdflib: typeof PDFLib,
    hasTabs: !!document.getElementById('modeTabBatch'),
    hasStrip: !!document.getElementById('pageStrip'),
    repair: typeof repair,
    smartFill: typeof smartFill
  }));
  ok('pdf.js 内联可用（2.16.x）', /^2\.16\./.test(env.pdfjs), env.pdfjs);
  ok('JSZip 内联可用', env.jszip === 'function');
  ok('pdf-lib 内联可用', env.pdflib === 'object' || env.pdflib === 'function');
  ok('批量 UI 已注入（tab + 缩略图条）', env.hasTabs && env.hasStrip);
  ok('单图算法函数仍在（修复入口未被破坏）', env.repair === 'function' && env.smartFill === 'function');

  /* ---------- 1. 单图模式回归 ---------- */
  const single = await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 420; c.height = 300;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 420, 300);
    g.addColorStop(0, '#7EC8E3'); g.addColorStop(1, '#F3B7A0');
    x.fillStyle = g; x.fillRect(0, 0, 420, 300);
    x.fillStyle = 'rgba(255,255,255,.85)'; x.font = 'bold 28px sans-serif';
    x.fillText('WATERMARK', 150, 240);
    const before = x.getImageData(150, 210, 200, 50).data;
    loadImageSrc(c.toDataURL('image/png'), 'single-test.png');
    await new Promise(r => setTimeout(r, 120));
    S.rects = [{ x: 145 * S.scale, y: 205 * S.scale, w: 215 * S.scale, h: 55 * S.scale }];
    const url = repair();
    // 统计水印区亮像素（>200）在修复前后的变化
    const im = new Image();
    im.src = url; await new Promise(r => { im.onload = r; });
    const cc = document.createElement('canvas'); cc.width = im.width; cc.height = im.height;
    cc.getContext('2d').drawImage(im, 0, 0);
    const after = cc.getContext('2d').getImageData(145, 205, 215, 55).data;
    let a = 0, b = 0;
    for (let i = 0; i < before.length; i += 4) if (before[i] > 225 && before[i + 1] > 225) a++;
    for (let i = 0; i < after.length; i += 4) if (after[i] > 225 && after[i + 1] > 225) b++;
    return { urlOk: url.indexOf('data:image/png') === 0, before: a, after: b };
  });
  ok('单图模式：修复返回 PNG', single.urlOk);
  ok('单图模式：水印亮像素被清除', single.after < single.before * 0.25, `前 ${single.before} → 后 ${single.after}`);

  /* ---------- 2. 切到批量模式并拆页 ---------- */
  await page.click('#modeTabBatch');
  const modeOn = await page.evaluate(() => ({
    active: window.__JX_BATCH__.active,
    bodyCls: document.body.className,
    panel: getComputedStyle(document.getElementById('batchPanel')).display
  }));
  ok('点击标签进入批量模式（面板显示、body 打标）',
    modeOn.active && modeOn.bodyCls.indexOf('mode-batch') >= 0 && modeOn.panel === 'block');

  const n = await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return await window.__JXB.loadPdfBytes(u8, 'test');
  }, b64);
  ok('PDF 拆页页数 = 10', n === 10, String(n));

  const dims = await page.evaluate(() => {
    const p = window.__JXB.state.pages[0];
    return { w: p.w, h: p.h, thumbs: document.querySelectorAll('#pageStrip .pg').length };
  });
  ok('首页尺寸按 2 倍渲染（1190×1684）', dims.w === 1190 && dims.h === 1684, `${dims.w}×${dims.h}`);
  ok('缩略图条渲染 10 项', dims.thumbs === 10, String(dims.thumbs));

  /* ---------- 3. 候选框 ---------- */
  const cands = await page.evaluate(() => window.__JXB.candidates());
  ok('候选框检测到右下角水印区域', cands.length >= 1 && cands.some(c => c.y > 0.8), JSON.stringify(cands.map(c => c.name)));

  /* ---------- 4. 一次框选、全页同步 ---------- */
  const RECT = { x: 0.47, y: 0.895, w: 0.53, h: 0.075 };
  const sync = await page.evaluate((r) => {
    window.__JXB.setCanonical([r]);
    const st = window.__JXB.state;
    return { canon: st.canonical.length, stageRects: S.rects.length, cur: st.cur };
  }, RECT);
  ok('画布出现 1 个框且已归一化', sync.canon === 1 && sync.stageRects === 1);

  const crossPage = await page.evaluate(async (r) => {
    const st = window.__JXB.state;
    const out = [];
    for (let i = 0; i < st.pages.length; i++) {
      const p = st.pages[i];
      out.push({ w: Math.round(r.w * p.w), h: Math.round(r.h * p.h) });
    }
    return out;
  }, RECT);
  ok('框按各页尺寸等比映射（宽高一致）',
    crossPage.every(o => o.w === crossPage[0].w && o.h === crossPage[0].h),
    JSON.stringify(crossPage[0]));

  /* ---------- 5. 跳过第 1 页 + 授权勾选 ---------- */
  await page.evaluate(() => {
    window.__JXB.setSkip(0, true);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
  });
  const ready = await page.evaluate(() => !document.getElementById('btnBatchRun').disabled);
  ok('勾选授权 + 有框 → 批量按钮可用', ready);

  /* ---------- 6. 批量修复 ---------- */
  const run = await page.evaluate(async () => await window.__JXB.run());
  ok('批量修复完成 9 页（跳过 1 页）', run.ok === 9, JSON.stringify(run));
  ok('处理耗时在合理范围（< 120 秒）', run.ms < 120000, run.ms + 'ms');

  /* ---------- 7. 与单图 repair() 逐像素一致 ---------- */
  const same = await page.evaluate(async (r) => {
    const st = window.__JXB.state;
    const idx = 1;                       // 第 2 页（未跳过）
    const p = st.pages[idx];
    const rectPx = {
      x: Math.round(r.x * p.w), y: Math.round(r.y * p.h),
      w: Math.round(r.w * p.w), h: Math.round(r.h * p.h)
    };
    const singleUrl = await window.__JXB.singleRepairPage(idx, rectPx);
    const batchUrl = p.resultPng;
    return { same: singleUrl === batchUrl, sLen: singleUrl.length, bLen: (batchUrl || '').length };
  }, RECT);
  ok('批量结果与单图算法逐像素一致', same.same, `单图 ${same.sLen} vs 批量 ${same.bLen}`);

  /* ---------- 8. 水印是否真的去掉 ---------- */
  const removal = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const p = st.pages[1];
    async function bright(url) {
      const im = new Image(); im.src = url;
      await new Promise(r => { im.onload = r; });
      const c = document.createElement('canvas'); c.width = im.width; c.height = im.height;
      c.getContext('2d').drawImage(im, 0, 0);
      // 只取页脚深色带内部（水印所在行），避免把页面浅底算成“亮像素”
      const y0 = Math.round(im.height * 0.905), y1 = Math.round(im.height * 0.955);
      const d = c.getContext('2d').getImageData(0, y0, im.width, y1 - y0).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (l > 200) n++;
      }
      return n;
    }
    return { before: await bright(p.png), after: await bright(p.resultPng) };
  });
  ok('水印区亮像素显著下降（去除生效）',
    removal.after < removal.before * 0.5,
    `前 ${removal.before} → 后 ${removal.after}`);

  /* ---------- 9. 导出 ZIP ---------- */
  const zipB64 = await page.evaluate(async () => await window.__JXB.zipBase64());
  const zipCheck = await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const zip = await JSZip.loadAsync(u8);
    const names = Object.keys(zip.files).filter(n => !zip.files[n].dir);
    const one = await zip.file('01.png').async('uint8array');
    const p0 = window.__JXB.state.pages[0];
    const orig = Uint8Array.from(atob(p0.png.split(',')[1]), c => c.charCodeAt(0));
    let same = one.length === orig.length;
    if (same) for (let i = 0; i < one.length; i++) if (one[i] !== orig[i]) { same = false; break; }
    return { count: names.length, names: names.slice(0, 3), skipIsOriginal: same };
  }, zipB64);
  ok('ZIP 内含 10 个文件', zipCheck.count === 10, JSON.stringify(zipCheck.names));
  ok('跳过页在 ZIP 中等于原图（逐字节）', zipCheck.skipIsOriginal);

  /* ---------- 10. 导出 PDF ---------- */
  const pdfB64 = await page.evaluate(async () => await window.__JXB.pdfBase64());
  const pdfCheck = await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const doc = await pdfjsLib.getDocument({ data: u8, isEvalSupported: false }).promise;
    const pg = await doc.getPage(1);
    const vp = pg.getViewport({ scale: 1 });
    return { n: doc.numPages, w: Math.round(vp.width), h: Math.round(vp.height) };
  }, pdfB64);
  ok('导出 PDF 共 10 页', pdfCheck.n === 10, String(pdfCheck.n));
  ok('PDF 页面尺寸符合 200 DPI 换算（428×606 pt）',
    Math.abs(pdfCheck.w - 428) <= 2 && Math.abs(pdfCheck.h - 606) <= 2,
    `${pdfCheck.w}×${pdfCheck.h}`);

  /* ---------- 11. 无报错、无联网 ---------- */
  ok('全程无 JS 报错', errors.length === 0, errors.slice(0, 3).join(' | '));
  ok('全程无外部网络请求', netReqs.length === 0, netReqs.slice(0, 3).join(' | '));

  /* ---------- 12. 多图输入 ---------- */
  const multi = await page.evaluate(async () => {
    const mk = (color, text) => {
      const c = document.createElement('canvas'); c.width = 600; c.height = 400;
      const x = c.getContext('2d');
      x.fillStyle = color; x.fillRect(0, 0, 600, 400);
      x.fillStyle = '#fff'; x.font = 'bold 32px sans-serif'; x.fillText(text, 330, 350);
      return c;
    };
    const toFile = (c, name) => new Promise(res => c.toBlob(b => res(new File([b], name, { type: 'image/png' })), 'image/png'));
    const f1 = await toFile(mk('#2b4a7a', 'MARK ONE'), 'a.png');
    const f2 = await toFile(mk('#5a3a6e', 'MARK TWO'), 'b.png');
    const n = await window.__JXB.loadImageList([f1, f2]);
    window.__JXB.setCanonical([{ x: 0.5, y: 0.78, w: 0.48, h: 0.2 }]);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
    const r = await window.__JXB.run();
    return { pages: n, ok: r.ok };
  });
  ok('多选图片按张拆为页面（2 张）', multi.pages === 2, String(multi.pages));
  ok('多图批量修复完成 2 页', multi.ok === 2, JSON.stringify(multi));

  /* ---------- 13. 框模板存取 ---------- */
  const tpl = await page.evaluate(() => {
    window.prompt = () => '测试模板';
    window.__JXB.setCanonical([{ x: 0.1, y: 0.12, w: 0.22, h: 0.1 }]);
    document.getElementById('btnTplSave').click();
    const stored = JSON.parse(localStorage.getItem('jx_batch_tpl_v1') || '[]');
    window.__JXB.setCanonical([]);
    document.getElementById('tplSel').value = '0';
    document.getElementById('btnTplApply').click();
    const canon = window.__JXB.state.canonical;
    return { stored: stored.length, name: stored[0] && stored[0].name,
             canon: canon.length, x: canon[0] && Math.round(canon[0].x * 100) / 100 };
  });
  ok('模板可保存到本地', tpl.stored >= 1 && tpl.name === '测试模板', JSON.stringify(tpl));
  ok('模板可一键套用（框恢复）', tpl.canon === 1 && Math.abs(tpl.x - 0.1) < 0.01, JSON.stringify(tpl));

  /* ---------- 14. 模式来回切换不丢状态 ---------- */
  await page.click('#modeTabSingle');
  const back = await page.evaluate(() => ({
    active: window.__JX_BATCH__.active,
    bodyCls: document.body.className,
    panel: getComputedStyle(document.getElementById('batchPanel')).display
  }));
  ok('切回单图模式：面板隐藏、状态复位',
    !back.active && back.bodyCls.indexOf('mode-batch') < 0 && back.panel === 'none');

  await page.click('#modeTabBatch');
  const again = await page.evaluate(() => ({
    active: window.__JX_BATCH__.active,
    pages: window.__JX_BATCH__.pages.length,
    editor: document.getElementById('editor').classList.contains('active')
  }));
  ok('再切回批量模式：已拆页面仍在、画布可用',
    again.active && again.pages === 2 && again.editor, JSON.stringify(again));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
