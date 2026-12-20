/* ============================================================
   净像 · 浅灰淡水印修复引擎（framework = faint）
   ------------------------------------------------------------
   与后端 05_后端引擎/engines/opencv_engine.py::_faint_watermark_remove
   同口径：局部 21×21 最亮基线 → 暗度差 d → 只重建浅灰带。

   硬约束（不可违反）：
   1) gray < 150 的深色笔画（手写数字、下标）alpha 恒为 0，逐字节不变；
   2) 写回严格限制在传入 rects 内，框外逐字节不变；
   3) d ∉ [3,55] 不动；d≤35 全权重、35~55 线性 taper 到 0；
   4) 纯 CPU / 无网络 / 无依赖，可被批量跨页复用（同一函数、同一参数）。

   性能：只在所有 rects 的外接框（外扩 10px）上做可分离滑动最大值，
   复杂度 O(localW*localH)，不随整页尺寸平方增长。
   ============================================================ */
(function () {
  'use strict';
  if (window.__JX_FAINT__) return;

  var RADIUS = 10;          // 21×21 结构元
  var D_LO = 3, DIV = 3;    // base = clip((d-3)/3, 0, 1)：d≥6 全量拉白，确保浅灰水印去净（用户反馈"淡了还看得见"）
  // SOFT_FROM 提到 HARD_STOP：faint 对整段浅灰带 d∈[3,55] 完全拉白，
  // 去掉原 taper 在 d∈[35,55] 的"淡化但看不见"残影（用户反馈"淡了还看得见"）。
  var SOFT_FROM = 55, HARD_STOP = 55;
  var STROKE = 150;         // gray < 150 硬保护
  var WHITE_K = 210;        // faint_white 二值阈值：gray>=210 视为浅灰水印/纸面，硬拉白

  var CFG = Object.freeze({
    radius: RADIUS, dLo: D_LO, dHi: HARD_STOP, strokeThreshold: STROKE,
    softFrom: SOFT_FROM, alphaDivisor: DIV,
    algo: 'local21x21-baseline+taper, stroke-core preserved'
  });

  var stats = { calls: 0, configs: [], maskedPixels: 0, last: null };

  function grayOf(r, g, b) { return (r * 4899 + g * 9617 + b * 1868 + 8192) >> 14; }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  // 与 numpy rint 一致的一半取偶，便于和后端逐像素对齐
  function rint(v) {
    var f = Math.floor(v), r = v - f;
    if (r > 0.5) return f + 1;
    if (r < 0.5) return f;
    return (f % 2 === 0) ? f : f + 1;
  }

  // 把 rects 裁到图内，并求外扩 RADIUS 的局部区域；返回 null 表示无事可做
  function localBox(W, H, rects) {
    var sx = W, sy = H, ex = 0, ey = 0, any = false;
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i] || {};
      var x1 = clamp(Math.floor(r.x || 0), 0, W);
      var y1 = clamp(Math.floor(r.y || 0), 0, H);
      var x2 = clamp(Math.ceil((r.x || 0) + (r.w || 0)), 0, W);
      var y2 = clamp(Math.ceil((r.y || 0) + (r.h || 0)), 0, H);
      if (x2 <= x1 || y2 <= y1) continue;
      any = true;
      if (x1 < sx) sx = x1;
      if (y1 < sy) sy = y1;
      if (x2 > ex) ex = x2;
      if (y2 > ey) ey = y2;
    }
    if (!any) return null;
    sx = Math.max(0, sx - RADIUS); sy = Math.max(0, sy - RADIUS);
    ex = Math.min(W, ex + RADIUS); ey = Math.min(H, ey + RADIUS);
    return { sx: sx, sy: sy, ex: ex, ey: ey, sw: ex - sx, sh: ey - sy, n: (ex - sx) * (ey - sy) };
  }

  // 局部区域上提取 raw gray，并做 4 路（gray/R/G/B）行方向 21 像素滑动最大值
  function buildLocal(data, W, sx, sy, sw, sh) {
    var n = sw * sh;
    var rawG = new Uint8Array(n);
    var rowG = new Uint8Array(n), rowR = new Uint8Array(n),
        rowGch = new Uint8Array(n), rowB = new Uint8Array(n);
    var cap = sw + RADIUS + 1;
    var deqs = [new Int32Array(cap), new Int32Array(cap), new Int32Array(cap), new Int32Array(cap)];
    var vals = [new Uint8Array(cap), new Uint8Array(cap), new Uint8Array(cap), new Uint8Array(cap)];
    var heads = [0, 0, 0, 0], tails = [0, 0, 0, 0], adds = [0, 0, 0, 0];
    var outs = [rowG, rowR, rowGch, rowB];
    var c, y, x, di, add, v, h, t;

    for (y = 0; y < sh; y++) {
      var lo = y * sw;
      var srcOff = ((sy + y) * W + sx) * 4;
      heads[0] = heads[1] = heads[2] = heads[3] = 0;
      tails[0] = tails[1] = tails[2] = tails[3] = 0;
      adds[0] = adds[1] = adds[2] = adds[3] = 0;
      for (x = 0; x < sw; x++) {
        for (c = 0; c < 4; c++) {
          add = adds[c];
          while (add <= Math.min(sw - 1, x + RADIUS)) {
            di = srcOff + add * 4;
            v = c === 0 ? grayOf(data[di], data[di + 1], data[di + 2]) : data[di + c - 1];
            h = heads[c]; t = tails[c];
            while (t > h && vals[c][t - 1] <= v) t--;
            deqs[c][t] = add; vals[c][t] = v; tails[c] = ++t;
            add++;
          }
          adds[c] = add;
          h = heads[c]; t = tails[c];
          while (h < t && deqs[c][h] < x - RADIUS) h++;
          heads[c] = h;
          outs[c][lo + x] = vals[c][h];
          if (c === 0) rawG[lo + x] = grayOf(data[srcOff + x * 4], data[srcOff + x * 4 + 1], data[srcOff + x * 4 + 2]);
        }
      }
    }
    return { rawG: rawG, rows: [rowG, rowR, rowGch, rowB] };
  }

  // 列方向滑动最大值（把行最大值再取 21 像素最大 = 矩形 21×21 膨胀）
  function colMax(row, sw, sh, dst, deq, deqV) {
    var cap = sh + RADIUS + 1, x, y, add, v, head, tail;
    for (x = 0; x < sw; x++) {
      head = tail = add = 0;
      for (y = 0; y < sh; y++) {
        while (add <= Math.min(sh - 1, y + RADIUS)) {
          v = row[add * sw + x];
          while (tail > head && deqV[tail - 1] <= v) tail--;
          deq[tail] = add; deqV[tail] = v; tail++; add++;
        }
        while (head < tail && deq[head] < y - RADIUS) head++;
        dst[y * sw + x] = deqV[head];
      }
    }
  }

  function clipRects(rects, W, H) {
    var out = [];
    (rects || []).forEach(function (r) {
      if (!r) return;
      var x1 = clamp(Math.round(r.x || 0), 0, W);
      var y1 = clamp(Math.round(r.y || 0), 0, H);
      var x2 = clamp(Math.round((r.x || 0) + (r.w || 0)), 0, W);
      var y2 = clamp(Math.round((r.y || 0) + (r.h || 0)), 0, H);
      if (x2 > x1 && y2 > y1) out.push({ x: x1, y: y1, x2: x2, y2: y2 });
    });
    return out;
  }

  /* 只读识别：输出 faint_ratio / stroke_ratio，供 UI 提示与诊断使用 */
  function detect(imgData, rects) {
    var W = imgData.width, H = imgData.height, data = imgData.data;
    var rs = clipRects(rects, W, H);
    var empty = { hasFaint: false, faintRatio: 0, strokeRatio: 0, bgLevel: 255, boxPixels: 0 };
    if (!rs.length) return empty;
    var sx = W, sy = H, ex = 0, ey = 0;
    rs.forEach(function (r) { sx = Math.min(sx, r.x); sy = Math.min(sy, r.y); ex = Math.max(ex, r.x2); ey = Math.max(ey, r.y2); });
    sx = Math.max(0, sx - RADIUS); sy = Math.max(0, sy - RADIUS);
    ex = Math.min(W, ex + RADIUS); ey = Math.min(H, ey + RADIUS);
    var sw = ex - sx, sh = ey - sy;
    if (sw <= 0 || sh <= 0) return empty;
    var local = buildLocal(data, W, sx, sy, sw, sh);
    var deq = new Int32Array(sh + RADIUS + 1), deqV = new Uint8Array(sh + RADIUS + 1);
    var bgG = new Uint8Array(sw * sh);
    colMax(local.rows[0], sw, sh, bgG, deq, deqV);
    var faint = 0, stroke = 0, area = 0, bgSum = 0;
    rs.forEach(function (r) {
      for (var y = r.y; y < r.y2; y++) for (var x = r.x; x < r.x2; x++) {
        var i = (y - sy) * sw + (x - sx), g = local.rawG[i], d = bgG[i] - g;
        area++; if (g < STROKE) stroke++;
        if (d >= D_LO && d <= HARD_STOP && g >= STROKE) faint++;
        bgSum += bgG[i];
      }
    });
    return {
      hasFaint: area > 0 && faint / area > 0.01 && stroke / area > 0.002,
      faintRatio: area ? +(faint / area).toFixed(4) : 0,
      strokeRatio: area ? +(stroke / area).toFixed(4) : 0,
      bgLevel: area ? Math.round(bgSum / area) : 255,
      boxPixels: area
    };
  }

  /* 纯像素级修复：只改浅灰带，深色笔画与框外逐字节不动。
     mode='white' 时走 faint_white 二值口径（gray>=WHITE_K 全拉白），
     与后端 _faint_white_remove 一致——解决 faint 软混合 taper 残留"淡了但看得见"。
     默认（不传 mode）保持原 faint 软混合行为不变。 */
  function applyToImageData(imgData, rects, mode) {
    stats.calls++;
    stats.configs.push(CFG);
    var whiteMode = (mode === 'white');
    var info = {
      maskedPixels: 0, strokePixels: 0, bgLevel: 255,
      darknessRange: [D_LO, HARD_STOP], taper: { softFrom: SOFT_FROM, hardStop: HARD_STOP },
      strokeCorePreserved: true, residualEstimate: 0
    };
    stats.last = info;
    var W = imgData.width, H = imgData.height, data = imgData.data;
    var rs = clipRects(rects, W, H);
    if (!rs.length) return info;

    var sx = W, sy = H, ex = 0, ey = 0;
    rs.forEach(function (r) { sx = Math.min(sx, r.x); sy = Math.min(sy, r.y); ex = Math.max(ex, r.x2); ey = Math.max(ey, r.y2); });
    sx = Math.max(0, sx - RADIUS); sy = Math.max(0, sy - RADIUS);
    ex = Math.min(W, ex + RADIUS); ey = Math.min(H, ey + RADIUS);
    var sw = ex - sx, sh = ey - sy, N = sw * sh;
    if (sw <= 0 || sh <= 0) return info;

    var local = buildLocal(data, W, sx, sy, sw, sh);
    var deq = new Int32Array(Math.max(sw, sh) + RADIUS + 1);
    var deqV = new Uint8Array(deq.length);
    var bgG = new Uint8Array(N);
    colMax(local.rows[0], sw, sh, bgG, deq, deqV);

    // 框内掩膜 + 软权重 alpha（深色核心 alpha 恒 0）
    var inBox = new Uint8Array(N), alpha = new Float32Array(N);
    rs.forEach(function (r) {
      for (var y = r.y; y < r.y2; y++) for (var x = r.x; x < r.x2; x++)
        inBox[(y - sy) * sw + (x - sx)] = 1;
    });
    var bgSum = 0, boxN = 0;
    for (var i = 0; i < N; i++) {
      if (!inBox[i]) continue;
      boxN++; bgSum += bgG[i];
      var g = local.rawG[i], d = bgG[i] - g;
      if (g < STROKE) { info.strokePixels++; continue; }
      if (whiteMode) {
        // faint_white：gray>=WHITE_K 且 d∈[2,60] 才拉白。
        // 加 d 下界避免把白衣物高光/瓷砖/天空（比局部基线还亮或齐平，d≈0）误推白；
        // 加 d 上界避免把异常深色块当水印。深墨笔画(g<150)前面已硬保护。
        if (g >= WHITE_K && d >= 2 && d <= 60) alpha[i] = 1;
        continue;
      }
      if (d < D_LO || d > HARD_STOP) continue;
      var base = clamp((d - D_LO) / DIV, 0, 1);
      var taper = d <= SOFT_FROM ? 1 : clamp((HARD_STOP - d) / (HARD_STOP - SOFT_FROM), 0, 1);
      alpha[i] = base * taper;
    }
    info.bgLevel = boxN ? Math.round(bgSum / boxN) : 255;

    // 逐通道拉回纸面基线；仅 alpha>0 的浅灰像素参与
    for (var ch = 1; ch <= 3; ch++) {
      var bgC = new Uint8Array(N);
      colMax(local.rows[ch], sw, sh, bgC, deq, deqV);
      for (var ly = 0; ly < sh; ly++) for (var lx = 0; lx < sw; lx++) {
        var k = ly * sw + lx, a = alpha[k];
        if (a <= 0) continue;
        var di = ((sy + ly) * W + sx + lx) * 4 + (ch - 1);
        var v = data[di];
        data[di] = rint(v + (bgC[k] - v) * a);
      }
    }
    // 自查：逐字节保真 + 残影估计（与后端 info 字段口径一致）
    for (var k = 0; k < N; k++) {
      if (!inBox[k]) continue;
      var di2 = ((sy + Math.floor(k / sw)) * W + sx + (k % sw)) * 4;
      var gOut = grayOf(data[di2], data[di2 + 1], data[di2 + 2]);
      if (local.rawG[k] < STROKE) {
        if (gOut !== local.rawG[k]) info.strokeCorePreserved = false;
      } else if (255 - gOut >= 10) {
        info.residualEstimate++;
      }
    }
    var masked = countAlpha(alpha);
    info.maskedPixels = masked;
    stats.maskedPixels += masked;
    return info;
  }

  function countAlpha(a) {
    var n = 0;
    for (var i = 0; i < a.length; i++) if (a[i] > 0) n++;
    return n;
  }

  function resetStats() { stats.calls = 0; stats.configs = []; stats.maskedPixels = 0; stats.last = null; }

  var engine = {
    config: CFG,
    applyToImageData: applyToImageData,
    detect: detect,
    stats: function () {
      return {
        calls: stats.calls, maskedPixels: stats.maskedPixels,
        configs: stats.configs.slice(), last: stats.last
      };
    },
    resetStats: resetStats
  };
  window.__JX_FAINT__ = engine;
  // 兼容任务书里给出的命名
  window.__JX_BATCH_FAINT__ = engine;
})();
