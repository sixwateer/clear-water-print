/* ============================================================
 * 交付流程验收：上传 → 处理 → 预览确认 → 可下载
 * ------------------------------------------------------------
 * 核心诉求（来自用户）：
 *   1) 先展示预览，用户确认满意后才出现/启用下载按钮；
 *   2) 确认之前不得自动下载或打开文件；
 *   3) 页面上要有「上传 / 处理 / 可下载」的状态提示。
 * 另外覆盖：图标替换（可选）不改变未启用时的输出。
 *
 * 运行：node "08_自测/html/test_flow_gate.js"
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

// 健壮点击：无头 Chrome 里元素可能因滚动/动画偶发“not clickable”，
// 先确保可见并在视口内，重试几次；这是测试稳定性修复，不改产品行为。
async function clickSafe(pg, sel) {
  for (let i = 0; i < 4; i++) {
    try {
      await pg.$eval(sel, el => { el.scrollIntoView({ block: 'center' }); });
      await pg.waitForSelector(sel, { visible: true, timeout: 3000 });
      await pg.click(sel);
      return;
    } catch (e) {
      if (i === 3) throw e;
      await new Promise(r => setTimeout(r, 250));
    }
  }
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: 'new',
    args: ['--allow-file-access-from-files', '--no-sandbox']
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
  await page.waitForFunction('window.__JX_FLOW__ && window.__JXB', { timeout: 30000 });

  // 统计 <a download> 的点击次数，用来证明“没有自动下载”
  await page.evaluate(() => {
    window.__dlCount = 0;
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.hasAttribute('download')) window.__dlCount++;
      return orig.apply(this, arguments);
    };
  });

  /* ---------- 1. 初始状态 ---------- */
  const init = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    text: document.getElementById('stateText').textContent,
    dlDisabled: document.getElementById('btnDownload').disabled,
    confirmHidden: getComputedStyle(document.getElementById('btnConfirm')).display === 'none'
  }));
  ok('初始为“等待上传”状态', init.state === 'idle' && /等待上传/.test(init.text), init.text);
  ok('初始下载按钮禁用、确认按钮隐藏', init.dlDisabled && init.confirmHidden);

  /* ---------- 2. 打开图片 → 已上传 ---------- */
  await page.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 420;
    const x = c.getContext('2d');
    const g = x.createLinearGradient(0, 0, 640, 420);
    g.addColorStop(0, '#7EC8E3'); g.addColorStop(1, '#F3B7A0');
    x.fillStyle = g; x.fillRect(0, 0, 640, 420);
    x.fillStyle = 'rgba(255,255,255,.88)'; x.font = 'bold 34px sans-serif';
    x.fillText('WATERMARK', 250, 330);
    loadImageSrc(c.toDataURL('image/png'), 'flow-test.png');
    await new Promise(r => setTimeout(r, 200));
  });
  const afterLoad = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    text: document.getElementById('stateText').textContent,
    dlDisabled: document.getElementById('btnDownload').disabled
  }));
  ok('打开图片后状态为“已上传”', afterLoad.state === 'ready' && /已打开/.test(afterLoad.text), afterLoad.text);
  ok('此时下载按钮仍禁用', afterLoad.dlDisabled);

  /* ---------- 3. 修复 → 进入预览，下载仍禁用 ---------- */
  await page.evaluate(() => {
    S.rects = [{ x: 245 * S.scale, y: 295 * S.scale, w: 230 * S.scale, h: 55 * S.scale }];
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
    checkReady();
    document.getElementById('btnProcess').click();
  });
  await page.waitForFunction("window.__JX_FLOW__.state==='preview'", { timeout: 60000 });
  const prev = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    text: document.getElementById('stateText').textContent,
    dlDisabled: document.getElementById('btnDownload').disabled,
    confirmShown: getComputedStyle(document.getElementById('btnConfirm')).display !== 'none',
    hasPreview: !!S.resultData,
    dlCount: window.__dlCount
  }));
  ok('修复完成进入“预览待确认”', prev.state === 'preview' && /确认/.test(prev.text), prev.text);
  ok('预览图已生成', prev.hasPreview);
  ok('确认前下载按钮禁用', prev.dlDisabled);
  ok('“确认满意，启用下载”按钮出现', prev.confirmShown);
  ok('处理完成时没有自动下载', prev.dlCount === 0, String(prev.dlCount));

  /* ---------- 4. 确认前强行调用下载逻辑：应被拦住 ---------- */
  const blocked = await page.evaluate(() => {
    downloadResult();
    return { dlCount: window.__dlCount, state: window.__JX_FLOW__.state };
  });
  ok('确认前调用下载被拦截（无下载发生）', blocked.dlCount === 0 && blocked.state === 'preview');

  /* ---------- 5. 确认 → 可下载 ---------- */
  // 用 DOM click 触发确认（绕过无头浏览器坐标点击偶发落空），验证的是业务逻辑
  await page.$eval('#btnConfirm', el => el.click());
  const done = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    text: document.getElementById('stateText').textContent,
    dlDisabled: document.getElementById('btnDownload').disabled,
    confirmShown: getComputedStyle(document.getElementById('btnConfirm')).display !== 'none'
  }));
  ok('确认后状态为“可下载”', done.state === 'done' && /可下载/.test(done.text), done.text);
  ok('确认后下载按钮启用', !done.dlDisabled);
  ok('确认后确认按钮收起', !done.confirmShown);

  // DOM click 触发下载（showSaveFilePicker 由测试桩接管），避免坐标点击落空
  await page.$eval('#btnDownload', el => el.click());
  const downloaded = await page.evaluate(() => window.__dlCount);
  ok('用户手动点击后才发生下载', downloaded === 1, String(downloaded));

  /* ---------- 6. 重新修复 → 自动上锁 ---------- */
  await page.evaluate(() => document.getElementById('btnProcess').click());
  await page.waitForFunction("window.__JX_FLOW__.state==='preview'", { timeout: 60000 });
  const relock = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    dlDisabled: document.getElementById('btnDownload').disabled
  }));
  ok('重新处理会自动把下载重新锁上', relock.state === 'preview' && relock.dlDisabled);

  /* ---------- 7. 图标替换：开/关对比 ---------- */
  const iconCase = await page.evaluate(async () => {
    // 无图标结果
    document.getElementById('btnConfirm').click();      // 先解锁，避免状态干扰
    const plain = repair();
    // 启用内置图标后重新修复
    window.__JX_FLOW__.__testDefaultIcon();
    await new Promise(r => setTimeout(r, 120));
    document.getElementById('btnProcess').click();
    await new Promise(r => setTimeout(r, 900));
    const stamped = S.resultData;
    // 关闭图标再修一次，应与最初完全一致
    window.__JX_FLOW__.__testClearIcon();
    document.getElementById('btnProcess').click();
    await new Promise(r => setTimeout(r, 900));
    const again = S.resultData;
    return { hasIcon: stamped !== plain, restored: again === plain, state: window.__JX_FLOW__.state };
  });
  ok('启用图标后结果与无图标不同（确实贴上了）', iconCase.hasIcon);
  ok('清除图标后输出与最初逐字节一致', iconCase.restored);
  ok('图标操作后仍处于预览待确认', iconCase.state === 'preview', iconCase.state);

  /* ---------- 8. 批量模式同样先确认后导出 ---------- */
  const b64 = fs.readFileSync(PDF).toString('base64');
  await clickSafe(page, '#modeTabBatch');
  await page.evaluate(async (b64) => {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    await window.__JXB.loadPdfBytes(u8, 'gate-test');
    window.__JXB.setCanonical([{ x: 0.47, y: 0.895, w: 0.53, h: 0.075 }]);
    window.__JXB.setSkip(0, true);
    const cb = document.getElementById('authCheck');
    cb.checked = true; cb.dispatchEvent(new Event('change'));
  }, b64);

  const beforeRun = await page.evaluate(() => ({
    exportHidden: getComputedStyle(document.getElementById('batchExport')).display === 'none',
    zipDisabled: !document.getElementById('btnZip') || document.getElementById('btnZip').offsetParent === null
  }));
  ok('批量未处理前不出现导出按钮', beforeRun.exportHidden);

  await page.evaluate(async () => { await window.__JXB.run(); });
  const bPrev = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    exportHidden: getComputedStyle(document.getElementById('batchExport')).display === 'none',
    confirmShown: getComputedStyle(document.getElementById('batchConfirm')).display !== 'none',
    dlCount: window.__dlCount
  }));
  ok('批量结果先生成预览、导出保持隐藏', bPrev.exportHidden && bPrev.confirmShown);
  ok('批量完成时也没有自动下载', bPrev.dlCount === 1, String(bPrev.dlCount));

  const guard = await page.evaluate(async () => {
    return await window.__JXB.tryExportZip();
  });
  ok('未确认时调用导出被拒绝', /预览|确认|导出/.test(String(guard)), String(guard));

  await clickSafe(page, '#btnBatchConfirm');
  const bDone = await page.evaluate(() => ({
    state: window.__JX_FLOW__.state,
    exportShown: getComputedStyle(document.getElementById('batchExport')).display !== 'none',
    info: window.__JXB.gateInfo()
  }));
  ok('批量确认后出现导出按钮', bDone.exportShown && bDone.state === 'done', JSON.stringify(bDone));

  // 直接保存路径：模拟浏览器选择保存位置，证明导出不再经过 <a download>
  await page.evaluate(() => {
    window.__pickerCalls = 0;
    window.__pickedSize = 0;
    window.__pickedName = '';
    window.__pickerActivation = null;
    window.__dlCountBeforeSave = window.__dlCount;
    window.showSaveFilePicker = async function (opts) {
      window.__pickerCalls++;
      window.__pickerActivation = navigator.userActivation ? navigator.userActivation.isActive : null;
      window.__pickedName = opts && opts.suggestedName ? opts.suggestedName : '';
      return {
        createWritable: async function () {
          return {
            write: async function (blob) { window.__pickedSize = blob.size; },
            close: async function () {}
          };
        }
      };
    };
  });
  await clickSafe(page, '#btnZip');
  await page.waitForFunction('window.__pickedSize > 0', { timeout: 30000 });
  const directSave = await page.evaluate(() => ({
    pickerCalls: window.__pickerCalls,
    pickedName: window.__pickedName,
    pickedSize: window.__pickedSize,
    pickerActivation: window.__pickerActivation,
    extraDownloads: window.__dlCount - window.__dlCountBeforeSave
  }));
  ok('ZIP 导出走直接保存而非下载管理器',
    directSave.pickerCalls === 1 && directSave.extraDownloads === 0 && /\.zip$/.test(directSave.pickedName),
    JSON.stringify(directSave));
  ok('保存对话框在用户激活有效期内调用', directSave.pickerActivation === true, JSON.stringify(directSave));
  ok('直接写入的 ZIP 内容非空', directSave.pickedSize > 1000, String(directSave.pickedSize));

  /* ---------- 9. 预览卡片沿用了单图对比区的版式与交互 ---------- */
  const pv = await page.evaluate(() => {
    const sec = document.getElementById('bpSection');
    return {
      active: sec.classList.contains('active'),
      info: document.getElementById('bpPageInfo').textContent,
      beforeLen: (document.getElementById('bpBefore').src || '').length,
      afterLen: (document.getElementById('bpAfter').src || '').length,
      clip: document.getElementById('bpBefore').style.clipPath,
      hasTags: document.querySelectorAll('#bpSection .tag').length,
      hasHandle: !!document.getElementById('bpHandle')
    };
  });
  ok('批量生成后自动打开预览卡片', pv.active, String(pv.active));
  ok('页码显示“第 1 / 10 页”', /第 1 \/ 10 页/.test(pv.info), pv.info);
  ok('卡片含原图/修复后标签与拖动手柄', pv.hasTags === 2 && pv.hasHandle);
  ok('两侧均已载入图片（原图 / 结果）', pv.beforeLen > 1000 && pv.afterLen > 1000);
  ok('默认左右各半（clip 50%）', /50%/.test(pv.clip), pv.clip);

  await clickSafe(page, '#bpNext');
  await new Promise(r => setTimeout(r, 400));
  const pv2 = await page.evaluate(() => ({
    info: document.getElementById('bpPageInfo').textContent,
    afterSame: document.getElementById('bpAfter').src === document.getElementById('bpBefore').src
  }));
  ok('“下一页”可翻页并同步预览', /第 2 \/ 10 页/.test(pv2.info), pv2.info);
  ok('翻页后仍展示该页的修复结果', !pv2.afterSame);

  // 先把对比图滚到视口中间，否则鼠标坐标会落在窗口外
  await page.evaluate(() => document.getElementById('bpBox').scrollIntoView({ block: 'center' }));
  await new Promise(r => setTimeout(r, 300));
  const boxRect = await page.evaluate(() => {
    const r = document.getElementById('bpBox').getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, vh: window.innerHeight };
  });
  await page.mouse.move(boxRect.x + boxRect.w * 0.5, boxRect.y + boxRect.h * 0.5);
  await page.mouse.down();
  await page.mouse.move(boxRect.x + boxRect.w * 0.25, boxRect.y + boxRect.h * 0.5, { steps: 6 });
  await page.mouse.up();
  const clip2 = await page.evaluate(() => document.getElementById('bpBefore').style.clipPath);
  ok('拖动白线可调整对比位置', /7[0-9]/.test(clip2) && !/50%/.test(clip2), clip2 + ' box=' + JSON.stringify(boxRect));

  /* ---------- 9. 无报错 ---------- */
  ok('全程无 JS 报错', errors.length === 0, errors.slice(0, 2).join(' | '));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('测试脚本异常：', e); process.exit(1); });
