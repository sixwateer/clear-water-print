/* ============================================================
   净像 · LaMa AI 修复引擎（可选 HQ 增强，默认关闭）
   ------------------------------------------------------------
   设计约束：
   1) 默认关闭：只有用户在「修复方式」里选了「AI 修复（LaMa）」才触发；
      在此之前绝不联网、绝不下载模型，普通功能保持零依赖双击可用。
   2) 模型（62~107MB）首次使用时从 CDN 下载 → IndexedDB 缓存
      （file:// 下 IndexedDB 不可用时降级为会话级内存缓存）。
   3) 推理放在 Web Worker 内跑 onnxruntime-web（WebGPU 优先 / WASM 兜底），
      主线程只做下载进度、tiling 拼图与「仅写回 mask」。
   4) 换模型 = 新增一个 engine 对象并 register，主流程零改动。
   5) 本文件由 build_batch.py 内联注入；不声明任何全局 const，避免与
      主脚本的 CONFIG / S / $ 等全局词法绑定冲突。
   ============================================================ */
(function () {
  'use strict';
  if (window.__JX_HQ__) return;

  var TILE = 512;
  var OVERLAP = 32;
  var CONTEXT_PAD = 64;
  var RUN_TIMEOUT_MS = 60000;
  var MIN_MODEL_BYTES = 1000000;

  // onnxruntime-web：从 webgpu 子路径加载（规避负步长 Slice off-by-one bug）
  var ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';
  var ORT_WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';

  var VARIANTS = {
    int8: { url: 'https://huggingface.co/g-ronimo/lama/resolve/main/lama_512_int8.onnx', sizeBytes: 62 * 1024 * 1024, sha256: null, backend: 'wasm', label: 'int8' },
    fp16: { url: 'https://huggingface.co/g-ronimo/lama/resolve/main/lama_512_fp16.onnx', sizeBytes: 107 * 1024 * 1024, sha256: null, backend: 'webgpu', label: 'fp16' }
  };

  /* ---------------- 引擎注册表（镜像后端 engine_registry 模式） ---------------- */
  var registry = window.__JX_ENGINES__ = {
    _map: {},
    register: function (eng) { this._map[eng.name] = eng; },
    get: function (name) { return this._map[name]; },
    list: function () { return Object.keys(this._map).map(function (k) { return this._map[k]; }, this); }
  };

  /* ---------------- 基础工具 ---------------- */
  function noop() { }
  function clamp255(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
  function reflectCoord(v, max) {
    if (max <= 1) return 0;
    while (v < 0 || v >= max) {
      if (v < 0) v = -v;
      else if (v >= max) v = 2 * (max - 1) - v;
    }
    return v;
  }
  function isMobileWebView() {
    var ua = (navigator && navigator.userAgent) || '';
    // 只在移动平台（Android/iOS 系列）判移动；桌面 QQ 浏览器 / 微信 Windows 客户端
    // UA 不含这些标识，自然放行（修复误伤桌面）。
    if (/Android|iPhone|iPad|iPod/i.test(ua)) return true;
    return false;
  }
  function isImageData(o) {
    return !!(o && o.data && o.width === o.width && o.height === o.height &&
      typeof o.width === 'number' && typeof o.height === 'number' &&
      o.data.length === o.width * o.height * 4);
  }
  function toImageData(src) {
    if (isImageData(src)) return src;
    var w = src && (src.naturalWidth || src.videoWidth || src.width);
    var h = src && (src.naturalHeight || src.videoHeight || src.height);
    if (!w || !h) throw new Error('无法读取图像尺寸');
    var c = document.createElement('canvas');
    c.width = w; c.height = h;
    var x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(src, 0, 0);
    return x.getImageData(0, 0, w, h);
  }
  function imageDataToDataURL(imgData) {
    var c = document.createElement('canvas');
    c.width = imgData.width; c.height = imgData.height;
    c.getContext('2d').putImageData(imgData, 0, 0);
    return c.toDataURL('image/png');
  }

  /* ---------------- SHA-256（Integrity 校验，可降级） ---------------- */
  function sha256Hex(buf) {
    try {
      if (!(typeof crypto !== 'undefined' && crypto && crypto.subtle)) return Promise.resolve('');
      return crypto.subtle.digest('SHA-256', buf).then(function (d) {
        var bytes = new Uint8Array(d), s = '';
        for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        return s;
      });
    } catch (e) { return Promise.resolve(''); }
  }

  /* ---------------- IndexedDB 缓存（try/catch 降级为内存缓存） ---------------- */
  var MEMCACHE = {};
  var _idbPromise = null;
  function idbOpen() {
    if (_idbPromise) return _idbPromise;
    _idbPromise = new Promise(function (resolve, reject) {
      try {
        if (!window.indexedDB) { reject(new Error('no-idb')); return; }
        var req = window.indexedDB.open('jx_hq_cache', 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('models')) db.createObjectStore('models');
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error('idb-open-failed')); };
        req.onblocked = function () { reject(new Error('idb-blocked')); };
      } catch (e) { reject(e); }
    });
    _idbPromise.catch(function () { _idbPromise = null; });
    return _idbPromise;
  }
  function cacheDelete(url) {
    try { delete MEMCACHE[url]; } catch (e) {}
    return idbOpen().then(function (db) {
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction('models', 'readwrite');
          tx.objectStore('models').delete(url);
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
          tx.onabort = function () { resolve(); };
        } catch (e) { resolve(); }
      });
    }).catch(function () {});
  }
  function cacheGet(url) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction('models', 'readonly');
        var req = tx.objectStore('models').get(url);
        req.onsuccess = function () { resolve(req.result || null); };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function () {
      return MEMCACHE[url] ? { bytes: MEMCACHE[url], sha256: '' } : null;
    });
  }
  function cachePut(url, bytes, sha) {
    MEMCACHE[url] = bytes;
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction('models', 'readwrite');
          tx.objectStore('models').put({ url: url, sha256: sha || '', bytes: bytes, at: Date.now() });
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error); };
          tx.onabort = function () { reject(tx.error || new Error('idb-put-aborted')); };
        } catch (e) { reject(e); }
      });
    }).catch(function () {});
  }
  // 缓存自校验：命中时按预期大小容差 + 存储的 sha256 双重检查，
  // 任一不符即删除坏缓存并返回 null，让上层重新下载（修复"截断下载永久缓存"）。
  function cacheValid(rec, variant) {
    if (!rec || !rec.bytes) return Promise.resolve(false);
    var expect = variant.sizeBytes || 0;
    // R2：大小容差 12%（真实模型 62/107MB，截断响应通常明显偏小）
    if (expect && Math.abs(rec.bytes.byteLength - expect) / expect > 0.12) {
      return Promise.resolve(false);
    }
    if (!rec.sha256) return Promise.resolve(true);  // 旧缓存无 sha：至少大小合格就放行
    return sha256Hex(rec.bytes).then(function (hex) {
      return !!hex && hex === rec.sha256;
    }, function () { return true; });
  }

  /* ---------------- 模型下载（带进度） ---------------- */
  function concatChunks(chunks, totalLen) {
    var out = new Uint8Array(totalLen), off = 0;
    chunks.forEach(function (c) { out.set(new Uint8Array(c.buffer, c.byteOffset, c.byteLength), off); off += c.byteLength; });
    return out.buffer;
  }
  function finalizeModel(buf, variant) {
    if (!buf || buf.byteLength < MIN_MODEL_BYTES) return Promise.reject(new Error('模型文件异常（过小）'));
    // R2：按预期大小容差校验，拦截截断响应（仅 >1MB 的截断会污染缓存）
    var expect = variant.sizeBytes || 0;
    if (expect && Math.abs(buf.byteLength - expect) / expect > 0.12) {
      return Promise.reject(new Error('模型文件不完整（下载被截断，请重试）'));
    }
    return sha256Hex(buf).then(function (hex) {
      return cachePut(variant.url, buf, hex).then(function () { return buf; }, function () { return buf; });
    }, function () { return buf; });
  }
  var DOWNLOAD_TIMEOUT_MS = 120000;  // 单Attempt 2 分钟超时
  var DOWNLOAD_RETRIES = 2;          // 最多重试 2 次（弱网抖动一次不至于整体失败）
  function downloadModel(variant, onProgress, attempt) {
    attempt = attempt || 0;
    var url = variant.url;
    var controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, DOWNLOAD_TIMEOUT_MS) : null;
    return fetch(url, { mode: 'cors', cache: 'no-store', signal: controller ? controller.signal : undefined }).then(function (resp) {
      if (!resp.ok) throw new Error('模型下载失败：HTTP ' + resp.status);
      var total = parseInt((resp.headers && resp.headers.get('content-length')) || '', 10) || variant.sizeBytes || 0;
      if (!resp.body || typeof resp.body.getReader !== 'function') {
        return resp.arrayBuffer().then(function (buf) {
          onProgress && onProgress({ stage: 'model', phase: 'download', pct: 1, url: url });
          return finalizeModel(buf, variant);
        });
      }
      var reader = resp.body.getReader();
      var chunks = [], received = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) {
            onProgress && onProgress({ stage: 'model', phase: 'download', pct: 1, url: url });
            return finalizeModel(concatChunks(chunks, received), variant);
          }
          chunks.push(r.value);
          received += r.value.byteLength;
          onProgress && onProgress({ stage: 'model', phase: 'download', pct: total ? Math.min(0.999, received / total) : 0, url: url, received: received, total: total });
          return pump();
        });
      }
      return pump();
    }).then(function (buf) {
      if (timer) clearTimeout(timer);
      return buf;
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      // R4：网络抖动/超时时重试（指数退避），而不是让整个 AI 修复直接回退
      if (attempt < DOWNLOAD_RETRIES) {
        onProgress && onProgress({ stage: 'model', phase: 'retry', attempt: attempt + 1, url: url });
        var delay = 500 * (attempt + 1);
        return new Promise(function (res) { setTimeout(res, delay); })
          .then(function () { return downloadModel(variant, onProgress, attempt + 1); });
      }
      throw err;
    });
  }
  function fetchModelBytes(variant, onProgress) {
    return cacheGet(variant.url).then(function (rec) {
      return cacheValid(rec, variant).then(function (ok) {
        if (ok) {
          onProgress && onProgress({ stage: 'model', phase: 'cache', pct: 1, url: variant.url });
          return rec.bytes;
        }
        // 缓存损坏：删除后重新下载（R3 恢复路径）
        if (rec) return cacheDelete(variant.url).then(function () { return downloadModel(variant, onProgress); });
        return downloadModel(variant, onProgress);
      });
    });
  }

  /* ---------------- Web Worker（内联源码，Blob URL 运行） ---------------- */
  var WORKER_SRC = [
    "var ort=null,sess=null,inName='input',outName='output',backend='';",
    "self.onmessage=function(e){",
    "  var m=e.data||{};",
    "  if(m.type==='init'){",
    "    (async function(){",
    "      try{",
    "        var mod=await import(" + JSON.stringify(ORT_URL) + ");",
    "        ort=mod.default||mod;",
    "        if(ort.env&&ort.env.wasm){",
    "          ort.env.wasm.wasmPaths=" + JSON.stringify(ORT_WASM_PATH) + ";",
    "          if(!self.crossOriginIsolated){ort.env.wasm.numThreads=1;}",
    "        }",
    "        backend=m.backend;",
    "        sess=await ort.InferenceSession.create(m.bytes,{executionProviders:[m.backend]});",
    "        if(sess.inputNames&&sess.inputNames.length)inName=sess.inputNames[0];",
    "        if(sess.outputNames&&sess.outputNames.length)outName=sess.outputNames[0];",
    "        self.postMessage({type:'ready',ok:true});",
    "      }catch(err){self.postMessage({type:'ready',ok:false,error:String((err&&err.message)||err)});}",
    "    })();",
    "  }else if(m.type==='run'){",
    "    (async function(){",
    "      try{",
    "        var input=new Float32Array(m.data);",
    "        var feed={};feed[inName]=new ort.Tensor('float32',input,[1,4," + TILE + "," + TILE + "]);",
    "        var out=await sess.run(feed);",
    "        var o=out[outName];",
    "        var ab=o.data.buffer.slice(o.data.byteOffset,o.data.byteOffset+o.data.byteLength);",
    "        self.postMessage({type:'result',id:m.id,data:ab},[ab]);",
    "      }catch(err){self.postMessage({type:'result',id:m.id,error:String((err&&err.message)||err)});}",
    "    })();",
    "  }",
    "};",
    "self.postMessage({type:'boot'});"
  ].join('\n');

  function createWorkerState() {
    var blob = new Blob([WORKER_SRC], { type: 'text/javascript' });
    var url = URL.createObjectURL(blob);
    var state = { worker: new Worker(url, { type: 'module' }), pending: {}, seq: 0, _initResolve: null };
    state.worker.onmessage = function (e) {
      var m = e.data || {};
      if (m.type === 'ready') {
        var r = state._initResolve; state._initResolve = null;
        if (r) r(m);
      } else if (m.type === 'result') {
        var p = state.pending[m.id];
        if (p) { delete state.pending[m.id]; clearTimeout(p.timer); if (m.error) p.reject(new Error(m.error)); else p.resolve(new Float32Array(m.data)); }
      }
    };
    state.worker.onerror = function () {
      var keys = Object.keys(state.pending);
      keys.forEach(function (k) { var p = state.pending[k]; clearTimeout(p.timer); p.reject(new Error('推理 Worker 出错')); delete state.pending[k]; });
    };
    return state;
  }

  function initInWorker(state, bytes, backend) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(new Error('引擎初始化超时')); }, RUN_TIMEOUT_MS);
      state._initResolve = function (m) {
        clearTimeout(timer);
        if (m && m.ok) resolve(); else reject(new Error((m && m.error) || '引擎初始化失败'));
      };
      try { state.worker.postMessage({ type: 'init', backend: backend, bytes: bytes }); }
      catch (e) { clearTimeout(timer); reject(e); }
    });
  }

  function runInWorker(state, inputF32) {
    var id = ++state.seq;
    var ab = inputF32.buffer.slice(inputF32.byteOffset, inputF32.byteOffset + inputF32.byteLength);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { delete state.pending[id]; reject(new Error('推理超时')); }, RUN_TIMEOUT_MS);
      state.pending[id] = { resolve: resolve, reject: reject, timer: timer };
      try { state.worker.postMessage({ type: 'run', id: id, data: ab }, [ab]); }
      catch (e) { clearTimeout(timer); delete state.pending[id]; reject(e); }
    });
  }

  /* ---------------- tiling / 拼图（仅写回 mask 内像素） ---------------- */
  function computeRois(rects, W, H) {
    var boxes = rects.map(function (r) {
      return {
        x0: Math.max(0, r.x - CONTEXT_PAD), y0: Math.max(0, r.y - CONTEXT_PAD),
        x1: Math.min(W, r.x + r.w + CONTEXT_PAD), y1: Math.min(H, r.y + r.h + CONTEXT_PAD)
      };
    });
    var merged = [];
    boxes.forEach(function (b) {
      var hit = -1;
      for (var i = 0; i < merged.length; i++) {
        var m = merged[i];
        if (b.x0 < m.x1 && b.x1 > m.x0 && b.y0 < m.y1 && b.y1 > m.y0) { hit = i; break; }
      }
      if (hit < 0) merged.push(b);
      else {
        var m2 = merged[hit];
        m2.x0 = Math.min(m2.x0, b.x0); m2.y0 = Math.min(m2.y0, b.y0);
        m2.x1 = Math.max(m2.x1, b.x1); m2.y1 = Math.max(m2.y1, b.y1);
      }
    });
    return merged;
  }

  function tileHasMask(mask, W, H, tx, ty) {
    var x0 = Math.max(0, tx), y0 = Math.max(0, ty);
    var x1 = Math.min(W, tx + TILE), y1 = Math.min(H, ty + TILE);
    for (var j = y0; j < y1; j++) {
      var row = j * W;
      for (var i = x0; i < x1; i++) if (mask[row + i]) return true;
    }
    return false;
  }

  function buildTileInput(data, mask, W, H, tx, ty) {
    var N = TILE * TILE;
    var out = new Float32Array(4 * N);
    for (var j = 0; j < TILE; j++) {
      var sy = reflectCoord(ty + j, H);
      var srow = sy * W;
      for (var i = 0; i < TILE; i++) {
        var sx = reflectCoord(tx + i, W);
        var sp = srow + sx;
        var m = mask[sp];
        var dp = j * TILE + i;
        var r = data[sp * 4], g = data[sp * 4 + 1], b = data[sp * 4 + 2];
        if (m) { r = 0; g = 0; b = 0; }
        out[dp] = r / 255;
        out[N + dp] = g / 255;
        out[2 * N + dp] = b / 255;
        out[3 * N + dp] = m ? 1 : 0;
      }
    }
    return out;
  }

  function feather1D(d, hasBefore, hasAfter) {
    var w = 1;
    if (hasBefore) w = Math.min(w, d / OVERLAP);
    if (hasAfter) w = Math.min(w, (TILE - 1 - d) / OVERLAP);
    return Math.max(0, Math.min(1, w));
  }

  function blendTile(out, accR, accG, accB, accW, mask, W, H, tx, ty, rx0, ry0, roiW, roiH, hasLeft, hasRight, hasTop, hasBottom) {
    var N = TILE * TILE;
    for (var j = 0; j < TILE; j++) {
      var py = ty + j;
      if (py < ry0 || py >= (ry0 + roiH)) continue;
      var wy = feather1D(j, hasTop, hasBottom);
      if (wy <= 0) continue;
      var row = py * W;
      var lpBase = (py - ry0) * roiW;
      for (var i = 0; i < TILE; i++) {
        var px = tx + i;
        if (px < rx0 || px >= (rx0 + roiW)) continue;
        var sp = row + px;
        if (!mask[sp]) continue;
        var w = wy * feather1D(i, hasLeft, hasRight);
        if (w <= 0) continue;
        var lp = lpBase + (px - rx0);
        var dp = j * TILE + i;
        accR[lp] += out[dp] * w;
        accG[lp] += out[N + dp] * w;
        accB[lp] += out[2 * N + dp] * w;
        accW[lp] += w;
      }
    }
  }

  function writeBack(data, accR, accG, accB, accW, mask, W, H, rx0, ry0, roiW, roiH) {
    for (var j = 0; j < roiH; j++) {
      var py = ry0 + j, row = py * W, lpBase = j * roiW;
      for (var i = 0; i < roiW; i++) {
        var sp = row + (rx0 + i);
        if (!mask[sp]) continue;
        var lp = lpBase + i;
        var w = accW[lp];
        if (w <= 0) continue;
        data[sp * 4] = clamp255(Math.round(accR[lp] / w * 255));
        data[sp * 4 + 1] = clamp255(Math.round(accG[lp] / w * 255));
        data[sp * 4 + 2] = clamp255(Math.round(accB[lp] / w * 255));
      }
    }
  }

  /* ---------------- 引擎对象 ---------------- */
  var engine = {
    name: 'lama',
    label: 'LaMa AI 智能修复（HQ）',
    requiresModel: true,
    model: {
      variants: VARIANTS,
      url: VARIANTS.int8.url,
      sizeBytes: VARIANTS.int8.sizeBytes,
      sha256: null,
      cacheKey: 'g-ronimo/lama'
    },
    inputSpec: { kind: '4ch_packed', size: TILE, norm: { img: '0-1', mask: '0-1', hole: 'zeroed' } },
    outputSpec: { shape: [1, 3, TILE, TILE], norm: '0-1' },
    reason: '',

    _pickBackend: function () { return (navigator && navigator.gpu) ? 'webgpu' : 'wasm'; },

    available: function () {
      var reason = '';
      if (isMobileWebView()) reason = '当前环境为移动端，AI 修复仅支持桌面浏览器';
      else if (typeof Worker === 'undefined' || typeof WebAssembly === 'undefined') reason = '浏览器缺少 Web Worker / WebAssembly 支持';
      // 无 WebGPU 的桌面浏览器仍可走 int8/wasm 单线程（load() 的 webgpu→wasm 回退），
      // 不再要求 crossOriginIsolated。
      engine.reason = reason;
      return !reason;
    },
    availability: function () { var ok = engine.available(); return { ok: ok, reason: engine.reason }; },

    _ensureWorker: function () {
      if (!this._state) this._state = createWorkerState();
      return this._state;
    },

    _ensureSession: function (backend, onProgress) {
      var self = this;
      var variant = backend === 'webgpu' ? VARIANTS.fp16 : VARIANTS.int8;
      var state = self._ensureWorker();
      return fetchModelBytes(variant, onProgress).then(function (bytes) {
        return initInWorker(state, bytes, backend).then(function () {
          self._sessionBackend = backend;
          self._variant = variant;
          self._ready = true;
          return backend;
        });
      });
    },

    load: function (onProgress) {
      var self = this;
      onProgress = onProgress || noop;
      if (self._ready) return Promise.resolve(self);
      if (self._loadPromise) return self._loadPromise;
      self._loadPromise = (function () {
        var backend = self._pickBackend();
        onProgress({ stage: 'model', phase: 'start', pct: 0, backend: backend });
        return self._ensureSession(backend, onProgress).catch(function (e) {
          if (backend === 'webgpu') {
            onProgress({ stage: 'model', phase: 'fallback', pct: 0, backend: 'wasm' });
            return self._ensureSession('wasm', onProgress);
          }
          throw e;
        }).then(function () {
          onProgress({ stage: 'ready', pct: 1, backend: self._sessionBackend });
          return self;
        });
      })();
      self._loadPromise.catch(function () { self._loadPromise = null; });
      return self._loadPromise;
    },

    _run: function (inputF32) {
      var self = this;
      return runInWorker(self._state, inputF32).catch(function (err) {
        if (self._sessionBackend === 'webgpu') {
          self._ready = false;
          return self._ensureSession('wasm', noop).then(function () {
            return runInWorker(self._state, inputF32);
          });
        }
        throw err;
      });
    },

    inpaint: function (src, rectsPx) {
      var self = this;
      // 笔画级 mask 只取决于输入像素，先做预检：空 mask（深色水印）直接失败并回退，
      // 不依赖模型是否已加载（自动化测试可在无模型环境验证该分支）。
      var prep;
      try { prep = self._buildMask(src, rectsPx); }
      catch (e) { return Promise.reject(e); }
      if (!self._ready || !self._state || !self._sessionBackend) {
        var e = new Error('AI 模型尚未加载或不可用');
        e.code = 'NOT_LOADED';
        return Promise.reject(e);
      }
      return self._doInpaint(prep);
    },

    _buildMask: function (src, rectsPx) {
      var imgData = toImageData(src);
      var W = imgData.width, H = imgData.height;
      var data = imgData.data;
      var mask = new Uint8Array(W * H);
      var rects = [];
      // 笔画级 mask：只标亮笔画（灰度 > STROKE_THRESH），不做整框填充，
      // 避免把框内的前景（如人物袖子）一并重建。与后端 lama_engine.py 对齐。
      var STROKE_THRESH = 140;
      (rectsPx || []).forEach(function (r) {
        var x = Math.max(0, Math.round(r.x)), y = Math.max(0, Math.round(r.y));
        var w = Math.min(Math.round(r.w), W - x), h = Math.min(Math.round(r.h), H - y);
        if (w <= 0 || h <= 0) return;
        rects.push({ x: x, y: y, w: w, h: h });
        for (var j = y; j < y + h; j++) {
          var row = j * W;
          for (var i = x; i < x + w; i++) {
            var p = (row + i) * 4;
            var g = (data[p] + data[p + 1] + data[p + 2]) / 3;
            if (g > STROKE_THRESH) mask[row + i] = 1;
          }
        }
      });
      if (!rects.length) throw new Error('没有有效的待修复区域');
      // 3×3 膨胀：覆盖笔画抗锯齿边缘，仍限制在 rect 内
      var dilated = new Uint8Array(W * H);
      rects.forEach(function (r) {
        for (var j = r.y; j < r.y + r.h; j++) {
          var row = j * W;
          for (var i = r.x; i < r.x + r.w; i++) {
            if (!mask[row + i]) continue;
            for (var dj = -1; dj <= 1; dj++) {
              for (var di = -1; di <= 1; di++) {
                var ny = j + dj, nx = i + di;
                if (ny >= r.y && ny < r.y + r.h && nx >= r.x && nx < r.x + r.w) {
                  dilated[ny * W + nx] = 1;
                }
              }
            }
          }
        }
      });
      mask = dilated;

      // M3：深色水印（灰度 <= STROKE_THRESH）在浅底/深底上都没有亮笔画，
      // 膨胀后仍为空；此时 tiles=0，若不抛错会原样返回却提示「修复完成」。
      var masked = 0;
      for (var mi = 0; mi < mask.length; mi++) if (mask[mi]) masked++;
      if (!masked) {
        var noStroke = new Error('未检测到亮色水印笔画（深色水印请改用智能修复）');
        noStroke.code = 'NO_STROKES';
        throw noStroke;
      }
      return { imgData: imgData, rects: rects, mask: mask };
    },

    _doInpaint: async function (prep) {
      var self = this;
      var imgData = prep.imgData, rects = prep.rects, mask = prep.mask;
      var W = imgData.width, H = imgData.height;
      var data = imgData.data;
      var rois = computeRois(rects, W, H);
      var t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var tiles = 0;
      for (var k = 0; k < rois.length; k++) {
        tiles += await self._inpaintRoi(imgData, mask, rois[k]);
      }
      var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      var meta = { tiles: tiles, ms: Math.round(now - t0), backend: self._sessionBackend, variant: self._variant ? self._variant.label : '' };
      return { imageData: imgData, meta: meta };
    },

    _inpaintRoi: async function (imgData, mask, roi) {
      var self = this;
      var W = imgData.width, H = imgData.height;
      var data = imgData.data;
      var rx0 = roi.x0, ry0 = roi.y0, rx1 = roi.x1, ry1 = roi.y1;
      var roiW = rx1 - rx0, roiH = ry1 - ry0;
      var accR = new Float32Array(roiW * roiH);
      var accG = new Float32Array(roiW * roiH);
      var accB = new Float32Array(roiW * roiH);
      var accW = new Float32Array(roiW * roiH);
      var step = TILE - OVERLAP;
      var tiles = 0;
      for (var ty = ry0; ty < ry1; ty += step) {
        var hasTop = (ty - step) >= ry0;
        var hasBottom = (ty + step) < ry1;
        for (var tx = rx0; tx < rx1; tx += step) {
          var hasLeft = (tx - step) >= rx0;
          var hasRight = (tx + step) < rx1;
          if (!tileHasMask(mask, W, H, tx, ty)) continue;
          var input = buildTileInput(data, mask, W, H, tx, ty);
          var out = await self._run(input);
          blendTile(out, accR, accG, accB, accW, mask, W, H, tx, ty, rx0, ry0, roiW, roiH, hasLeft, hasRight, hasTop, hasBottom);
          tiles++;
        }
      }
      writeBack(data, accR, accG, accB, accW, mask, W, H, rx0, ry0, roiW, roiH);
      return tiles;
    }
  };

  // 测试钩子：暴露缓存校验逻辑（验证 R1/R2 损坏缓存拦截）
  engine._testCacheValid = cacheValid;
  engine._testVariants = VARIANTS;
  // R3：手动清除缓存入口（损坏缓存无法自救时，页面可调用 engine.clearModelCache()）
  engine.clearModelCache = function () {
    return cacheDelete(VARIANTS.int8.url).then(function () {
      return cacheDelete(VARIANTS.fp16.url);
    });
  };

  registry.register(engine);
  window.__JX_HQ__ = engine;

  /* ---------------- 单图接入：包装开始修复按钮 + 移动端隐藏入口 ---------------- */
  function setModeSmart() {
    if (typeof S !== 'undefined') S.mode = 'smart';
    var sel = document.getElementById('mode'); if (sel) sel.value = 'smart';
    var md = document.getElementById('modeDesc');
    if (md && typeof CONFIG !== 'undefined' && CONFIG.modeDesc) md.textContent = CONFIG.modeDesc.smart;
  }
  function setBtnText(t) { var el = document.getElementById('btnText'); if (el) el.textContent = t; }
  function renderProgress(p) {
    if (!p) return;
    if (p.stage === 'ready') { setBtnText('AI 推理中…'); return; }
    if (p.stage === 'model') {
      var pct = Math.round((p.pct || 0) * 100);
      setBtnText('下载模型 ' + pct + '%');
    }
  }
  function confirmSize() {
    if (engine._sizeConfirmed) return true;
    var backend = engine._pickBackend();
    var sizeMB = Math.round((VARIANTS[backend === 'webgpu' ? 'fp16' : 'int8'].sizeBytes) / 1048576);
    var ok = false;
    try { ok = window.confirm('AI 修复首次使用需联网下载约 ' + sizeMB + 'MB 的模型（已缓存后无需再下）。是否继续？'); }
    catch (e) { ok = false; }
    if (ok) engine._sizeConfirmed = true;
    return ok;
  }
  function runLama(orig) {
    var btn = document.getElementById('btnProcess');
    if (!engine.available()) {
      toast('AI 修复不可用（' + engine.reason + '），已回退智能修复');
      setModeSmart();
      return orig ? orig.apply(btn, arguments) : undefined;
    }
    var shapes = (typeof lineState !== 'undefined' && lineState.shapes) || [];
    if (shapes.length) {
      toast('AI 修复暂不支持线条轮廓，已回退智能修复');
      setModeSmart();
      return orig ? orig.apply(btn, arguments) : undefined;
    }
    var rects = (S.rects || []).map(function (r) {
      return { x: Math.round(r.x / S.scale), y: Math.round(r.y / S.scale), w: Math.round(r.w / S.scale), h: Math.round(r.h / S.scale) };
    }).filter(function (r) { return r.w > 2 && r.h > 2; });
    if (!rects.length) { toast('请先框选水印区域'); return; }
    if (!confirmSize()) { return; }

    S._t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    setFlow(3); btn.disabled = true; setBtnText('AI 修复中…');

    (function () {
      var done = false;
      function finish() {
        if (done) return; done = true;
        setBtnText('重新修复'); btn.disabled = false;
        setFlow(4);
        var cmp = document.getElementById('compare');
        if (cmp) { cmp.classList.add('active'); cmp.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
      }
      return engine.load(renderProgress).then(function () {
        return engine.inpaint(baseImage, rects);
      }).then(function (res) {
        showResult(imageDataToDataURL(res.imageData));
        var t = (((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - S._t0) / 1000;
        toast('AI 修复完成 · 耗时 ' + t.toFixed(1) + 's' + (res.meta && res.meta.backend ? ' · ' + res.meta.backend : ''));
      }).catch(function (err) {
        if (window.console && console.error) console.error('[lama]', err);
        toast('AI 修复失败（' + (err && err.message || err) + '），已回退智能修复');
        setModeSmart();
        if (orig) orig.apply(btn, []);
      }).then(finish, finish);
    })();
  }

  function install() {
    try {
      // 移动端隐藏 AI 修复入口
      if (isMobileWebView()) {
        var sel = document.getElementById('mode');
        if (sel) {
          var opt = sel.querySelector('option[value="lama"]');
          if (opt && opt.parentNode) opt.parentNode.removeChild(opt);
        }
      }
      // 包装开始修复按钮：mode==='lama' 走 AI 异步路径，其余保持原样
      var btn = document.getElementById('btnProcess');
      if (btn && typeof btn.onclick === 'function') {
        var orig = btn.onclick;
        btn.onclick = function () {
          if (typeof S === 'undefined' || S.mode !== 'lama') { return orig.apply(this, arguments); }
          return runLama(orig);
        };
      }
    } catch (e) {
      if (window.console && console.warn) console.warn('[lama] 安装失败', e);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', install);
  } else { install(); }
})();
