/* ============================================================
   净像 · 交付流程状态机（上传 → 处理 → 预览确认 → 可下载）
   ------------------------------------------------------------
   为什么要这一层：
   用户明确要求「先预览，确认满意后才出现/启用下载按钮，且确认前不得自动
   下载或打开文件」。本模块只做三件事：
     1) 维护可见状态（等待上传 / 已上传 / 处理中 / 预览待确认 / 可下载）；
     2) 把下载按钮锁在「确认」之后，任何重新处理都会自动上锁；
     3) 提供可选的「图标替换」——去水印后在原位置贴自己的图标。
   不改任何修复算法；无图标时输出与之前逐字节一致。
   ============================================================ */
(function () {
  'use strict';
  if (window.__JX_FLOW__) return;

  var ST = window.__JX_FLOW__ = { state: 'idle', icon: null, iconOn: false, iconName: '' };

  var TEXT = {
    idle: '等待上传图片',
    ready: '图片已打开，框住水印后点「开始修复」',
    processing: '正在处理，请稍候…',
    preview: '预览中：确认满意后才可下载',
    done: '已确认，可下载成品'
  };

  function el(id) { return document.getElementById(id); }

  function set(state, msg, opts) {
    ST.state = state;
    var bar = el('stateBar');
    if (bar) bar.className = 'state-bar s-' + state;
    var t = el('stateText');
    if (t) t.textContent = msg || TEXT[state] || '';

    var dl = el('btnDownload'), cf = el('btnConfirm'), hint = el('dlHint');
    var lockDownload = !!(opts && opts.lockDownload);
    if (dl) dl.disabled = state !== 'done' || lockDownload;
    if (cf) cf.style.display = state === 'preview' ? 'inline-flex' : 'none';
    if (hint) {
      if (state === 'preview') hint.textContent = '请拖动白线对比；满意点「确认满意，启用下载」，不满意可重新修复';
      else if (state === 'done' && lockDownload) hint.textContent = '批量结果已确认：请在下方选择位置保存 ZIP 或 PDF';
      else if (state === 'done') hint.textContent = '已启用下载：点「下载修复结果」保存到本机，不会自动下载';
      else hint.textContent = '';
    }
    // 批量面板的导出闸门由批量模块自己维护，这里只同步状态灯
  }
  window.__JX_FLOW_SET = set;

  /* ---------------- 图标替换 ---------------- */
  function drawContain(cx, img, r) {
    var iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
    if (!iw || !ih || r.w <= 0 || r.h <= 0) return false;
    var k = Math.min(r.w * 0.72 / iw, r.h * 0.72 / ih, 4);   // 留边距，像角标而不是贴满整框
    var w = iw * k, h = ih * k;
    cx.save();
    cx.drawImage(img, r.x + (r.w - w) / 2, r.y + (r.h - h) / 2, w, h);
    cx.restore();
    return true;
  }

  // 供修复流程调用：rectsPx 省略时按当前画布的 S.rects 换算
  ST.stampIcon = function (cx, W, H, rectsPx) {
    if (!ST.iconOn || !ST.icon) return false;
    var rs = rectsPx;
    if (!rs) {
      var s = (typeof S !== 'undefined' && S.scale) || 1;
      rs = (S.rects || []).map(function (r) {
        return { x: r.x / s, y: r.y / s, w: r.w / s, h: r.h / s };
      });
    }
    var okAny = false;
    rs.forEach(function (r) {
      r = { x: Math.max(0, r.x), y: Math.max(0, r.y), w: Math.min(r.w, W - r.x), h: Math.min(r.h, H - r.y) };
      if (drawContain(cx, ST.icon, r)) okAny = true;
    });
    return okAny;
  };

  function setIcon(src, name) {
    var img = new Image();
    img.onload = function () {
      ST.icon = img; ST.iconOn = true; ST.iconName = name || '自定义图标';
      var pv = el('iconPreview');
      if (pv) { pv.src = src; pv.style.display = 'block'; }
      var d = el('iconDesc');
      if (d) d.textContent = '已启用「' + ST.iconName + '」：会贴在框内居中位置；重新修复即可看到效果。';
      toast('已启用图标替换，点「开始修复」查看效果');
      if (ST.state === 'done') set('preview');
    };
    img.onerror = function () { toast('图标读取失败，请换一张 PNG/JPG'); };
    img.src = src;
  }

  function clearIcon() {
    ST.icon = null; ST.iconOn = false; ST.iconName = '';
    var pv = el('iconPreview'); if (pv) { pv.style.display = 'none'; pv.src = ''; }
    var d = el('iconDesc');
    if (d) d.textContent = '去掉水印后，可在原位置放上你自己的图标（如品牌角标、课程标记）。批量模式下会按同一相对位置贴到每一页。';
    toast('已关闭图标替换');
  }

  function makeDefaultIcon() {
    var c = document.createElement('canvas'); c.width = 160; c.height = 160;
    var x = c.getContext('2d');
    var g = x.createLinearGradient(0, 0, 160, 160);
    g.addColorStop(0, '#0F9E8E'); g.addColorStop(1, '#5B6EE1');
    x.fillStyle = g; x.beginPath(); x.arc(80, 80, 74, 0, 7); x.fill();
    x.fillStyle = '#fff'; x.font = 'bold 66px "Microsoft YaHei",sans-serif';
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText('净', 80, 84);
    return c.toDataURL('image/png');
  }

  function bindIcon() {
    var input = el('iconInput'), pick = el('btnIconPick');
    if (!pick || !input) return;
    pick.addEventListener('click', function () { input.click(); });
    input.addEventListener('change', function () {
      var f = input.files && input.files[0]; if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { setIcon(fr.result, f.name.replace(/\.[^.]+$/, '')); };
      fr.readAsDataURL(f);
      input.value = '';
    });
    el('btnIconDefault').addEventListener('click', function () { setIcon(makeDefaultIcon(), '内置标记'); });
    el('btnIconClear').addEventListener('click', clearIcon);
  }

  /* ---------------- 流程闸门 ---------------- */
  function wrap() {
    var _showResult = window.showResult;
    if (typeof _showResult === 'function') {
      window.showResult = function (url) {
        // 无图标：原样显示；有图标：解码 → 在框内贴图标 → 重新编码后再显示，
        // 这样 repair() 本体逐字未改，算法等价性测试仍成立。
        if (!ST.iconOn || !ST.icon) {
          _showResult.apply(this, arguments);
          set('preview');
          return;
        }
        var self = this, args = arguments;
        var im = new Image();
        im.onload = function () {
          var c = document.createElement('canvas');
          c.width = im.naturalWidth; c.height = im.naturalHeight;
          var cx = c.getContext('2d');
          cx.drawImage(im, 0, 0);
          ST.stampIcon(cx, c.width, c.height);
          _showResult.call(self, c.toDataURL('image/png'));
          set('preview');
        };
        im.onerror = function () {
          _showResult.apply(self, args);
          set('preview');
        };
        im.src = url;
      };
    }

    var _download = window.downloadResult;
    window.downloadResult = function () {
      if (ST.state !== 'done') {
        toast('请先预览确认：满意后点「确认满意，启用下载」');
        return;
      }
      return _download.apply(this, arguments);
    };

    var _checkReady = window.checkReady;
    if (typeof _checkReady === 'function') {
      window.checkReady = function () {
        _checkReady.apply(this, arguments);
        if (ST.state === 'idle' && typeof baseImage !== 'undefined' && baseImage) set('ready');
      };
    }

    var _resetAll = window.resetAll;
    window.resetAll = function () {
      var r = _resetAll.apply(this, arguments);
      set('idle');
      return r;
    };

    var btn = el('btnProcess');
    if (btn) btn.addEventListener('click', function () { set('processing'); });

    var cf = el('btnConfirm');
    if (cf) cf.addEventListener('click', function () {
      set('done');
      toast('已启用下载，点「下载修复结果」即可保存');
    });

    // 模式切换后按当前实际情况刷新状态，避免显示过期提示
    ['modeTabSingle', 'modeTabBatch'].forEach(function (id) {
      var b = el(id); if (!b) return;
      b.addEventListener('click', function () {
        setTimeout(function () {
          var B = window.__JX_BATCH__;
          if (B && B.active) {
            if (!B.pages.length) return set('idle');
            return set(B.pages.some(function (p) { return p.resultPng; }) ? 'preview' : 'ready');
          }
          if (typeof baseImage !== 'undefined' && baseImage) set(S.resultData ? 'preview' : 'ready');
          else set('idle');
        }, 30);
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { bindIcon(); wrap(); });
  } else { bindIcon(); wrap(); }

  // 仅供自动化测试调用，不影响正常使用
  ST.__testSetIcon = setIcon;
  ST.__testClearIcon = clearIcon;
  ST.__testDefaultIcon = function () { setIcon(makeDefaultIcon(), '内置标记'); };
})();
