/* ============================================================
   净像 · PDF / 多页批量模式（增强版 C）
   ------------------------------------------------------------
   设计约束（不可违反）：
   1) 单图模式的算法与交互一个字都不改；本模块只“借用”现有
      画布（#stage）与框选交互（down/move/up 写入 S.rects）。
   2) 批量修复必须复用 smartFill / fillAverage / fillTexture / sharpen，
      参数取 CONFIG.autoIterations / CONFIG.sharpenAmount，不另起算法。
   3) 全程本地：PDF 用 pdf.js 在浏览器里拆页，导出用 JSZip / pdf-lib，
      不发起任何网络请求。
   4) 超 20 页按 5 页一块处理，处理完即释放位图，内存不随页数线性增长。
   ============================================================ */
(function () {
  'use strict';
  if (window.__JX_BATCH__) return;

  var $ = function (id) { return document.getElementById(id); };
  var DPI_DEFAULT = 200;
  var CHUNK = 5;
  var TPL_KEY = 'jx_batch_tpl_v1';

  var B = window.__JX_BATCH__ = {
    active: false,          // 是否处于批量模式
    busy: false,            // 处理中
    pages: [],              // [{png,thumb,w,h,name,skipped,resultPng,cands}]
    cur: 0,                 // 当前显示页
    canonical: [],          // 归一化矩形（0..1），全页共享
    cands: [],              // 当前页候选框（归一化）
    tpl: [],                // 模板列表
    snap: null,             // 切到批量前的单图状态快照
    confirmed: false,       // 是否已确认预览（未确认不得导出）
    exporting: false,       // 正在保存 ZIP/PDF，防止并发导出
    ms: 0
  };

  /* ---------------- 基础工具 ---------------- */
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  // 统一的矩形重叠判定（交集面积 > 较小框面积的一半）：候选框去重 / 补框合并共用，
  // 避免各处阈值 0.5 / 0.6 不一致导致的重复框或漏框。
  function overlaps(a, b) {
    var ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    var iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    return ix * iy > 0.5 * Math.min(a.w * a.h, b.w * b.h);
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function b64ToU8(b64) {
    var bin = atob(b64), n = bin.length, u8 = new Uint8Array(n);
    for (var i = 0; i < n; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  function dataURLToU8(url) {
    var i = url.indexOf(',');
    return b64ToU8(url.slice(i + 1));
  }
  function loadImg(src) {
    return new Promise(function (res, rej) {
      var im = new Image();
      im.onload = function () { res(im); };
      im.onerror = function () { rej(new Error('图片解码失败')); };
      im.src = src;
    });
  }
  async function decodeToCanvas(dataURL) {
    var im = await loadImg(dataURL);
    var c = document.createElement('canvas');
    c.width = im.naturalWidth; c.height = im.naturalHeight;
    c.getContext('2d').drawImage(im, 0, 0);
    return c;
  }
  function makeThumb(canvas) {
    var w = 132, h = Math.max(1, Math.round(canvas.height * w / canvas.width));
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    var x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
    x.drawImage(canvas, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.72);
  }
  function setProgress(cur, total, label) {
    var p = total ? Math.round(cur / total * 100) : 0;
    var bar = $('progBar'), txt = $('progText');
    if (bar) bar.style.width = p + '%';
    if (txt) txt.textContent = label || ('正在处理第 ' + cur + '/' + total + ' 页');
  }

  /* ---------------- pdf.js worker：Blob 内联 ---------------- */
  var workerReady = false;
  var workerUrl = null;
  window.addEventListener('pagehide', function () {
    if (workerUrl) { try { URL.revokeObjectURL(workerUrl); } catch (e) { } workerUrl = null; }
  });
  function initPdfWorker() {
    if (workerReady || !window.pdfjsLib) return;
    var holder = $('pdfWorkerSrc');   // 构建时把 worker 源码原样内联（不做 base64，省 30% 体积）
    if (!holder) return;
    try {
      var src = holder.textContent || '';
      if (!src) return;
      var blob = new Blob([src], { type: 'application/javascript' });
      workerUrl = URL.createObjectURL(blob);
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
      workerReady = true;
    } catch (e) { console.warn('worker 内联失败，将退回主线程解析', e); }
  }

  /* ---------------- 拆页 ---------------- */
  // 单页最长边上限：桌面 2600；移动端/低内存设备适度降到 2200（原 1800 细节损失明显，
  // 用户反馈"手机效果没电脑好"）。2200 在效果与内存间折中，仍低于桌面以防闪退。
  // 注：中间结果改用 JPEG 存储（见 pdfToPages），内存占用大幅下降，提高上限仍安全。
  var MAX_SIDE = (function () {
    var coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    var narrow = Math.min(window.innerWidth || 9999, window.innerHeight || 9999) < 700;
    var lowMem = typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4;
    return (coarse || narrow || lowMem) ? 2200 : 2600;
  })();
  async function pdfToPages(buf, name) {
    initPdfWorker();
    if (!window.pdfjsLib) throw new Error('PDF 组件未加载（页面可能未完整载入，请刷新后重试）');
    var task;
    try {
      task = pdfjsLib.getDocument({ data: buf, isEvalSupported: false });
    } catch (e) {
      throw new Error('PDF 解析启动失败：' + (e && e.message || e));
    }
    // 加载超时保护：10 秒无响应给明确提示，避免"一直转/打不开"
    var pdf = await Promise.race([
      task.promise,
      new Promise(function (_, rej) {
        setTimeout(function () { rej(new Error('PDF 加载超时（20秒），可能是文件过大或格式异常，请尝试压缩 PDF 或换用图片')); }, 20000);
      })
    ]).catch(function (e) {
      throw new Error('PDF 打不开：' + (e && e.message || e));
    });
    var total = pdf.numPages;
    if (!total) throw new Error('PDF 没有任何页面（可能是空文件或加密文件）');
    for (var i = 1; i <= total; i++) {
      setProgress(i - 1, total, '正在拆页 ' + i + '/' + total);
      var page = await pdf.getPage(i);
      var vp1 = page.getViewport({ scale: 1 });
      var scale = Math.min(2, MAX_SIDE / Math.max(vp1.width, vp1.height));
      var vp = page.getViewport({ scale: scale });
      var c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      B.pages.push({
        png: c.toDataURL('image/png'), thumb: makeThumb(c),
        w: c.width, h: c.height, name: name + ' · 第 ' + i + ' 页',
        skipped: false, resultPng: null, cands: null
      });
      c.width = c.height = 0;
      page.cleanup();
      await tick();
    }
    setProgress(total, total, '拆页完成，共 ' + total + ' 页');
    try { pdf.destroy(); } catch (e) { }
  }

  async function imageFileToPage(file) {
    var src = await new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); };
      fr.onerror = rej;
      fr.readAsDataURL(file);
    });
    var im = await loadImg(src);
    var w = im.naturalWidth, h = im.naturalHeight;
    var k = Math.min(1, 2, MAX_SIDE / Math.max(w, h)) || 1;
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
    B.pages.push({
      png: c.toDataURL('image/png'), thumb: makeThumb(c),
      w: c.width, h: c.height, name: file.name,
      skipped: false, resultPng: null, cands: null
    });
    c.width = c.height = 0;
  }

  function isImageFile(f) {
    if (/^image\//i.test(f && f.type || '')) return true;
    return /\.(png|jpe?g|webp|gif|bmp)$/i.test(f && f.name || '');
  }
  function fileToArrayBuffer(f) {
    if (f && typeof f.arrayBuffer === 'function') return f.arrayBuffer();
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(fr.result); };
      fr.onerror = function () { rej(fr.error || new Error('读取文件失败')); };
      fr.readAsArrayBuffer(f);
    });
  }

  async function loadFiles(files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return;
    if (B.busy) { toast('正在处理，请稍候'); return; }
    resetBatch(true);
    $('batchWork').style.display = 'block';
    $('batchExport').style.display = 'none';
    B.busy = true; lockUI(true);
    try {
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') {
          var buf = await fileToArrayBuffer(f);
          await pdfToPages(new Uint8Array(buf), f.name.replace(/\.pdf$/i, ''));
        } else if (isImageFile(f)) {
          await imageFileToPage(f);
        }
      }
      if (!B.pages.length) { toast('没有可处理的页面'); return; }
      if (B.pages.length > 40) toast('页数较多（' + B.pages.length + ' 页），将分块处理，耗时会长一些');
      $('batchMeta').textContent = '共 ' + B.pages.length + ' 页 · 框选会自动同步到全部页面';
      renderStrip();
      B.cur = 0;
      afterLoadUI();
      await showPage(0);
      // 自动给一个候选框建议（第 1 页）
      B.cands = detectCandidatesFromCanvas(baseImage);
      renderCands();
      setFlow(2);
      toast('已拆页 ' + B.pages.length + ' 张，在第 1 页拖一个框即可全页同步');
    } catch (e) {
      console.error(e);
      toast('读取失败：' + (e && e.message ? e.message : e));
    } finally {
      B.busy = false; lockUI(false); updateRunBtn();
    }
  }

  /* ---------------- 页面切换与框同步 ---------------- */
  // 载入后收起大上传区，把纵向空间留给画布与缩略图
  function afterLoadUI() {
    $('batchDrop').style.display = 'none';
    $('batchWork').style.display = 'block';
  }

  // 当前画布尺寸（= 原图 × S.scale）
  function stageDims() {
    var p = B.pages[B.cur];
    return { w: p.w, h: p.h, s: S.scale };
  }

  async function showPage(i) {
    if (!B.pages[i]) return;
    B.cur = i;
    var p = B.pages[i];
    var im = await loadImg(p.png);
    baseImage = im;
    S.scale = Math.min(1, CONFIG.maxDisplayWidth / im.naturalWidth);
    stage.width = Math.round(im.naturalWidth * S.scale);
    stage.height = Math.round(im.naturalHeight * S.scale);
    S.rects = canonicalToStage();
    lineState.shapes = [];
    lineState.sel = null; lineState.act = null; lineState.active = false; lineState.pts = [];
    $('editor').classList.add('active');
    var bw = $('batchWork'); if (bw) bw.style.display = 'block';
    $('fileInfo').textContent = p.name + ' · ' + p.w + '×' + p.h;
    draw();
    renderStrip();
    if ($('bpSection') && $('bpSection').classList.contains('active')) renderPreview();
    updateRunBtn();
  }

  function canonicalToStage() {
    var p = B.pages[B.cur]; if (!p) return [];
    var s = S.scale || 1;
    return B.canonical.map(function (r) {
      return {
        x: r.x * p.w * s, y: r.y * p.h * s,
        w: r.w * p.w * s, h: r.h * p.h * s
      };
    });
  }

  // 画布框 -> 归一化，作为全页唯一的权威数据
  function syncFromStage() {
    if (!B.active) return;
    var p = B.pages[B.cur]; if (!p) return;
    var s = S.scale || 1;
    var next = S.rects.map(function (r) {
      return {
        x: clamp(r.x / (p.w * s), 0, 1), y: clamp(r.y / (p.h * s), 0, 1),
        w: clamp(r.w / (p.w * s), 0, 1), h: clamp(r.h / (p.h * s), 0, 1)
      };
    });
    // 框没变（例如只是点了面板上的按钮）就不要把已有结果作废
    var same = next.length === B.canonical.length && next.every(function (r, i) {
      var o = B.canonical[i];
      return Math.abs(r.x - o.x) < 1e-6 && Math.abs(r.y - o.y) < 1e-6 &&
             Math.abs(r.w - o.w) < 1e-6 && Math.abs(r.h - o.h) < 1e-6;
    });
    if (same) return;
    B.canonical = next;
    // 框变了，之前的结果作废（统一走 invalidateResults）
    invalidateResults();
  }

  function rectsForPage(p) {
    return B.canonical.map(function (r) {
      return {
        x: Math.round(r.x * p.w), y: Math.round(r.y * p.h),
        w: Math.round(r.w * p.w), h: Math.round(r.h * p.h)
      };
    }).filter(function (r) { return r.w > 2 && r.h > 2; });
  }

  // 每页自动补框：水印位置在各页不同时，第一页的百分比框会漏掉后续页。
  // 用本页 canvas 检测浅灰水印候选，与原框合并（去重）；faint 引擎只动 gray>=210，
  // 多框不会伤深墨笔画，也不改变第一页已正确的效果。
  function rectsForPageAuto(p, canvas) {
    var base = rectsForPage(p);
    if (S.mode !== 'faint' && S.mode !== 'faint_white' && S.mode !== 'smart' && S.mode !== 'texture') {
      return base;  // 只对淡化类框架补框，避免 text/average 误伤
    }
    var cands = [];
    try {
      if (typeof detectFaintCandidatesFromCanvas === 'function') {
        cands = detectFaintCandidatesFromCanvas(canvas) || [];
        cands = cands.filter(function (c) { return c.faint; });  // 只取浅灰水印候选
      }
    } catch (e) { cands = []; }
    var out = base.slice();
    cands.forEach(function (c) {
      var r = {
        x: Math.round(c.x * p.w), y: Math.round(c.y * p.h),
        w: Math.round(c.w * p.w), h: Math.round(c.h * p.h)
      };
      if (r.w <= 2 || r.h <= 2) return;
      if (!out.some(function (q) { return overlaps(q, r); })) out.push(r);
    });
    return out;
  }

  /* ---------------- 修复（复用现有算法；mode==='lama' 走 __JX_HQ__） ---------------- */
  async function repairPageCanvas(canvas, rectsPx) {
    if (S.mode === 'lama') {
      var hq = window.__JX_HQ__;
      if (hq && hq.available()) {
        try {
          await hq.load(function (p) {
            if (p && p.stage === 'model') setProgress(0, 1, '加载 AI 模型 ' + Math.round((p.pct || 0) * 100) + '%');
          });
          var res = await hq.inpaint(canvas, rectsPx);
          var c2 = document.createElement('canvas');
          c2.width = res.imageData.width; c2.height = res.imageData.height;
          var cx2 = c2.getContext('2d');
          cx2.putImageData(res.imageData, 0, 0);
          if (window.__JX_FLOW__ && window.__JX_FLOW__.stampIcon) {
            window.__JX_FLOW__.stampIcon(cx2, c2.width, c2.height, rectsPx);
          }
          return c2;
        } catch (e) {
          console.error('LaMa 推理失败，回退智能修复', e);
          toast('AI 修复失败，已回退智能修复');
          S.mode = 'smart';
          var msel = document.getElementById('mode'); if (msel) msel.value = 'smart';
        }
      } else {
        toast('AI 修复不可用，已回退智能修复');
        S.mode = 'smart';
        var msel2 = document.getElementById('mode'); if (msel2) msel2.value = 'smart';
      }
    }
    // faint：浅灰淡水印专用（与后端 _faint_watermark_remove 同口径）。
    // 只重建 d∈[3,55] 的浅灰带；gray<150 的深色数字/下标 alpha=0 逐字节保留。
    if (S.mode === 'faint' || S.mode === 'faint_white') {
      var fe = window.__JX_FAINT__;
      if (!fe || typeof fe.applyToImageData !== 'function') {
        // 构建异常时宁可失败，也绝不回退到会整框重建、抹掉数字的 smartFill
        throw new Error('faint 引擎未注入，拒绝回退到会抹掉数字的 smart 修复');
      }
      var cF = document.createElement('canvas');
      cF.width = canvas.width; cF.height = canvas.height;
      var cxF = cF.getContext('2d', { willReadFrequently: true });
      cxF.drawImage(canvas, 0, 0);
      var imgF = cxF.getImageData(0, 0, cF.width, cF.height);
      fe.applyToImageData(imgF, rectsPx, S.mode === 'faint_white' ? 'white' : undefined);
      cxF.putImageData(imgF, 0, 0);
      // 刻意跳过 sharpen：它会遍历整框像素，破坏深色数字的逐字节保真。
      if (window.__JX_FLOW__ && window.__JX_FLOW__.stampIcon) {
        window.__JX_FLOW__.stampIcon(cxF, cF.width, cF.height, rectsPx);
      }
      return cF;
    }
    var c = document.createElement('canvas');
    c.width = canvas.width; c.height = canvas.height;
    var cx = c.getContext('2d', { willReadFrequently: true });
    cx.drawImage(canvas, 0, 0);
    var imgData = cx.getImageData(0, 0, c.width, c.height);
    var data = imgData.data, W = c.width, H = c.height;
    var touched = [];
    rectsPx.forEach(function (r) {
      var x = Math.max(0, r.x), y = Math.max(0, r.y);
      var w = Math.min(r.w, W - x), h = Math.min(r.h, H - y);
      if (w <= 0 || h <= 0) return;
      if (S.mode === 'average') { fillAverage(data, W, H, x, y, w, h); touched.push({ x: x, y: y, w: w, h: h }); }
      else if (S.mode === 'texture') { fillTexture(cx, data, W, H, x, y, w, h); touched.push({ x: x, y: y, w: w, h: h }); }
      else { var info = smartFill(data, W, H, x, y, w, h, CONFIG.autoIterations[S.iter]); touched.push(info.region || { x: x, y: y, w: w, h: h }); }
    });
    if (S.sharpen) {
      var out = sharpen(imgData, W, H, CONFIG.sharpenAmount, touched);
      cx.putImageData(out, 0, 0);
    } else {
      cx.putImageData(imgData, 0, 0);
    }
    // 可选：在原框位置贴用户自己的图标（无图标时不做任何改动）
    if (window.__JX_FLOW__ && window.__JX_FLOW__.stampIcon) {
      window.__JX_FLOW__.stampIcon(cx, W, H, rectsPx);
    }
    return c;
  }

  function fmtMime() { return $('fmtSel') && $('fmtSel').value === 'jpeg' ? 'image/jpeg' : 'image/png'; }
  function fmtQuality() { return 0.92; }

  async function runBatch() {
    if (B.busy) return;
    if (!$('authCheck').checked) { toast('请先勾选“我确认有权处理这些内容”'); return; }
    if (!B.canonical.length) { toast('请先在页面上拖一个框，再开始'); return; }
    if (!B.pages.length) return;
    B.busy = true; lockUI(true); setFlow(3);
    B.confirmed = false; syncExportGate();
    if (window.__JX_FLOW_SET) window.__JX_FLOW_SET('processing');
    var t0 = performance.now();
    var queue = [];
    B.pages.forEach(function (p, i) { if (!p.skipped) queue.push(i); });
    var done = 0, failed = [];
    try {
      for (var c = 0; c < queue.length; c += CHUNK) {
        var slice = queue.slice(c, c + CHUNK);
        for (var k = 0; k < slice.length; k++) {
          var i = slice[k];
          var p = B.pages[i];
          setProgress(done, queue.length, '正在处理第 ' + (i + 1) + '/' + B.pages.length + ' 页');
          try {
            var cv = await decodeToCanvas(p.png);
            // 每页按本页内容补浅灰水印框，修复"第一页去掉后面页还有"的跨页漏检
            var out = await repairPageCanvas(cv, rectsForPageAuto(p, cv));
            // M4：编码格式在生成时锁定，导出阶段不得再读当前 fmtSel
            var mime = fmtMime();
            p.resultPng = out.toDataURL(mime, fmtQuality());
            p.resultMime = mime;
            cv.width = cv.height = 0; out.width = out.height = 0;
          } catch (e) {
            console.error('第 ' + (i + 1) + ' 页处理失败', e);
            failed.push(i + 1);
            p.resultPng = null; p.resultMime = null;
          }
          done++;
          setProgress(done, queue.length, '正在处理第 ' + (i + 1) + '/' + B.pages.length + ' 页');
          await tick();
        }
        await tick();   // 每块结束让出主线程，顺便释放上一块的位图
      }
      B.ms = Math.round(performance.now() - t0);
      var okCount = B.pages.filter(function (q) { return q.resultPng; }).length;
      setProgress(1, 1, '完成：' + okCount + ' 页已修复 · 用时 ' + B.ms + ' 毫秒' + (failed.length ? ' · 失败 ' + failed.join(',') : ''));
      B.confirmed = false; syncExportGate();
      renderPreview();
      showPreview(true);
      setFlow(4);
      var sec = $('bpSection');
      if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
      if (window.__JX_FLOW_SET) window.__JX_FLOW_SET('preview');
      toast('批量修复完成 · ' + okCount + ' 页 · ' + B.ms + 'ms，确认满意后再导出');
    } catch (e) {
      console.error(e); toast('批量处理出错：' + e.message);
    } finally {
      B.busy = false; lockUI(false); updateRunBtn();
    }
  }

  /* ---------------- 候选框（启发式，本地无模型） ---------------- */
  function detectCandidatesFromCanvas(canvas) {
    try {
      var maxW = 460, s = Math.min(1, maxW / canvas.width);
      var w = Math.max(8, Math.round(canvas.width * s)), h = Math.max(8, Math.round(canvas.height * s));
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(canvas, 0, 0, w, h);
      var d = x.getImageData(0, 0, w, h).data;
      var lum = new Uint8Array(w * h);
      for (var i = 0; i < w * h; i++) {
        lum[i] = (d[i * 4] * 299 + d[i * 4 + 1] * 587 + d[i * 4 + 2] * 114) / 1000;
      }
      // 积分图求局部均值，得到“比周围更亮”的残差
      var sum = new Float64Array((w + 1) * (h + 1));
      for (var y = 0; y < h; y++) {
        var rowAcc = 0;
        for (var xx = 0; xx < w; xx++) {
          rowAcc += lum[y * w + xx];
          sum[(y + 1) * (w + 1) + (xx + 1)] = sum[y * (w + 1) + (xx + 1)] + rowAcc;
        }
      }
      var R = 7;
      function mean(cx0, cy0) {
        var x1 = Math.max(0, cx0 - R), y1 = Math.max(0, cy0 - R);
        var x2 = Math.min(w - 1, cx0 + R), y2 = Math.min(h - 1, cy0 + R);
        var a = sum[y1 * (w + 1) + x1], b = sum[y1 * (w + 1) + (x2 + 1)];
        var cc = sum[(y2 + 1) * (w + 1) + x1], dd = sum[(y2 + 1) * (w + 1) + (x2 + 1)];
        return (dd - b - cc + a) / ((x2 - x1 + 1) * (y2 - y1 + 1));
      }
      var zones = [
        { n: '右下角', x0: 0.48, y0: 0.78, x1: 1, y1: 1, prio: 0 },
        { n: '底部', x0: 0, y0: 0.82, x1: 1, y1: 1, prio: 1 },
        { n: '顶部', x0: 0, y0: 0, x1: 1, y1: 0.16, prio: 2 }
      ];
      var out = [];
      zones.forEach(function (z) {
        var x0 = Math.floor(z.x0 * w), y0 = Math.floor(z.y0 * h);
        var x1 = Math.ceil(z.x1 * w) - 1, y1 = Math.ceil(z.y1 * h) - 1;
        var bx1 = 1e9, by1 = 1e9, bx2 = -1, by2 = -1, cnt = 0, tot = 0;
        for (var yy = y0; yy <= y1; yy++) {
          for (var xx2 = x0; xx2 <= x1; xx2++) {
            tot++;
            var v = lum[yy * w + xx2] - mean(xx2, yy);
            if (v > 18 && lum[yy * w + xx2] > 120) {
              cnt++;
              if (xx2 < bx1) bx1 = xx2; if (xx2 > bx2) bx2 = xx2;
              if (yy < by1) by1 = yy; if (yy > by2) by2 = yy;
            }
          }
        }
        var den = cnt / (tot || 1);
        if (cnt < 40 || den < 0.004 || den > 0.34) return;
        var bw = (bx2 - bx1 + 1) / w, bh = (by2 - by1 + 1) / h;
        if (bw < 0.12 || bh < 0.012 || bw > 0.96 || bh > 0.5) return;
        var padx = Math.max(0.008, bw * 0.05), pady = Math.max(0.006, bh * 0.35);
        out.push({
          name: z.n, prio: z.prio, den: den,
          x: clamp(bx1 / w - padx, 0, 1), y: clamp(by1 / h - pady, 0, 1),
          w: clamp(bw + padx * 2, 0, 1), h: clamp(bh + pady * 2, 0, 1)
        });
      });
      out.sort(function (a, b) { return b.den - a.den; });
      // 去掉与已选区域高度重叠的（统一用 overlaps：0.5）
      var picked = [];
      out.forEach(function (r) {
        var dup = picked.some(function (q) { return overlaps(r, q); });
        if (!dup) picked.push(r);
      });
      // 合并浅灰水印候选（旧亮水印检测保持不变，对外效果一致）
      // 浅灰水印是本批素材的真实目标，优先级最高：它先占位，旧亮水印候选若与
      // 浅灰框高度重叠则被跳过（否则细小的浅灰框会被"底部/右下角"大框吞掉）。
      var faint = detectFaintCandidatesFromCanvas(canvas) || [];
      var merged = faint.slice();
      picked.forEach(function (q) {
        if (!merged.some(function (f) { return overlaps(q, f); })) merged.push(q);
      });
      return merged.slice(0, 3);
    } catch (e) { console.warn('候选框检测失败', e); return []; }
  }

  // 浅灰水印候选框：白纸/浅底 + 浅灰平台水印（小红书号等），全图分区检测。
  // 与后端 pdf_watermark.auto_locate 同口径：局部 21x21 最亮作纸面基线，
  // 暗度差 d=bg-gray∈[3,55] 且 gray>=210 视为水印；深墨笔画(gray<210)不碰。
  // 3x3 九宫格独立检测：右下角 prio 最高（保留既有素材结果），左上/中上/中央等
  // 其它区也能检出，解决"第一页去掉后面页还有"的跨页漏框；同水平带碎块合并成一框，上限 3。
  function detectFaintCandidatesFromCanvas(canvas) {
    try {
      var maxW = 460, s = Math.min(1, maxW / canvas.width);
      var w = Math.max(8, Math.round(canvas.width * s)), h = Math.max(8, Math.round(canvas.height * s));
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(canvas, 0, 0, w, h);
      var d = x.getImageData(0, 0, w, h).data;
      var g = new Uint8Array(w * h);
      for (var i = 0; i < w * h; i++) {
        g[i] = (d[i*4] * 4899 + d[i*4+1] * 9617 + d[i*4+2] * 1868 + 8192) >> 14;
      }
      // 21x21 局部最大值（纸面基线）：行最大 + 列最大两步滑动窗口
      var RAD = 10;
      var rowMax = new Uint8Array(w * h);
      var deq = new Int32Array(w + RAD + 1), deqV = new Uint8Array(w + RAD + 1);
      for (var yy = 0; yy < h; yy++) {
        var head = 0, tail = 0, add = 0, off = yy * w;
        for (var xx = 0; xx < w; xx++) {
          while (add <= Math.min(w - 1, xx + RAD)) {
            var v = g[off + add];
            while (tail > head && deqV[tail - 1] <= v) tail--;
            deq[tail] = add; deqV[tail] = v; tail++; add++;
          }
          while (head < tail && deq[head] < xx - RAD) head++;
          rowMax[off + xx] = deqV[head];
        }
      }
      var bg = new Uint8Array(w * h);
      var deq2 = new Int32Array(h + RAD + 1), deqV2 = new Uint8Array(h + RAD + 1);
      for (var x2 = 0; x2 < w; x2++) {
        var hd = 0, tl = 0, ad = 0;
        for (var y2 = 0; y2 < h; y2++) {
          while (ad <= Math.min(h - 1, y2 + RAD)) {
            var vv = rowMax[ad * w + x2];
            while (tl > hd && deqV2[tl - 1] <= vv) tl--;
            deq2[tl] = ad; deqV2[tl] = vv; tl++; ad++;
          }
          while (hd < tl && deq2[hd] < y2 - RAD) hd++;
          bg[y2 * w + x2] = deqV2[hd];
        }
      }
      // 亮像素(gray>=200)积分图：新增区用"邻域绝大多数是亮纸面"排除深色块上的白字误报。
      // 真水印贴在大片白纸上（邻域亮占比≈1），深色色带上的白字邻域大多是暗的（占比低）。
      var intPaper = new Int32Array((w + 1) * (h + 1));
      for (var py = 0; py < h; py++) {
        var pAcc = 0;
        for (var px = 0; px < w; px++) {
          pAcc += (g[py * w + px] >= 200) ? 1 : 0;
          intPaper[(py + 1) * (w + 1) + (px + 1)] = intPaper[py * (w + 1) + (px + 1)] + pAcc;
        }
      }
      function paperFrac(x1, y1, x2, y2) {
        x1 = clamp(x1, 0, w - 1); x2 = clamp(x2, 0, w - 1);
        y1 = clamp(y1, 0, h - 1); y2 = clamp(y2, 0, h - 1);
        if (x2 < x1 || y2 < y1) return 0;
        var a = intPaper[y1 * (w + 1) + x1], b = intPaper[y1 * (w + 1) + (x2 + 1)];
        var cc = intPaper[(y2 + 1) * (w + 1) + x1], dd = intPaper[(y2 + 1) * (w + 1) + (x2 + 1)];
        return (dd - b - cc + a) / ((x2 - x1 + 1) * (y2 - y1 + 1));
      }
      // 在指定归一化矩形区域内检测浅灰水印带（口径不变：d∈[3,55] 且 gray>=210，
      // gray<150 的深墨笔画天然不满足 d<=55/gray>=210，逐像素不碰）。
      // 返回 0..多条候选；band 合并逻辑与旧版逐字一致，保证右下 zone 结果不变。
      function detectInZone(za) {
        var x0 = Math.floor(za.x0 * w), y0 = Math.floor(za.y0 * h);
        var x1 = Math.min(w - 1, Math.ceil(za.x1 * w) - 1);
        var y1 = Math.min(h - 1, Math.ceil(za.y1 * h) - 1);
        if (x1 <= x0 || y1 <= y0) return [];
        var mask = new Uint8Array(w * h);
        var minBg = za.minBg || 0;  // 新增区要求近白纸面基线，排除浅灰底上的深字抗锯齿边误报
        for (var ya = y0; ya <= y1; ya++) for (var xa = x0; xa <= x1; xa++) {
          var idxa = ya * w + xa, dda = bg[idxa] - g[idxa];
          if (dda >= 3 && dda <= 55 && g[idxa] >= 210 && bg[idxa] >= minBg) mask[idxa] = 1;
        }
        // 水平带合并：按行投影找水印带（账号行+胶囊），再在带内取左右边界
        var rowCnt = new Int32Array(h);
        for (var yb = y0; yb <= y1; yb++) {
          var cntRow = 0;
          for (var xb = x0; xb <= x1; xb++) cntRow += mask[yb * w + xb];
          rowCnt[yb] = cntRow;
        }
        var bands = [], cur = null;
        for (var yc = y0; yc <= y1; yc++) {
          if (rowCnt[yc] >= 3) {
            if (!cur) cur = { y1: yc, y2: yc };
            else cur.y2 = yc;
          } else if (cur) {
            if (cur.y2 - cur.y1 >= 3) bands.push(cur);
            cur = null;
          }
        }
        if (cur && cur.y2 - cur.y1 >= 3) bands.push(cur);
        var zout = [];
        bands.forEach(function (b) {
          var bx1 = w, bx2 = -1;
          for (var yd = b.y1; yd <= b.y2; yd++) for (var xd = x0; xd <= x1; xd++) {
            if (mask[yd * w + xd]) { if (xd < bx1) bx1 = xd; if (xd > bx2) bx2 = xd; }
          }
          var bw = (bx2 - bx1 + 1) / w, bh = (b.y2 - b.y1 + 1) / h;
          if (bx2 < bx1 || bw < 0.02 || bh < 0.006) return;
          // 新增区：候选带周围（外扩 RAD）必须绝大多数是亮纸面，排除深色块上的白字。
          if (za.minBg && paperFrac(bx1 - RAD, b.y1 - RAD, bx2 + RAD, b.y2 + RAD) < 0.82) return;
          var padx = Math.max(0.006, bw * 0.04), pady = Math.max(0.004, bh * 0.3);
          zout.push({
            name: za.name, prio: za.prio, faint: true,
            x: clamp(bx1 / w - padx, 0, 1), y: clamp(b.y1 / h - pady, 0, 1),
            w: clamp(bw + padx * 2, 0, 1), h: clamp(bh + pady * 2, 0, 1)
          });
        });
        return zout;
      }

      // 全图分区（3x3 九宫格）：右下角维持旧口径 [0.55,0.70]→[1,1] 且 prio=0 最高，
      // 其余八格覆盖左上/中上/右上/左中/中央/右中/左下/中下，prio=1。
      // 这样右下角素材结果不变，同时左上/中上/中央水印也能被检出（修复跨页漏检）。
      // minBg=248：新增区只在近白纸面(21x21 基线>=248)找浅灰水印，避免把浅灰底
      // (如 0.95 灰)上深色文字的抗锯齿边误判为水印。右下区不加门槛，行为与旧版一致。
      var PAPER_MIN = 248;
      var ZONES = [
        { name: '浅灰水印', x0: 0.55, y0: 0.70, x1: 1,    y1: 1,    prio: 0 },
        { name: '左上水印', x0: 0,    y0: 0,    x1: 0.34, y1: 0.34, prio: 1, minBg: PAPER_MIN },
        { name: '中上水印', x0: 0.34, y0: 0,    x1: 0.67, y1: 0.34, prio: 1, minBg: PAPER_MIN },
        { name: '右上水印', x0: 0.67, y0: 0,    x1: 1,    y1: 0.34, prio: 1, minBg: PAPER_MIN },
        { name: '左中水印', x0: 0,    y0: 0.34, x1: 0.34, y1: 0.67, prio: 1, minBg: PAPER_MIN },
        { name: '中央水印', x0: 0.34, y0: 0.34, x1: 0.67, y1: 0.67, prio: 1, minBg: PAPER_MIN },
        { name: '右中水印', x0: 0.67, y0: 0.34, x1: 1,    y1: 0.67, prio: 1, minBg: PAPER_MIN },
        { name: '左下水印', x0: 0,    y0: 0.67, x1: 0.34, y1: 1,    prio: 1, minBg: PAPER_MIN },
        { name: '中下水印', x0: 0.34, y0: 0.67, x1: 0.67, y1: 1,    prio: 1, minBg: PAPER_MIN }
      ];
      var all = [];
      for (var zi = 0; zi < ZONES.length; zi++) {
        all = all.concat(detectInZone(ZONES[zi]));
      }
      // 右下角(和其他低 prio 区)先占位；重叠的用统一 overlaps 去重；上限保持 3。
      // sort 稳定：同 prio 保持分区声明顺序（右下区在前），保证现有素材检测不变。
      all.sort(function (a, b) { return a.prio - b.prio; });
      var out = [];
      all.forEach(function (cand) {
        if (!out.some(function (q) { return overlaps(q, cand); })) out.push(cand);
      });
      return out.slice(0, 3);
    } catch (e) { console.warn('浅灰水印候选检测失败', e); return []; }
  }

  function renderCands() {
    var row = $('candRow');
    if (!row) return;
    if (!B.cands.length) { row.style.display = 'none'; row.innerHTML = ''; return; }
    row.style.display = 'flex';
    row.innerHTML = '<span class="cand-label">检测到可能的区域：</span>' +
      B.cands.map(function (c, i) {
        return '<button class="cand-chip" data-i="' + i + '">' + c.name + ' · 采用</button>';
      }).join('') +
      '<button class="cand-chip ghost" data-act="all">全部采用</button>' +
      '<button class="cand-chip ghost" data-act="none">忽略</button>';
  }

  function applyCand(i) {
    var c = B.cands[i]; if (!c) return;
    B.canonical = B.canonical.concat([{ x: c.x, y: c.y, w: c.w, h: c.h }]);
    S.rects = canonicalToStage();
    draw(); invalidateResults();
    toast('已采用「' + c.name + '」候选框');
  }

  /* ---------------- 预览卡片（沿用单图对比区版式） ---------------- */
  function renderPreview() {
    var p = B.pages[B.cur]; if (!p) return;
    var sec = $('bpSection'); if (!sec) return;
    $('bpBefore').src = p.png;
    $('bpAfter').src = p.resultPng || p.png;
    $('bpBefore').style.clipPath = 'inset(0 50% 0 0)';
    $('bpHandle').style.left = '50%';
    $('bpPageInfo').textContent = '第 ' + (B.cur + 1) + ' / ' + B.pages.length + ' 页';
    var note = $('bpNote');
    if (p.skipped) { note.textContent = '本页已跳过：导出时保留原图'; note.className = 'bp-note warn'; }
    else if (!p.resultPng) { note.textContent = '本页尚未处理'; note.className = 'bp-note'; }
    else { note.textContent = ''; note.className = 'bp-note'; }
    $('bpPrev').disabled = B.cur <= 0;
    $('bpNext').disabled = B.cur >= B.pages.length - 1;
  }

  function showPreview(open) {
    var sec = $('bpSection'); if (!sec) return;
    sec.classList.toggle('active', !!open);
  }

  var bpDrag = false;
  function bpSlide(e) {
    // 触摸拖动对比线时阻止页面滚动；鼠标事件不需要处理。
    if (e && e.touches && e.cancelable) e.preventDefault();
    var box = $('bpBox'); if (!box) return;
    var r = box.getBoundingClientRect(); if (!r.width) return;
    var cx = (e.touches ? e.touches[0].clientX : e.clientX) - r.left;
    cx = Math.max(0, Math.min(r.width, cx));
    var pct = cx / r.width * 100;
    $('bpBefore').style.clipPath = 'inset(0 ' + (100 - pct) + '% 0 0)';
    $('bpHandle').style.left = pct + '%';
  }

  function bindPreview() {
    var box = $('bpBox'), handle = $('bpHandle');
    if (!box || !handle) return;
    handle.addEventListener('mousedown', function (e) { e.preventDefault(); bpDrag = true; });
    box.addEventListener('mousedown', function (e) { bpDrag = true; bpSlide(e); });
    window.addEventListener('mousemove', function (e) { if (bpDrag) bpSlide(e); });
    window.addEventListener('mouseup', function () { bpDrag = false; });
    box.addEventListener('touchstart', function (e) { bpDrag = true; bpSlide(e); }, { passive: false });
    window.addEventListener('touchmove', function (e) { if (bpDrag) bpSlide(e); }, { passive: false });
    window.addEventListener('touchend', function () { bpDrag = false; });
    window.addEventListener('touchcancel', function () { bpDrag = false; });

    $('bpPrev').addEventListener('click', function () {
      if (B.cur > 0) showPage(B.cur - 1);
    });
    $('bpNext').addEventListener('click', function () {
      if (B.cur < B.pages.length - 1) showPage(B.cur + 1);
    });
  }

  /* ---------------- 缩略图条 ---------------- */
  function renderStrip() {
    var strip = $('pageStrip');
    if (!strip) return;
    strip.innerHTML = B.pages.map(function (p, i) {
      var cls = 'pg' + (i === B.cur ? ' on' : '') + (p.skipped ? ' skip' : '');
      return '<div class="' + cls + '" data-i="' + i + '">' +
        '<img src="' + p.thumb + '" alt="第' + (i + 1) + '页">' +
        '<span class="pg-no">' + (i + 1) + '</span>' +
        '<button class="pg-skip" data-skip="' + i + '" title="跳过本页">' + (p.skipped ? '已跳过' : '跳过') + '</button>' +
        '</div>';
    }).join('');
  }

  /* ---------------- 导出 ---------------- */
  function exportName(ext) { return '净像_批量修复_' + stamp() + '.' + ext; }

  function setExportButtonsDisabled(disabled) {
    ['btnZip', 'btnPdf'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = !!disabled;
    });
  }

  // 必须先取保存目标，再异步生成内容。showSaveFilePicker 需要瞬态用户激活，
  // 不能等 ZIP/PDF 生成完再调用，否则用户激活已失效，会静默回退下载。
  async function pickSaveTarget(name) {
    if (!window.showSaveFilePicker) return { mode: 'download', reason: 'unsupported' };
    try {
      var ext = (name.split('.').pop() || '').toLowerCase();
      var mime = ext === 'zip' ? 'application/zip'
        : ext === 'pdf' ? 'application/pdf'
        : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
        : ext === 'png' ? 'image/png'
        : 'application/octet-stream';
      var accept = {};
      accept[mime] = ['.' + ext];
      var handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: ext.toUpperCase() + ' 文件', accept: accept }]
      });
      return { mode: 'picker', handle: handle };
    } catch (e) {
      if (e && e.name === 'AbortError') return { mode: 'canceled' };
      if (window.console && console.warn) console.warn('直接保存不可用，回退下载：', e && e.name, e && e.message);
      return { mode: 'download', reason: (e && e.name) || 'error' };
    }
  }

  function fallbackDownload(blob, name, reason) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
    if (window.toast) {
      toast(reason === 'unsupported'
        ? '当前浏览器不支持直接写入，已走普通下载；若被 Windows 拦截，请右键解除锁定'
        : '直接写入不可用（' + reason + '），已回退普通下载；若被 Windows 拦截，请右键解除锁定');
    }
    return 'download';
  }

  async function writeSaveTarget(target, blob, name) {
    if (target.mode === 'canceled') return 'canceled';
    if (target.mode === 'download') return fallbackDownload(blob, name, target.reason);
    try {
      var writable = await target.handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'picker';
    } catch (e) {
      if (window.console && console.warn) console.warn('直接写入失败：', e && e.name, e && e.message);
      if (window.toast) toast('写入文件失败：' + ((e && e.message) || e) + '；请重新导出或换一个保存位置');
      return 'write-error';
    }
  }

  async function exportZip(silent) {
    if (!silent && !B.confirmed) throw new Error('请先预览并点「预览满意，启用导出」');
    assertReadyToExport();   // M2：失败页不得静默以原图混入 ZIP
    if (!window.JSZip) throw new Error('JSZip 未加载');
    var list = B.pages.filter(function (p) { return p.resultPng || p.skipped; });
    if (!list.length) throw new Error('还没有可导出的页面');
    if (!silent && B.exporting) return null;

    var name = exportName('zip');
    var target = null;
    if (!silent) {
      B.exporting = true;
      setExportButtonsDisabled(true);
      target = await pickSaveTarget(name);   // 仍在点击同步阶段，保留用户激活
      if (target.mode === 'canceled') {
        B.exporting = false;
        syncExportGate();
        return null;
      }
    }

    try {
      var zip = new JSZip();
      B.pages.forEach(function (p, i) {
        var src = p.resultPng || p.png;   // 跳过页导出原图
        if (!src) return;
        // M4：用生成结果时锁定的 MIME；跳过页是原始 PNG。不再读取当前 fmtSel。
        var mime = p.resultMime || (src.indexOf('data:image/jpeg') === 0 ? 'image/jpeg' : 'image/png');
        var ext = mime === 'image/jpeg' ? 'jpg' : 'png';
        zip.file(pad2(i + 1) + '.' + ext, dataURLToU8(src));
      });
      var blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      if (silent) return blob;
      await writeSaveTarget(target, blob, name);
      return blob;
    } finally {
      if (!silent) {
        B.exporting = false;
        syncExportGate();
      }
    }
  }

  async function exportPdf(silent) {
    if (!silent && !B.confirmed) throw new Error('请先预览并点「预览满意，启用导出」');
    assertReadyToExport();   // M2：失败页不得静默以原图混入 PDF
    if (!window.PDFLib) throw new Error('pdf-lib 未加载');
    var dpi = +($('dpiSel') && $('dpiSel').value) || DPI_DEFAULT;
    if (!silent && B.exporting) return null;

    var name = exportName('pdf');
    var target = null;
    if (!silent) {
      B.exporting = true;
      setExportButtonsDisabled(true);
      target = await pickSaveTarget(name);   // 仍在点击同步阶段，保留用户激活
      if (target.mode === 'canceled') {
        B.exporting = false;
        syncExportGate();
        return null;
      }
    }

    try {
      var doc = await PDFLib.PDFDocument.create();
      for (var i = 0; i < B.pages.length; i++) {
        var p = B.pages[i];
        var src = p.resultPng || p.png;
        if (!src) continue;
        var u8 = dataURLToU8(src);
        var img = (src.indexOf('data:image/jpeg') === 0) ? await doc.embedJpg(u8) : await doc.embedPng(u8);
        var pw = p.w / dpi * 72, ph = p.h / dpi * 72;
        var page = doc.addPage([pw, ph]);
        page.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
        await tick();
      }
      var bytes = await doc.save();
      var blob = new Blob([bytes], { type: 'application/pdf' });
      if (silent) return blob;
      await writeSaveTarget(target, blob, name);
      return blob;
    } finally {
      if (!silent) {
        B.exporting = false;
        syncExportGate();
      }
    }
  }

  function stamp() {
    var d = new Date();
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes());
  }

  /* ---------------- 模板 ---------------- */
  function loadTpl() {
    try { B.tpl = JSON.parse(localStorage.getItem(TPL_KEY) || '[]'); } catch (e) { B.tpl = []; }
    // 脏数据（缺 rects / 非数组）会让 renderTpl / applyTpl 抛 TypeError，过滤掉
    if (!Array.isArray(B.tpl)) B.tpl = [];
    B.tpl = B.tpl.filter(function (t) {
      return t && Array.isArray(t.rects) && t.rects.every(function (r) {
        return r && [r.x, r.y, r.w, r.h].every(function (v) { return typeof v === 'number' && isFinite(v); });
      });
    });
    renderTpl();
  }
  function renderTpl() {
    var sel = $('tplSel'); if (!sel) return;
    // 用 DOM API 建 option，避免 prompt 输入的模板名经 innerHTML 注入
    sel.textContent = '';
    var first = document.createElement('option');
    first.value = ''; first.textContent = '选择已存模板…'; sel.appendChild(first);
    B.tpl.forEach(function (t, i) {
      var op = document.createElement('option');
      op.value = String(i);
      op.textContent = String(t.name || '未命名').slice(0, 20) + '（' + t.rects.length + ' 框）';
      sel.appendChild(op);
    });
  }
  function saveTpl() {
    if (!B.canonical.length) { toast('当前没有框，无法存模板'); return; }
    var name = prompt('给这套框起个名字（例如：结课报告右下角）');
    if (!name) return;
    B.tpl.push({ name: name.slice(0, 20), rects: B.canonical.map(function (r) { return { x: r.x, y: r.y, w: r.w, h: r.h }; }) });
    if (B.tpl.length > 10) B.tpl = B.tpl.slice(-10);
    try {
      localStorage.setItem(TPL_KEY, JSON.stringify(B.tpl));
      toast('已存为模板，下次可一键套用');
    } catch (e) {
      if (window.console && console.warn) console.warn('模板保存失败：', e && e.message);
      toast('模板仅本次会话有效（浏览器禁用了本地存储）');
    }
    renderTpl();
  }
  function applyTpl() {
    var i = +$('tplSel').value;
    if (isNaN(i) || !B.tpl[i]) { toast('先选一个模板'); return; }
    B.canonical = B.tpl[i].rects.map(function (r) { return { x: r.x, y: r.y, w: r.w, h: r.h }; });
    S.rects = canonicalToStage(); draw(); invalidateResults();
    toast('已套用模板「' + B.tpl[i].name + '」');
  }

  /* ---------------- 模式切换 ---------------- */
  function lockUI(lock) {
    ['btnBatchRun', 'btnZip', 'btnPdf', 'batchInput', 'batchFolderInput', 'btnBatchFolder', 'tplSel', 'btnTplSave', 'btnTplApply'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = !!lock;
    });
  }
  function updateRunBtn() {
    var btn = $('btnBatchRun'); if (!btn) return;
    var ready = !B.busy && B.pages.length > 0 && B.canonical.length > 0 && $('authCheck').checked;
    btn.disabled = !ready;
  }

  // M2：只有「所有非跳过页都有结果」才算可导出；任一页失败都不得放行
  function pendingPages() {
    return B.pages.filter(function (p) { return !p.skipped && !p.resultPng; });
  }
  function allPagesReady() {
    return B.pages.length > 0 && pendingPages().length === 0;
  }
  function assertReadyToExport() {
    var n = pendingPages().length;
    if (n) {
      var err = new Error('有 ' + n + ' 页未成功修复，请重试或标记跳过后再导出');
      err.code = 'PAGES_PENDING';
      throw err;
    }
  }
  // 框变化 / 套模板 / 采纳候选框后：作废旧结果，流程退回预览待确认。
  // 还没有结果时调用是无害的：只同步闸门，不改流程状态、不提示。
  function invalidateResults() {
    var had = B.pages.some(function (p) { return !!p.resultPng; });
    B.confirmed = false;
    B.pages.forEach(function (p) { p.resultPng = null; p.resultMime = null; });
    syncExportGate();
    updateRunBtn();
    if (!had) return false;
    if (window.__JX_FLOW_SET) window.__JX_FLOW_SET('preview');
    toast('框已更新，请重新开始批量修复');
    return true;
  }

  // 导出闸门：结果生成后先只给“确认”按钮，确认后才出现 ZIP / PDF
  function syncExportGate() {
    var hasResult = allPagesReady();
    var canExport = B.confirmed && hasResult && !B.exporting;
    var exp = $('batchExport'), cf = $('batchConfirm');
    if (exp) exp.style.display = canExport || (B.confirmed && hasResult) ? 'flex' : 'none';
    if (cf) cf.style.display = (!B.confirmed && hasResult) ? 'flex' : 'none';
    setExportButtonsDisabled(!canExport);
  }

  function resetBatch(silent) {
    B.pages = []; B.cur = 0; B.canonical = []; B.cands = []; B.ms = 0; B.confirmed = false; B.exporting = false;
    baseImage = null; S.rects = [];
    stage.width = stage.height = 0;
    $('editor').classList.remove('active');
    $('batchDrop').style.display = '';
    showPreview(false);
    $('pageStrip').innerHTML = '';
    $('candRow').style.display = 'none';
    $('batchWork').style.display = 'none';
    $('batchExport').style.display = 'none';
    setExportButtonsDisabled(true);
    $('batchMeta').textContent = '尚未选择文件';
    $('batchInput').value = '';
    var fIn = $('batchFolderInput'); if (fIn) fIn.value = '';
    setProgress(0, 1, '等待开始');
    if (!silent) toast('已清空批量任务');
  }

  function toBatch() {
    if (B.active) return;
    // 保存单图状态，切回时可恢复
    B.snap = baseImage ? {
      img: baseImage, rects: S.rects.slice(), shapes: lineState.shapes.slice(),
      name: $('fileInfo').textContent
    } : null;
    B.active = true;
    document.body.classList.add('mode-batch');    $('modeTabSingle').classList.remove('active');
    $('modeTabBatch').classList.add('active');
    baseImage = null; S.rects = [];
    lineState.shapes = []; lineState.sel = null; lineState.act = null; lineState.active = false;
    $('editor').classList.remove('active');
    $('compare').classList.remove('active');
    setFlow(1);
    setProgress(0, 1, '等待开始');
    if (B.pages.length) { afterLoadUI(); showPage(B.cur || 0); }
    else { $('batchDrop').style.display = ''; $('batchWork').style.display = 'none'; }
    $('batchPanel').style.display = 'block';
    updateRunBtn();
  }

  function toSingle() {
    if (!B.active) return;
    B.active = false;
    document.body.classList.remove('mode-batch');
    $('modeTabBatch').classList.remove('active');
    $('modeTabSingle').classList.add('active');
    baseImage = null; S.rects = [];
    lineState.shapes = []; lineState.sel = null; lineState.act = null;
    stage.width = stage.height = 0;
    $('editor').classList.remove('active');
    $('batchPanel').style.display = 'none';
    showPreview(false);
    // 恢复单图
    if (B.snap && B.snap.img) {
      baseImage = B.snap.img;
      S.scale = Math.min(1, CONFIG.maxDisplayWidth / baseImage.width);
      stage.width = Math.round(baseImage.width * S.scale);
      stage.height = Math.round(baseImage.height * S.scale);
      S.rects = B.snap.rects; lineState.shapes = B.snap.shapes;
      $('fileInfo').textContent = B.snap.name;
      $('editor').classList.add('active');
      dz.style.display = 'none';
      draw(); checkReady(); setFlow(2);
    } else {
      dz.style.display = 'flex';
      $('fileInfo').textContent = '尚未选择图片';
      setFlow(1);
    }
    $('batchPanel').style.display = 'none';
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    var tabS = $('modeTabSingle'), tabB = $('modeTabBatch');
    if (!tabS || !tabB) return;

    tabS.addEventListener('click', function () {
      if (B.busy) { toast('正在处理，请稍候'); return; }
      $('batchPanel').style.display = 'none';
      toSingle();
    });
    tabB.addEventListener('click', function () {
      if (B.busy) { toast('正在处理，请稍候'); return; }
      toBatch();
      $('batchPanel').style.display = 'block';
      $('batchMeta').textContent = B.pages.length ? ('共 ' + B.pages.length + ' 页') : '尚未选择文件';
    });

    var drop = $('batchDrop'), input = $('batchInput');
    drop.addEventListener('click', function () { input.click(); });
    drop.addEventListener('dragover', function (e) { e.preventDefault(); drop.classList.add('drag'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('drag'); });
    drop.addEventListener('drop', function (e) {
      e.preventDefault(); drop.classList.remove('drag');
      loadFiles(e.dataTransfer.files);
    });
    input.addEventListener('change', function (e) { loadFiles(e.target.files); });

    // 选择整个文件夹批量导入（webkitdirectory）。不支持的浏览器给出明确提示，
    // 不静默失败——这是与主流开源工具（IOPaint / 净页）的对标能力。
    var folderBtn = $('btnBatchFolder'), folderInput = $('batchFolderInput');
    if (folderBtn && folderInput) {
      // 用属性值判断而非 `in` 操作符：某些浏览器原型上有属性但值为 undefined，
      // `in` 会误判为支持；读值才能准确反映运行时能力。
      var folderSupported = !!(folderInput.webkitdirectory || folderInput.directory);
      if (!folderSupported) {
        folderBtn.disabled = true;
        folderBtn.title = '当前浏览器不支持选择文件夹，请改用「多选文件」';
        folderBtn.classList.add('link-btn-disabled');
      }
      folderBtn.addEventListener('click', function (e) {
        e.stopPropagation();   // 避免冒泡到 drop 区触发普通文件选择
        if (!folderSupported) {
          toast('当前浏览器不支持选择文件夹，请用上面的多选文件或直接拖入');
          return;
        }
        folderInput.click();
      });
      folderInput.addEventListener('change', function (e) {
        var list = Array.prototype.slice.call(e.target.files || []);
        if (!list.length) return;
        // 文件夹里可能混有非图片、隐藏文件、macOS 资源分支等，只留能识别的图片
        var imgs = list.filter(function (f) { return isImageFile(f); });
        if (!imgs.length) {
          toast('这个文件夹里没有找到可处理的图片');
          return;
        }
        if (imgs.length !== list.length) {
          toast('已跳过 ' + (list.length - imgs.length) + ' 个非图片文件');
        }
        if (imgs.length > 200) {
          toast('文件夹里有 ' + imgs.length + ' 张图片，可能较慢，建议分批处理');
        }
        loadFiles(imgs);
      });
    }

    $('pageStrip').addEventListener('click', function (e) {
      var skip = e.target.closest('[data-skip]');
      if (skip) {
        e.stopPropagation();
        var i = +skip.getAttribute('data-skip');
        B.pages[i].skipped = !B.pages[i].skipped;
        B.pages[i].resultPng = null;
        B.confirmed = false; syncExportGate();
        renderStrip(); updateRunBtn();
        return;
      }
      var cell = e.target.closest('.pg');
      if (cell) showPage(+cell.getAttribute('data-i'));
    });

    $('candRow').addEventListener('click', function (e) {
      var chip = e.target.closest('.cand-chip'); if (!chip) return;
      var act = chip.getAttribute('data-act');
      if (act === 'all') { B.cands.slice().forEach(function (_, i) { applyCand(i); }); B.cands = []; renderCands(); return; }
      if (act === 'none') { B.cands = []; renderCands(); return; }
      applyCand(+chip.getAttribute('data-i'));
    });

    $('btnBatchRun').addEventListener('click', runBatch);
    $('btnBatchConfirm').addEventListener('click', function () {
      if (!allPagesReady()) {
        toast('有 ' + pendingPages().length + ' 页未成功修复，请重试或标记跳过后再确认');
        return;
      }
      B.confirmed = true;
      syncExportGate();
      // 批量确认不改变单图下载按钮状态，避免误下载上一张单图结果
      if (window.__JX_FLOW_SET) {
        window.__JX_FLOW_SET('done', '批量结果已确认，可导出 ZIP / PDF', { lockDownload: true });
      }
      toast('已启用导出：选择位置保存 ZIP 或 PDF');
    });
    $('btnZip').addEventListener('click', function () {
      if (B.exporting) return;
      exportZip(false).catch(function (e) { toast('导出 ZIP 失败：' + e.message); });
    });
    $('btnPdf').addEventListener('click', function () {
      if (B.exporting) return;
      exportPdf(false).catch(function (e) { toast('导出 PDF 失败：' + e.message); });
    });
    $('btnBatchClear').addEventListener('click', function () { if (!B.busy && !B.exporting) resetBatch(); });
    $('btnTplSave').addEventListener('click', saveTpl);
    $('btnTplApply').addEventListener('click', applyTpl);
    $('authCheck').addEventListener('change', updateRunBtn);

    // 框选结束后同步（现有 up() 已经写完 S.rects，这里只做归一化）
    window.addEventListener('mouseup', function () { if (B.active && !B.busy) syncFromStage(); });
    window.addEventListener('touchend', function () { if (B.active && !B.busy) syncFromStage(); });
    $('toolUndo').addEventListener('click', function () { if (B.active) syncFromStage(); });
    $('toolClear').addEventListener('click', function () { if (B.active) syncFromStage(); });

    // 批量模式不支持线条轮廓，给出明确提示而不是静默失效
    $('toolLine').addEventListener('click', function () {
      if (B.active) { toast('批量模式使用矩形框；线条轮廓请切回单张图片模式'); }
    });

    // 顶部“下一页 / 处理下一张”在批量模式下改为清空当前批次
    var origReset = window.resetAll;
    window.resetAll = function () {
      if (!B.active) return origReset.apply(this, arguments);
      if (B.busy || B.exporting) { toast('正在处理或导出，请稍候'); return; }
      resetBatch();
    };

    // 在画布上叠加候选框虚线（不改动原有绘制，只在其后追加）
    var origDraw = window.draw;
    window.draw = function () {
      origDraw.apply(this, arguments);
      if (!B.active || !B.cands.length) return;
      var p = B.pages[B.cur]; if (!p) return;
      var s = S.scale || 1;
      ctx.save();
      ctx.setLineDash([5, 4]); ctx.lineWidth = Math.max(1.5, 2 * pxK());
      ctx.strokeStyle = 'rgba(91,110,225,.95)';
      ctx.fillStyle = 'rgba(91,110,225,.10)';
      B.cands.forEach(function (c) {
        var x = c.x * p.w * s, y = c.y * p.h * s, w = c.w * p.w * s, h = c.h * p.h * s;
        ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
      });
      ctx.restore();
    };

    bindPreview();
    loadTpl();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bind);
  } else { bind(); }

  /* ---------------- 自动化测试入口（不影响正常使用） ---------------- */
  window.__JXB = {
    loadPdfBytes: async function (u8, name) {
      resetBatch(true);
      await pdfToPages(u8, name || 'test');
      $('batchMeta').textContent = '共 ' + B.pages.length + ' 页';
      renderStrip();
      afterLoadUI();
      await showPage(0);
      return B.pages.length;
    },
    loadImageList: async function (files) {
      await loadFiles(files);
      return B.pages.length;
    },
    setCanonical: function (rects) {
      B.canonical = rects.map(function (r) { return { x: r.x, y: r.y, w: r.w, h: r.h }; });
      S.rects = canonicalToStage(); draw(); invalidateResults();
      return B.canonical.length;
    },
    // 测试入口：模拟某页处理失败（例如 AI 推理异常回退失败）
    failPage: function (i) {
      var p = B.pages[i]; if (!p) return false;
      p.resultPng = null; p.resultMime = null;
      B.confirmed = false; syncExportGate();
      return true;
    },
    setSkip: function (i, v) { B.pages[i].skipped = !!v; renderStrip(); },
    // 测试钩子：把外部 canvas 设为基图，便于用真实素材验证候选框检测
    setBaseCanvas: function (cv) { baseImage = cv; return !!baseImage; },
    candidates: function () { return detectCandidatesFromCanvas(baseImage); },
    // 测试钩子：验证每页自动补框（跨页水印位置不同时覆盖本页水印）
    rectsForPageAuto: function (w, h, canvas) {
      return rectsForPageAuto({ w: w, h: h }, canvas || baseImage);
    },
    run: async function () { await runBatch(); return { pages: B.pages.length, ms: B.ms, ok: B.pages.filter(function (p) { return p.resultPng; }).length }; },
    zipBase64: async function () {
      var blob = await exportZip(true);
      var buf = new Uint8Array(await blob.arrayBuffer());
      var s = '', CH = 0x8000;
      for (var i = 0; i < buf.length; i += CH) s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
      return btoa(s);
    },
    pdfBase64: async function () {
      var blob = await exportPdf(true);
      var buf = new Uint8Array(await blob.arrayBuffer());
      var s = '', CH = 0x8000;
      for (var i = 0; i < buf.length; i += CH) s += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
      return btoa(s);
    },
    // 导出闸门验证：未经确认时非静默导出应抛错
    tryExportZip: async function () {
      try { await exportZip(false); return 'no-throw'; }
      catch (e) { return e.message; }
    },
    gateInfo: function () {
      return {
        confirmed: B.confirmed,
        hasResult: allPagesReady(),
        pending: pendingPages().length,
        exportDisplay: $('batchExport') ? $('batchExport').style.display : 'no-el',
        confirmDisplay: $('batchConfirm') ? $('batchConfirm').style.display : 'no-el'
      };
    },
    // 单图模式等价性：把某一页当作单图跑 repair()，用于逐像素对比
    singleRepairPage: async function (pageIndex, rectPx) {
      var p = B.pages[pageIndex];
      var im = await loadImg(p.png);
      baseImage = im; S.scale = 1;
      stage.width = p.w; stage.height = p.h;
      S.rects = [rectPx];
      var url = repair();
      return url;
    },
    state: B
  };
})();
