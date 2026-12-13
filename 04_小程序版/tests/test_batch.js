/**
 * 小程序「批量处理」回归测试（Node 直接运行，无需微信开发者工具）
 *   node tests/test_batch.js
 *
 * 覆盖：
 *   1) 框归一化坐标换算正确（第1张的框 → 第2张不同尺寸，像素框正确等比）
 *   2) 逐张修复复用 repairStrict，第 N 张结果正确
 *   3) 跳过页不处理（保持原样）
 *   4) 批量不破坏单图流程（单图 chooseImage 仍走原逻辑）
 *   5) 授权未勾选时批量被拦截
 *   6) 页面 mock：批量选图入口、翻页、跳过、进度文案
 */
const assert = require('assert');
const inpaint = require('../utils/inpaint.js');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '  ->  ' + e.message); fail++; }
}

const noop = function () {};
function baseWx() {
  return {
    showToast: noop, showLoading: noop, hideLoading: noop, showModal: noop, openSetting: noop,
    createSelectorQuery: function () {
      return { in: function () { return this; }, select: function () { return this; },
        fields: function () { return this; }, exec: function () {} };
    }
  };
}
const appMock = { globalData: { compliance: '', algo: { smartIterations: 40 }, version: '1.1.0' } };

function loadPage(wxMock) {
  let cfg = null;
  global.Page = function (c) { cfg = c; };
  global.getApp = function () { return appMock; };
  global.wx = wxMock;
  delete require.cache[require.resolve('../pages/index/index.js')];
  require('../pages/index/index.js');
  const c = Object.assign({}, cfg);
  c.data = JSON.parse(JSON.stringify(cfg.data));
  c.setData = function (o, cb) { Object.assign(this.data, o); if (typeof cb === 'function') cb(); };
  c.onLoad();
  return c;
}

// 离屏画布 mock：可记录每张的处理尺寸，并在框内置入可辨识的“已修复”色
function offscreenWx() {
  let exportSeq = 0;
  const wx = baseWx();
  wx.createOffscreenCanvas = function (o) {
    const W = o.width, H = o.height;
    return {
      width: W, height: H,
      getContext: function () {
        return {
          drawImage: noop,
          getImageData: function () {
            const d = new Uint8ClampedArray(W * H * 4);
            for (let i = 0; i < d.length; i++) d[i] = (i * 7) % 256;
            return { width: W, height: H, data: d };
          },
          putImageData: noop
        };
      },
      createImage: function () {
        const o2 = {};
        Object.defineProperty(o2, 'src', { set: function () { if (o2.onload) o2.onload(); } });
        return o2;
      }
    };
  };
  wx.canvasToTempFilePath = function (o) { exportSeq++; o.success({ tempFilePath: '/tmp/batch_out' + exportSeq + '.png' }); };
  return wx;
}

// ---------- 1) 框归一化坐标换算 ----------
check('框归一化：第1张框同步到第2张不同尺寸，像素框正确等比', function () {
  const c = loadPage(baseWx());
  c.data.displayW = 300; c.data.displayH = 150;
  c.data.box = { x: 30, y: 15, w: 60, h: 30 }; // 归一化 0.1,0.1,0.2,0.2
  c._batchCaptureBox();
  assert.deepStrictEqual(c._batchBoxN, { nx: 0.1, ny: 0.1, nw: 0.2, nh: 0.2 });

  const item2 = { width: 500, height: 1000, displayW: 150, displayH: 300 };
  const rect = c._batchRectFor(item2, c._batchBoxN);
  assert.deepStrictEqual(rect, { x: 50, y: 100, w: 100, h: 200 }, '像素框应按比例换算');

  const disp = c._batchBoxForDisplay(item2);
  assert.deepStrictEqual(disp, { x: 15, y: 30, w: 30, h: 60 }, '显示框应按比例换算');
});

check('框归一化：无框时不产生归一化坐标', function () {
  const c = loadPage(baseWx());
  c.data.displayW = 300; c.data.displayH = 150; c.data.box = null;
  assert.strictEqual(c._batchCaptureBox(), null);
});

