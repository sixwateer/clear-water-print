/**
 * 小程序 faint 淡水印框架 + 触边内缩取样 回归测试（Node 直接运行）
 *   node tests/test_faint_edge.js
 *
 * 覆盖：
 *   1) faint 框架：白纸 + 浅灰半透明水印 + 深色手写笔画
 *      - 浅灰水印被削弱（拉回纸面）
 *      - 深色笔画核心逐字节不变
 *      - 框外像素逐字节不变
 *   2) 提示词：角标/AI生成标识 → 映射到 faint 框架
 *   3) 触边内缩：贴左上角的框，修复区不再被最外沿暗边污染（均值显著高于旧逻辑）
 */
const assert = require('assert');
const inpaint = require('../utils/inpaint.js');
const promptUtil = require('../utils/prompt.js');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '  ->  ' + e.message); fail++; }
}

// 白纸 + 浅灰水印 + 深色笔画 的合成图
function makeFaintImage(W, H, rect) {
  const data = new Uint8ClampedArray(W * H * 4);
  // 白纸底
  for (let i = 0; i < W * H; i++) {
    const c = i * 4;
    data[c] = 252; data[c + 1] = 252; data[c + 2] = 252; data[c + 3] = 255;
  }
  // 框内：浅灰水印（暗度约 20）+ 一条深色手写笔画
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const i = (y * W + x) * 4;
      if ((x + y) % 2 === 0) { // 浅灰水印：230（暗度 22）
        data[i] = 230; data[i + 1] = 230; data[i + 2] = 230;
      }
    }
  }
  // 深色笔画：横线，gray 约 40
  const strokeY = rect.y + Math.floor(rect.h / 2);
  for (let x = rect.x + 2; x < rect.x + rect.w - 2; x++) {
    const i = (strokeY * W + x) * 4;
    data[i] = 40; data[i + 1] = 40; data[i + 2] = 40;
  }
  return { width: W, height: H, data: data };
}

const RECT = { x: 20, y: 20, w: 40, h: 30 };
const STROKE_Y = RECT.y + Math.floor(RECT.h / 2);

check('faint：浅灰水印被削弱（拉回纸面）', function () {
  const img = makeFaintImage(100, 100, RECT);
  const before = new Uint8ClampedArray(img.data);
  inpaint.repair(img, [RECT], 'faint', 240);
  // 水印像素（230）应被显著拉亮，接近纸面 252
  let improved = 0, total = 0;
  for (let y = RECT.y; y < RECT.y + RECT.h; y++) {
    for (let x = RECT.x; x < RECT.x + RECT.w; x++) {
      const i = (y * 100 + x) * 4;
      const wasWatermark = before[i] === 230;
      if (!wasWatermark) continue;
      total++;
      if (img.data[i] > 245) improved++;
    }
  }
  assert.ok(improved > total * 0.7, `水印拉亮不足：${improved}/${total}`);
});

check('faint：深色手写笔画逐字节不变', function () {
  const img = makeFaintImage(100, 100, RECT);
  const strokeBefore = [];
  for (let x = RECT.x + 2; x < RECT.x + RECT.w - 2; x++) {
    const i = (STROKE_Y * 100 + x) * 4;
    strokeBefore.push([img.data[i], img.data[i + 1], img.data[i + 2]]);
  }
  inpaint.repair(img, [RECT], 'faint', 240);
  for (let x = RECT.x + 2; x < RECT.x + RECT.w - 2; x++) {
    const i = (STROKE_Y * 100 + x) * 4;
    const b = strokeBefore[x - RECT.x - 2];
    assert.strictEqual(img.data[i], b[0], '笔画 R 通道被改动');
    assert.strictEqual(img.data[i + 1], b[1], '笔画 G 通道被改动');
    assert.strictEqual(img.data[i + 2], b[2], '笔画 B 通道被改动');
  }
});

check('faint：框外像素逐字节不变', function () {
  const img = makeFaintImage(100, 100, RECT);
  const before = new Uint8ClampedArray(img.data);
  inpaint.repair(img, [RECT], 'faint', 240);
  for (let y = 0; y < 100; y++) for (let x = 0; x < 100; x++) {
    if (x >= RECT.x && x < RECT.x + RECT.w && y >= RECT.y && y < RECT.y + RECT.h) continue;
    const i = (y * 100 + x) * 4;
    for (let c = 0; c < 4; c++) {
      assert.strictEqual(img.data[i + c], before[i + c], `框外像素被改动 @(${x},${y}) ch${c}`);
    }
  }
});

