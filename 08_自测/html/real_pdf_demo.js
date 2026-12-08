/* ============================================================
 * 真实 PDF 实测：去掉右下角 Gemini Notebook 标识 → 可换成自己的图标
 * 同时导出一份脱敏素材（只保留第 2–10 页、页面为图片，无文字层）
 *
 * 运行：node "08_自测/html/real_pdf_demo.js"
 * 输入：C:/Users/16044/Downloads/AI应用与家装结课报告.pdf
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const SRC = 'C:/Users/16044/Downloads/AI应用与家装结课报告.pdf';
const OUTDIR = path.join(ROOT, '06_素材与示例', '效果示例');
const FIXTURES = path.join(ROOT, '08_自测', 'fixtures');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

// 右下角标识框（按页面比例）
// 实测结论：纯色浅底 + 细字标识，用“快速填充(average)”配合稍宽松的框最干净
const BOX = { x: 0.900, y: 0.940, w: 0.100, h: 0.058 };
const MODE = 'average';

function savePng(dataURL, name) {
  fs.writeFileSync(path.join(OUTDIR, name), Buffer.from(dataURL.split(',')[1], 'base64'));
}

(async () => {
  if (!fs.existsSync(SRC)) { console.error('找不到源 PDF'); process.exit(1); }
  const b64 = fs.readFileSync(SRC).toString('base64');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1000 });
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.pdfjsLib && window.__JX_FLOW__', { timeout: 30000 });

  await page.click('#modeTabBatch');
  const info = await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const n = await window.__JXB.loadPdfBytes(u8, 'real');
    const st = window.__JXB.state;
    return { n, w: st.pages[0].w, h: st.pages[0].h };
  }, b64);
  console.log(`拆页 ${info.n} 页，页面 ${info.w}×${info.h}`);

  await page.evaluate(({ box, mode }) => {
    window.__JXB.setCanonical([box]);
    S.mode = mode;
    document.getElementById('mode').value = mode;
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
  }, { box: BOX, mode: MODE });

  // 原图角标裁切（第 2 页右下角，放大 3 倍便于查看）
  const crop0 = await page.evaluate(async () => {
    const p = window.__JXB.state.pages[1];
    const im = new Image(); im.src = p.png; await new Promise(r => im.onload = r);
    const cw = 420, ch = 150;
    const c = document.createElement('canvas'); c.width = cw * 3; c.height = ch * 3;
    c.getContext('2d').imageSmoothingEnabled = false;
    c.getContext('2d').drawImage(im, im.width - cw, im.height - ch, cw, ch, 0, 0, cw * 3, ch * 3);
    return c.toDataURL('image/png');
  });
  savePng(crop0, '真实PDF_角标_before.png');

  /* ---------- 第一步：只去除，不加图标 ---------- */
  const t1 = Date.now();
  await page.evaluate(async () => { await window.__JXB.run(); });
  const t1ms = Date.now() - t1;
  const crop1 = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const im = new Image(); im.src = st.pages[1].resultPng; await new Promise(r => im.onload = r);
    const cw = 420, ch = 150;
    const c = document.createElement('canvas'); c.width = cw * 3; c.height = ch * 3;
    c.getContext('2d').imageSmoothingEnabled = false;
    c.getContext('2d').drawImage(im, im.width - cw, im.height - ch, cw, ch, 0, 0, cw * 3, ch * 3);
    return c.toDataURL('image/png');
  });
  savePng(crop1, '真实PDF_角标_去标识.png');

  await page.click('#btnBatchConfirm');
  const pdf1 = await page.evaluate(async () => await window.__JXB.pdfBase64());
  fs.writeFileSync(path.join(OUTDIR, '真实PDF_去标识.pdf'), Buffer.from(pdf1, 'base64'));
  console.log(`去标识完成：${t1ms}ms，已导出 PDF`);

  /* ---------- 第二步：换成自己的图标 ---------- */
  await page.evaluate(() => { window.__JX_FLOW__.__testDefaultIcon(); });
  await new Promise(r => setTimeout(r, 300));
  const t2 = Date.now();
  await page.evaluate(async () => { await window.__JXB.run(); });
  const t2ms = Date.now() - t2;
  const crop2 = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const im = new Image(); im.src = st.pages[1].resultPng; await new Promise(r => im.onload = r);
    const cw = 420, ch = 150;
    const c = document.createElement('canvas'); c.width = cw * 3; c.height = ch * 3;
    c.getContext('2d').imageSmoothingEnabled = false;
    c.getContext('2d').drawImage(im, im.width - cw, im.height - ch, cw, ch, 0, 0, cw * 3, ch * 3);
    return c.toDataURL('image/png');
  });
  savePng(crop2, '真实PDF_角标_加图标.png');

  await page.click('#btnBatchConfirm');
  const pdf2 = await page.evaluate(async () => await window.__JXB.pdfBase64());
  fs.writeFileSync(path.join(OUTDIR, '真实PDF_加图标.pdf'), Buffer.from(pdf2, 'base64'));
  console.log(`加图标完成：${t2ms}ms，已导出 PDF`);

  /* ---------- 第三步：脱敏素材（第 2–10 页，纯图片，无文字层） ---------- */
  const sanitized = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const doc = await PDFLib.PDFDocument.create();
    // 第 1 页含姓名+学号、第 10 页含姓名，均排除；只保留第 2–9 页正文
    for (let i = 1; i < st.pages.length - 1; i++) {
      const p = st.pages[i];
      const im = new Image(); im.src = p.png; await new Promise(r => im.onload = r);
      const c = document.createElement('canvas');
      c.width = im.naturalWidth; c.height = im.naturalHeight;
      c.getContext('2d').drawImage(im, 0, 0);
      const jpg = c.toDataURL('image/jpeg', 0.82);
      const bytes = Uint8Array.from(atob(jpg.split(',')[1]), ch => ch.charCodeAt(0));
      const img = await doc.embedJpg(bytes);
      const pw = p.w / 200 * 72, ph = p.h / 200 * 72;
      const pg = doc.addPage([pw, ph]);
      pg.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
      c.width = c.height = 0;
    }
    const out = await doc.save();
    let s = '';
    for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
    return btoa(s);
  });
  const fixture = Buffer.from(sanitized, 'base64');
  fs.writeFileSync(path.join(FIXTURES, 'real_report_8p_sanitized.pdf'), fixture);
  console.log(`脱敏素材：${(fixture.length / 1024 / 1024).toFixed(2)} MB，8 页（第 2–9 页），页面为 JPEG 图片，已剔除含姓名/学号的第 1、10 页`);

  await browser.close();
})();