// ---------- 2) 逐张复用 repairStrict + 3) 跳过页不处理 ----------
check('批量：逐张复用 repairStrict，第 N 张像素框正确，跳过页不处理', function () {
  const calls = [];
  const origStrict = inpaint.repairStrict;
  inpaint.repairStrict = function (imageData, rects, mode, iters, opts) {
    calls.push({ w: imageData.width, h: imageData.height, rects: rects.slice(), mode: mode, iters: iters });
    const r = rects[0];
    for (let y = Math.round(r.y); y < Math.round(r.y + r.h); y++)
      for (let x = Math.round(r.x); x < Math.round(r.x + r.w); x++) {
        const i = (y * imageData.width + x) * 4;
        imageData.data[i] = 250; imageData.data[i + 1] = 0; imageData.data[i + 2] = 0;
      }
    return imageData;
  };
  try {
    const c = loadPage(offscreenWx());
    c.data.batchMode = true;
    c.data.batchImages = [
      { path: '/tmp/a.png', width: 100, height: 50, displayW: 100, displayH: 50, skip: false },
      { path: '/tmp/b.png', width: 200, height: 100, displayW: 200, displayH: 100, skip: true },
      { path: '/tmp/c.png', width: 300, height: 150, displayW: 300, displayH: 150, skip: false }
    ];
    c.data.authorized = true;
    c.data.displayW = 100; c.data.displayH = 50;
    c.data.box = { x: 10, y: 5, w: 20, h: 10 }; // 0.1,0.1,0.2,0.2

    c.processBatch();

    assert.strictEqual(calls.length, 2, '跳过页不应处理，实际处理 ' + calls.length + ' 张');
    assert.strictEqual(calls[0].w, 100, '第1张按原图宽处理');
    assert.strictEqual(calls[0].mode, 'smart', '复用用户所选框架');
    assert.strictEqual(calls[1].w, 300, '第3张按原图宽处理');
    // 第3张（index 2）像素框正确等比：0.1*300=30, 0.1*150=15, 0.2*300=60, 0.2*150=30
    assert.deepStrictEqual(calls[1].rects[0], { x: 30, y: 15, w: 60, h: 30 });
    assert.strictEqual(c.data.batchResults[0], '/tmp/batch_out1.png', '第1张结果路径正确');
    assert.strictEqual(c.data.batchResults[1], '', '跳过页保持原样（无结果）');
    assert.strictEqual(c.data.batchResults[2], '/tmp/batch_out2.png', '第3张结果路径正确');
    assert.strictEqual(c.data.processed, true);
    assert.ok(/批量完成/.test(c.data.batchProgress), c.data.batchProgress);
  } finally {
    inpaint.repairStrict = origStrict;
  }
});

// ---------- 4) 批量不破坏单图流程 ----------
check('批量不破坏单图：chooseImage 仍走原逻辑、count=1、不进入批量', function () {
  const wx = baseWx();
  let chosenCount = -1;
  wx.chooseMedia = function (o) {
    chosenCount = o.count;
    o.success({ tempFiles: [{ tempFilePath: '/tmp/single.png' }] });
  };
  wx.getImageInfo = function (o) { o.success({ width: 690, height: 460 }); };
  const c = loadPage(wx);

  c.chooseImage();
  assert.strictEqual(chosenCount, 1, '单图选图 count 应为 1');
  assert.strictEqual(c.data.batchMode, false, '不应进入批量模式');
  assert.strictEqual(c.data.hasImage, true);
  assert.strictEqual(c.data.imagePath, '/tmp/single.png');
  assert.strictEqual(c.data.displayW, 345, '单图缩放逻辑保持不变');
});

// ---------- 5) 授权未勾选时批量被拦截 ----------
check('批量：授权未勾选时被拦截', function () {
  const wx = baseWx();
  let toast = '';
  wx.showToast = function (o) { toast = o.title; };
  const c = loadPage(wx);
  c.data.batchMode = true;
  c.data.batchImages = [{ path: '/tmp/a.png', width: 100, height: 50, displayW: 100, displayH: 50, skip: false }];
  c.data.displayW = 100; c.data.displayH = 50;
  c.data.box = { x: 10, y: 5, w: 20, h: 10 };
  c.data.authorized = false;

  c.processBatch();
  assert.ok(/确认|授权/.test(toast), '应提示先勾选，实际：' + toast);
  assert.notStrictEqual(c.data.batchBusy, true, '不应进入处理中');
});

