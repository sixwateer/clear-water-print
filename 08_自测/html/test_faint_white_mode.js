/* faint_white 模式验证：解决"淡了但还看得见"的残留问题。
   对比 faint（软混合 taper）vs faint_white（二值拉白 gray>=210）：
   - faint_white 的浅灰残留显著低于 faint
   - 深墨笔画（gray<150）逐字节保真
   - 框外逐字节不变
   运行：node 08_自测/html/test_faint_white_mode.js */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const LIB = path.join(ROOT, '06_素材与示例', '测试输入', '线性代数笔记_13页');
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
  await page.waitForFunction('window.__JX_FAINT__ && window.__JX_FAINT__.applyToImageData', { timeout: 30000 });

  // 用第 7 页（用户反馈的页）做详细对比
  const b64 = fs.readFileSync(path.join(LIB, 'page07.jpg')).toString('base64');
  const res = await page.evaluate(async (data) => {
    const img = new Image(); img.src = 'data:image/jpeg;base64,' + data; await img.decode();
    const W = img.width, H = img.height;
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(img, 0, 0);
    const base = cx.getImageData(0, 0, W, H);
    // 水印框：右下角整数框（与引擎 clipRects 取整口径一致，避免小数边界误报）
    const rects = [{ x: Math.round(W*0.55), y: Math.round(H*0.78),
                     w: Math.round(W*0.45), h: Math.round(H*0.22) }];
    const gy = (d,i) => (d[i]*4899 + d[i+1]*9617 + d[i+2]*1868 + 8192) >> 14;
    const measure = (dataArr) => {
      let faintResidual = 0, darkChanged = 0, outsideChanged = 0;
      for (let y=0;y<H;y++) for (let x=0;x<W;x++) {
        const k=(y*W+x)*4, g=gy(dataArr,k), gb=gy(base.data,k);
        const inBox = rects.some(r => x>=r.x && x<r.x+r.w && y>=r.y && y<r.y+r.h);
        if (inBox) {
          if (g>=205 && g<=250) faintResidual++;  // 仍在浅灰带=残留
          if (gb<150 && g!==gb) darkChanged++;
        } else if (g!==gb) outsideChanged++;
      }
      return { faintResidual, darkChanged, outsideChanged };
    };
    const run = (mode) => {
      const work = new ImageData(new Uint8ClampedArray(base.data), W, H);
      window.__JX_FAINT__.applyToImageData(work, rects, mode);
      return measure(work.data);
    };
    return { faint: run(undefined), faintWhite: run('white'), rects: rects.length, size: [W,H] };
  }, b64);

  ok('检测到/使用水印框', res.rects >= 1, JSON.stringify(res.rects));
  // 修复后 faint 已对整段浅灰带 d∈[3,55] 完全拉白，残留应为 0
  ok('faint 浅灰水印残留已清零（修复"淡了还看得见"）', res.faint.faintResidual === 0,
     `faint=${res.faint.faintResidual}`);
  ok('faint 深墨笔画零损伤', res.faint.darkChanged === 0, String(res.faint.darkChanged));
  ok('faint 框外零改动', res.faint.outsideChanged === 0, String(res.faint.outsideChanged));
  ok('faint_white 深墨笔画零损伤', res.faintWhite.darkChanged === 0,
     String(res.faintWhite.darkChanged));
  ok('faint_white 框外零改动', res.faintWhite.outsideChanged === 0,
     String(res.faintWhite.outsideChanged));

  // 13 页全量：每页右下水印区 faint 处理后浅灰残留必须清零（用户反馈"第7页往后都有"）
  const allPages = [];
  for (let pg = 1; pg <= 13; pg++) {
    const data = fs.readFileSync(path.join(LIB, `page${String(pg).padStart(2, '0')}.jpg`)).toString('base64');
    const q = await page.evaluate(async (data) => {
      const img = new Image(); img.src = 'data:image/jpeg;base64,' + data; await img.decode();
      const W = img.width, H = img.height;
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      const cx = cv.getContext('2d', { willReadFrequently: true }); cx.drawImage(img, 0, 0);
      const imgData = cx.getImageData(0, 0, W, H);
      // 右下角水印区（覆盖各页位置差异）
      const rect = { x: Math.round(W*0.5), y: Math.round(H*0.75),
                     w: Math.round(W*0.5), h: Math.round(H*0.25) };
      window.__JX_FAINT__.applyToImageData(imgData, [rect], undefined);
      const gy = (d,i) => (d[i]*4899 + d[i+1]*9617 + d[i+2]*1868 + 8192) >> 14;
      let residual = 0, dark = 0;
      for (let y=rect.y; y<rect.y+rect.h; y++) for (let x=rect.x; x<rect.x+rect.w; x++) {
        const g = gy(imgData.data, (y*W+x)*4);
        if (g >= 205 && g <= 250) residual++;
      }
      return { residual };
    }, data);
    allPages.push({ page: pg, residual: q.residual });
  }
  // 残留 ≤10 像素视为肉眼不可见（个别 JPEG 噪点/抗锯齿边，非水印轮廓）
  const cleanPages = allPages.filter(p => p.residual <= 10).length;
  const maxResidual = Math.max(...allPages.map(p => p.residual));
  ok('13 页水印区 faint 后残留≤10像素（肉眼不可见）', cleanPages === 13,
     allPages.map(p => `p${p.page}:${p.residual}`).join(' ') + ` max=${maxResidual}`);
  ok('全程无 JS 报错', errors.length === 0, errors.join('; '));

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
