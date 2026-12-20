/**
 * 测试专用：改造前的「全图口径」faint 参考实现（Oracle）。
 * 用途：验证改造后的局部窗口版 faintWatermarkRemove 与旧全图口径在框内逐字节等价。
 * 不参与生产构建；仅被 test_faint_edge.js / test_faint_white.js 引用。
 */
function faintRef(imageData, rects, mode) {
  const data = imageData.data, W = imageData.width, H = imageData.height;
  if (!rects || !rects.length) return imageData;
  const whiteMode = (mode === 'faint_white' || mode === 'white');
  const gray = new Float32Array(W * H);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
  }
  const R = 10;
  const bgGray = new Float32Array(W * H), bgR = new Float32Array(W * H),
        bgG = new Float32Array(W * H), bgB = new Float32Array(W * H);
  const tmpH = new Float32Array(W * H), tmpHR = new Float32Array(W * H),
        tmpHG = new Float32Array(W * H), tmpHB = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      let mg = 0, mr = 0, mgg = 0, mb = 0;
      const lo = Math.max(0, x - R), hi = Math.min(W - 1, x + R);
      for (let q = lo; q <= hi; q++) {
        const p = row + q, v = gray[p]; if (v > mg) mg = v;
        const c = p * 4;
        if (data[c] > mr) mr = data[c];
        if (data[c + 1] > mgg) mgg = data[c + 1];
        if (data[c + 2] > mb) mb = data[c + 2];
      }
      tmpH[row + x] = mg; tmpHR[row + x] = mr; tmpHG[row + x] = mgg; tmpHB[row + x] = mb;
    }
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      let mg = 0, mr = 0, mgg = 0, mb = 0;
      const lo = Math.max(0, y - R), hi = Math.min(H - 1, y + R);
      for (let q = lo; q <= hi; q++) {
        const p = q * W + x;
        if (tmpH[p] > mg) mg = tmpH[p];
        if (tmpHR[p] > mr) mr = tmpHR[p];
        if (tmpHG[p] > mgg) mgg = tmpHG[p];
        if (tmpHB[p] > mb) mb = tmpHB[p];
      }
      bgGray[y * W + x] = mg; bgR[y * W + x] = mr; bgG[y * W + x] = mgg; bgB[y * W + x] = mb;
    }
  }
  const box = new Uint8Array(W * H);
  for (let k = 0; k < rects.length; k++) {
    const r = rects[k];
    const x1 = Math.max(0, Math.round(r.x)), y1 = Math.max(0, Math.round(r.y));
    const x2 = Math.min(W, Math.round(r.x + r.w)), y2 = Math.min(H, Math.round(r.y + r.h));
    for (let yy = y1; yy < y2; yy++) for (let xx = x1; xx < x2; xx++) box[yy * W + xx] = 1;
  }
  const dLo = 3, div = 3, softFrom = 55, hardStop = 55, WHITE_K = 210;
  for (let i = 0; i < W * H; i++) {
    if (!box[i]) continue;
    const d = bgGray[i] - gray[i];
    if (gray[i] < 150) continue;
    let a;
    if (whiteMode) {
      a = (gray[i] >= WHITE_K && d >= 2 && d <= 60) ? 1 : 0;
    } else {
      if (d < dLo || d > hardStop) continue;
      const base = Math.min(1, (d - dLo) / div);
      const taper = d <= softFrom ? 1 : Math.max(0, (hardStop - d) / (hardStop - softFrom));
      a = base * taper;
    }
    if (a <= 0) continue;
    const c = i * 4;
    data[c] = data[c] * (1 - a) + bgR[i] * a;
    data[c + 1] = data[c + 1] * (1 - a) + bgG[i] * a;
    data[c + 2] = data[c + 2] * (1 - a) + bgB[i] * a;
  }
  return imageData;
}

module.exports = { faintRef };
