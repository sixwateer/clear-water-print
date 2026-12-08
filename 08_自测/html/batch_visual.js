/* 生成批量模式的界面截图与效果对比图，供人工复核
   运行：node "08_自测/html/batch_visual.js" */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF = path.join(ROOT, '08_自测', 'fixtures', 'test_10pages.pdf');
const OUTDIR = path.join(ROOT, '06_素材与示例', '效果示例');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

(async () => {
  const b64 = fs.readFileSync(PDF).toString('base64');
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox', '--window-size=1280,1400']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 1400, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JXB && window.pdfjsLib', { timeout: 30000 });

  // 切到批量模式并载入 PDF
  await page.click('#modeTabBatch');
  const t0 = Date.now();
  const n = await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return await window.__JXB.loadPdfBytes(u8, 'test');
  }, b64);
  const tLoad = Date.now() - t0;

  // 用候选框 + 手画框各一个场景，这里直接给出与真实水印吻合的框
  await page.evaluate(() => {
    window.__JXB.setCanonical([{ x: 0.47, y: 0.895, w: 0.53, h: 0.075 }]);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
  });

  // 界面截图（未开始处理）
  await page.evaluate(() => document.querySelector('.workspace').scrollIntoView({ block: 'start' }));
  await new Promise(r => setTimeout(r, 400));
  await page.screenshot({ path: path.join(OUTDIR, '批量模式_界面.png') });

  const t1 = Date.now();
  await page.click('#btnBatchRun');
  await page.waitForFunction("getComputedStyle(document.getElementById('batchConfirm')).display!=='none'", { timeout: 180000 });
  const tRun = Date.now() - t1;

  // 处理完成但未确认：导出按钮应当不可见
  await page.evaluate(() => document.querySelector('.workspace').scrollIntoView({ block: 'start' }));
  await new Promise(r => setTimeout(r, 300));
  await page.screenshot({ path: path.join(OUTDIR, '批量模式_预览待确认.png') });

  // 预览卡片整体（沿用单图对比区版式）；等提示条消失，避免遮住按钮
  await new Promise(r => setTimeout(r, 2800));
  const secEl = await page.$('#bpSection');
  if (secEl) await secEl.screenshot({ path: path.join(OUTDIR, '批量模式_预览卡片.png') });

  await page.click('#btnBatchConfirm');
  await new Promise(r => setTimeout(r, 2800));
  await page.screenshot({ path: path.join(OUTDIR, '批量模式_完成.png') });
  if (secEl) await secEl.screenshot({ path: path.join(OUTDIR, '批量模式_预览卡片_已确认.png') });

  // 导出第 2 页修复前后裁剪图
  const crops = await page.evaluate(async () => {
    const st = window.__JXB.state;
    const p = st.pages[1];
    async function crop(url) {
      const im = new Image(); im.src = url;
      await new Promise(r => { im.onload = r; });
      const c = document.createElement('canvas');
      const y0 = Math.round(im.height * 0.86), h = Math.round(im.height * 0.14);
      c.width = im.width; c.height = h;
      c.getContext('2d').drawImage(im, 0, y0, im.width, h, 0, 0, im.width, h);
      return c.toDataURL('image/png');
    }
    return { before: await crop(p.png), after: await crop(p.resultPng), ms: st.ms };
  });

  for (const [k, v] of Object.entries(crops)) {
    if (k === 'ms') continue;
    fs.writeFileSync(path.join(OUTDIR, `批量_第2页_${k}.png`),
      Buffer.from(v.split(',')[1], 'base64'));
  }
  await browser.close();
  console.log(`拆页 ${n} 页，用时 ${tLoad}ms；批量修复 9 页，用时 ${tRun}ms（引擎内部 ${crops.ms}ms）`);
  console.log('截图：批量模式_界面.png / 批量模式_完成.png');
  console.log('对比：批量_第2页_before.png / 批量_第2页_after.png');
})();
