/**
 * 边界修复回归：averageFill 无有效框外背景样本（n=0）时不得填黑。
 *   node tests/test_inpaint_edge.js
 */
const assert = require('assert');
const inpaint = require('../utils/inpaint.js');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('PASS  ' + name); pass++; }
  catch (e) { console.log('FAIL  ' + name + '  ->  ' + e.message); fail++; }
}

function solidImage(W, H, value) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    const p = i * 4;
    data[p] = value; data[p + 1] = value; data[p + 2] = value; data[p + 3] = 255;
  }
  return { width: W, height: H, data: data };
}

check('averageFill：框覆盖整图（无框外样本）不得填黑', function () {
  const img = solidImage(40, 30, 255);
  inpaint.averageFill(img.data, 40, 30, 0, 0, 40, 30, 3);
  let min = 255;
  for (let i = 0; i < 40 * 30; i++) {
    const p = i * 4;
    min = Math.min(min, img.data[p], img.data[p + 1], img.data[p + 2]);
  }
  assert.ok(min > 200, '整图 average 修复被填黑或严重变暗，min=' + min);
});

check('repairStrict：整图 average 修复结果保持亮底', function () {
  const img = solidImage(50, 40, 220);
  // 中间一条浅水印，确保确实进入了修复路径
  for (let y = 10; y < 30; y++) for (let x = 10; x < 40; x++) {
    const p = (y * 50 + x) * 4;
    img.data[p] = img.data[p + 1] = img.data[p + 2] = 245;
  }
  inpaint.repairStrict(img, [{ x: 0, y: 0, w: 50, h: 40 }], 'average', 40);
  let sum = 0;
  for (let i = 0; i < 50 * 40; i++) sum += img.data[i * 4];
  const mean = sum / (50 * 40);
  assert.ok(mean > 180, '整图 average 修复均值异常，mean=' + mean);
});

console.log('\n合计 ' + (pass + fail) + ' 项，PASS ' + pass + '，FAIL ' + fail);
process.exit(fail ? 1 : 0);