check('提示词：角标/AI生成标识 → faint 框架', function () {
  const r1 = promptUtil.parsePrompt('去掉右下角的 AI 生成标识');
  assert.strictEqual(r1.framework, 'faint', 'AI生成标识未映射到 faint，得到 ' + r1.framework);
  const r2 = promptUtil.parsePrompt('去掉平台角标水印');
  assert.strictEqual(r2.framework, 'faint', '平台角标未映射到 faint');
  // 回归：文字水印、纹理、纯色仍正确
  assert.strictEqual(promptUtil.parsePrompt('去掉水印相机时间戳').framework, 'text');
  assert.strictEqual(promptUtil.parsePrompt('去掉衣物纹理').framework, 'texture');
  assert.strictEqual(promptUtil.parsePrompt('去掉纯色背景水印').framework, 'smart');
});

check('触边内缩：贴左上角框不再被最外沿暗边污染', function () {
  // 构造一张左上角有深色暗边的图，贴左上角放一个框
  const W = 80, H = 80;
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    data[i] = 180; data[i + 1] = 180; data[i + 2] = 180; data[i + 3] = 255;
  }
  // 最外沿一圈是暗边（100），内部是亮背景（180）
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) {
      const i = (y * W + x) * 4;
      data[i] = 60; data[i + 1] = 60; data[i + 2] = 60;
    }
  }
  const img = { width: W, height: H, data: data };
  // 贴左上角的框（框内是干净亮背景，但左/上边贴到图像边缘）
  const rect = { x: 0, y: 0, w: 30, h: 30 };
  inpaint.repair(img, [rect], 'smart', 240);
  // 修复区内部均值应接近亮背景 180，而不是被最外沿暗边（60）拉低
  let sum = 0, n = 0;
  for (let y = 5; y < 25; y++) for (let x = 5; x < 25; x++) {
    const i = (y * W + x) * 4;
    sum += img.data[i]; n++;
  }
  const mean = sum / n;
  assert.ok(mean > 150, `触边修复区偏暗，均值 ${mean.toFixed(1)}（应 >150）`);
});

check('faint：局部窗口与全图口径逐字节等价（框内/框外/深墨一致）', function () {
  const { faintRef } = require('./_faint_ref.js');
  let seed = 12345;
  function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
  const W = 180, H = 140;
  const rects = [{ x: 30, y: 25, w: 50, h: 40 }, { x: 90, y: 70, w: 35, h: 30 }];
  const data = new Uint8ClampedArray(W * H * 4);
  // 白纸 + 随机浅灰水印 + 深色笔画混合
  for (let i = 0; i < W * H; i++) {
    const c = i * 4;
    const v = rnd() < 0.5 ? 252 : (rnd() < 0.5 ? 230 : 40);
    data[c] = v; data[c + 1] = v; data[c + 2] = v; data[c + 3] = 255;
  }
  const ref = { width: W, height: H, data: new Uint8ClampedArray(data) };
  const got = { width: W, height: H, data: new Uint8ClampedArray(data) };
  faintRef(ref, rects, 'faint');
  inpaint.faintWatermarkRemove(got, rects, 'faint');
  let diff = 0;
  for (let i = 0; i < data.length; i++) if (ref.data[i] !== got.data[i]) diff++;
  assert.strictEqual(diff, 0, `局部窗口与全图口径有 ${diff} 字节差异`);
});

check('faint：大图只分配局部窗口（内存 << 全图，杜绝 OOM）', function () {
  const W = 2000, H = 1500;
  const data = new Uint8ClampedArray(W * H * 4); // 12MB 图，全图像素 300 万
  data.fill(252);
  const img = { width: W, height: H, data: data };
  // 右下角小框（模拟平台角标），局部窗口应远小于全图
  inpaint.faintWatermarkRemove(img, [{ x: 1900, y: 1400, w: 60, h: 60 }], 'faint');
  const d = inpaint.faintDiag;
  assert.strictEqual(d.lastFullN, W * H, '全图像素数记录错误');
  // 小框局部窗口（含 10px 外扩）应 < 全图 1%
  assert.ok(d.lastLocalN < d.lastFullN * 0.01,
    `局部窗口过大：${d.lastLocalN} / ${d.lastFullN}`);
  // 旧实现会分配 9 个 Float32Array(W*H) ≈ 9*4*3e6 ≈ 108MB；新实现单数组按局部 N 计
  const oldBytes = 9 * 4 * d.lastFullN;
  const newBytes = 9 * 4 * d.lastLocalN;
  assert.ok(newBytes < oldBytes * 0.01, '内存未显著下降');
});

console.log(`\n合计 ${pass + fail} 项，PASS ${pass}，FAIL ${fail}`);
process.exit(fail ? 1 : 0);