// ---------- 6) 页面 mock：批量选图入口 / 翻页 / 跳过 / 进度文案 ----------
check('页面：批量选图入口 count=9、翻页同步框、跳过、进度文案', function () {
  const wx = baseWx();
  let chosenCount = -1;
  wx.chooseMedia = function (o) {
    chosenCount = o.count;
    o.success({ tempFiles: [
      { tempFilePath: '/tmp/1.png' }, { tempFilePath: '/tmp/2.png' }, { tempFilePath: '/tmp/3.png' }
    ] });
  };
  wx.getImageInfo = function (o) {
    const m = o.src.match(/(\d)\.png/);
    const n = parseInt(m[1], 10);
    o.success({ width: 100 * n, height: 50 * n });
  };
  const c = loadPage(wx);

  c.chooseBatch();
  assert.strictEqual(chosenCount, 9, '批量选图 count 应为 9');
  assert.strictEqual(c.data.batchMode, true);
  assert.strictEqual(c.data.batchImages.length, 3);
  assert.strictEqual(c.data.batchIndex, 0);
  assert.strictEqual(c.data.imagePath, '/tmp/1.png');

  // 第1张上画框（display 100x50）
  c.data.box = { x: 10, y: 5, w: 20, h: 10 };
  c.batchNext(); c.batchNext();
  assert.strictEqual(c.data.batchIndex, 2);
  assert.strictEqual(c.data.imagePath, '/tmp/3.png');
  assert.deepStrictEqual(c.data.box, { x: 30, y: 15, w: 60, h: 30 }, '框应等比同步到第3张（300x150）');

  // 跳过当前第3张
  c.batchToggleSkip();
  assert.strictEqual(c.data.batchImages[2].skip, true);
  assert.strictEqual(c.data.batchCurSkip, true);

  // 批量处理：跳过第3张，仅处理第1、2张，进度文案出现
  const owx = offscreenWx();
  global.wx.createOffscreenCanvas = owx.createOffscreenCanvas;
  global.wx.canvasToTempFilePath = owx.canvasToTempFilePath;
  c.data.authorized = true;
  c.processBatch();
  assert.ok(/正在处理第|批量完成/.test(c.data.batchProgress), c.data.batchProgress);
  assert.strictEqual(c.data.processed, true);
  assert.strictEqual(c.data.batchResults.length, 3);
  assert.strictEqual(c.data.batchResults[2], '', '跳过页无结果');
});

// ---------- 7) 首图读取失败：过滤无效项，不再停留在 0 宽画布 ----------
check('批量：某张图读取失败时被过滤，首屏定位到有效图', function () {
  const wx = baseWx();
  let toast = '';
  wx.showToast = function (o) { toast = o.title; };
  wx.chooseMedia = function (o) {
    o.success({ tempFiles: [
      { tempFilePath: '/tmp/bad.png' },
      { tempFilePath: '/tmp/good1.png' },
      { tempFilePath: '/tmp/good2.png' }
    ] });
  };
  wx.getImageInfo = function (o) {
    if (o.src.indexOf('bad') >= 0) { o.fail({ errMsg: 'getImageInfo:fail' }); return; }
    const n = o.src.indexOf('good1') >= 0 ? 1 : 2;
    o.success({ width: 100 * n, height: 50 * n });
  };
  const c = loadPage(wx);
  c.chooseBatch();

  assert.strictEqual(c.data.batchImages.length, 2, '失败图应被过滤');
  assert.strictEqual(c.data.batchImages.some(function (it) { return it.width <= 0; }), false);
  assert.strictEqual(c.data.batchIndex, 0);
  assert.strictEqual(c.data.imagePath, '/tmp/good1.png', '首屏应是第一张有效图');
  assert.strictEqual(c.data.displayW, 100, '首屏画布宽度有效');
  assert.strictEqual(c.data.displayH, 50, '首屏画布高度有效');
  assert.strictEqual(toast, '', '仍有有效图时不应报“图片读取失败”');
});

console.log('\n合计 ' + (pass + fail) + ' 项，PASS ' + pass + '，FAIL ' + fail);
process.exit(fail ? 1 : 0);
