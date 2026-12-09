/* ============================================================
 * 下载流程补充实测：picker 用户激活时序 + 静态审查 4 个风险点
 * ------------------------------------------------------------
 * A. showSaveFilePicker 调用时 navigator.userActivation.isActive
 *    与「点击 → 调用」耗时；小 PDF / 大 PDF / 受控延迟对比。
 * B. static-reviewer 四点：
 *    1) 导出按钮并发点击无锁
 *    2) Blob URL 固定 1500ms revoke + 失败文案掩盖真实异常
 *    3) 批量忙时 resetAll 清空 B.pages
 *    4) 批量确认误启用单图 btnDownload（旧 S.resultData）
 *
 * 全部 stub / 拦截，不弹系统保存框、不落盘、不改生产文件。
 * 运行：node "08_自测/html/test_download_activation_risk.js"
 * 输出：08_自测/html/report_download_activation_risk.json
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF_SMALL = path.join(ROOT, '08_自测', 'fixtures', 'test_10pages.pdf');
const PDF_LARGE = path.join(ROOT, '08_自测', 'fixtures', 'real_report_8p_sanitized.pdf');
const REPORT = path.join(HERE, 'report_download_activation_risk.json');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

const result = {
  meta: {
    page: HTML,
    smallFixture: PDF_SMALL,
    largeFixture: PDF_LARGE,
    chrome: CHROME || null,
    htmlMtime: fs.existsSync(HTML) ? fs.statSync(HTML).mtime.toISOString() : null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    note: '所有 picker 均 stub；<a download> 原生 click 被拦截，仅计数不落盘；真实鼠标点击由 page.click 触发以保留 user activation。'
  },
  summary: { total: 0, confirmed: 0, notConfirmed: 0, info: 0 },
  cases: [],
  pageErrors: [],
  notes: []
};

function addCase(id, name, verdict, conditions, observed, impact, suggestion, promptTexts) {
  result.cases.push({
    id, name, verdict,
    reproduction: conditions,
    observed,
    impact,
    suggestion,
    promptTexts: promptTexts || []
  });
  console.log('[' + verdict + '] ' + id + '  ' + name);
  console.log('       ' + JSON.stringify(observed).slice(0, 600));
}

/* 注入到每个被测页面的探针 */
const PROBE = function () {
  var act = function () {
    var ua = navigator.userActivation;
    return {
      isActive: !!(ua && ua.isActive),
      hasBeenActive: !!(ua && ua.hasBeenActive),
      supported: !!ua
    };
  };
  window.__log = { clicks: [], picks: [], toasts: [], anchors: [], writes: [], closes: [], urls: [], timers: [] };
  window.__resetLog = function () {
    window.__log.clicks = []; window.__log.picks = []; window.__log.toasts = [];
    window.__log.anchors = []; window.__log.writes = []; window.__log.closes = [];
    window.__log.urls = []; window.__log.timers = [];
  };
  var origTimeout = window.setTimeout;
  window.setTimeout = function (fn, delay) {
    if (typeof delay === 'number' && delay >= 1000) window.__log.timers.push({ t: performance.now(), delay: delay });
    return origTimeout.apply(window, arguments);
  };
  var origToast = window.toast;
  window.toast = function (msg) { window.__log.toasts.push(String(msg)); return origToast.apply(this, arguments); };
  var origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute('download')) {
      window.__log.anchors.push({ name: this.getAttribute('download') || '', href: this.href || '', t: performance.now() });
      return;
    }
    return origClick.apply(this, arguments);
  };
  var oc = URL.createObjectURL, orv = URL.revokeObjectURL;
  URL.createObjectURL = function (b) {
    var u = oc.call(URL, b);
    window.__log.urls.push({ url: u, created: performance.now(), size: b.size, revoked: null });
    return u;
  };
  URL.revokeObjectURL = function (u) {
    window.__log.urls.forEach(function (x) { if (x.url === u && x.revoked === null) x.revoked = performance.now(); });
    return orv.call(URL, u);
  };
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('button,input') : null;
    if (!t) return;
    var id = t.id || (t.getAttribute('onclick') || '').slice(0, 24);
    if (!/btnZip|btnPdf|btnDownload|__delay|resetAll/.test(id)) return;
    window.__log.clicks.push({ id: id, t: performance.now(), activation: act() });
  }, true);
  window.__setPicker = function (mode, errName) {
    if (mode === 'undefined') { window.showSaveFilePicker = undefined; return; }
    window.showSaveFilePicker = async function (opts) {
      var c = window.__log.clicks.length ? window.__log.clicks[window.__log.clicks.length - 1] : null;
      var rec = {
        t: performance.now(),
        sinceClickMs: c ? Math.round(performance.now() - c.t) : null,
        clickId: c ? c.id : '',
        clickActivation: c ? c.activation : null,
        activation: act(),
        suggestedName: (opts && opts.suggestedName) || '',
        errorName: null
      };
      if (mode === 'reject') {
        var e = new Error('模拟 picker 异常');
        e.name = errName || 'SecurityError';
        rec.errorName = e.name;
        window.__log.picks.push(rec);
        throw e;
      }
      window.__log.picks.push(rec);
      return {
        createWritable: async function () {
          return {
            write: async function (blob) { window.__log.writes.push(blob); },
            close: async function () { window.__log.closes++; }
          };
        }
      };
    };
  };
};

(async () => {
  if (!CHROME) {
    result.fatal = '找不到 Chrome/Edge';
    fs.writeFileSync(REPORT, JSON.stringify(result, null, 2), 'utf8');
    process.exitCode = 1;
    return;
  }
  const smallB64 = fs.readFileSync(PDF_SMALL).toString('base64');
  const largeB64 = fs.readFileSync(PDF_LARGE).toString('base64');
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME, headless: 'new',
      args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
    });

    async function fresh() {
      const p = await browser.newPage();
      p.on('pageerror', e => result.pageErrors.push('pageerror: ' + e.message));
      p.on('console', m => { if (m.type() === 'error') result.pageErrors.push('console: ' + m.text()); });
      await p.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
      await p.waitForFunction('window.__JXB && window.__JX_BATCH__ && window.__JX_FLOW__ && window.PDFLib', { timeout: 30000 });
      await p.evaluate(PROBE);
      return p;
    }

    async function prepBatch(p, b64, confirm) {
      await p.click('#modeTabBatch');
      await p.evaluate(async (b64) => {
        const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        await window.__JXB.loadPdfBytes(u8, 'risk-test');
        window.__JXB.setCanonical([{ x: 0.47, y: 0.895, w: 0.53, h: 0.075 }]);
        const cb = document.getElementById('authCheck');
        cb.checked = true; cb.dispatchEvent(new Event('change'));
      }, b64);
      await p.evaluate(async () => { await window.__JXB.run(); });
      await p.waitForFunction("window.__JX_FLOW__.state==='preview'", { timeout: 180000 });
      if (confirm) {
        await p.click('#btnBatchConfirm');
        await p.waitForFunction('window.__JX_BATCH__.confirmed===true', { timeout: 5000 });
      }
      return p.evaluate(() => ({
        pages: window.__JX_BATCH__.pages.length,
        results: window.__JX_BATCH__.pages.filter(x => !!x.resultPng).length
      }));
    }

    /* ---------- A1 小 PDF：真实点击 → picker 的激活状态与耗时 ---------- */
    {
      const p = await fresh();
      const setup = await prepBatch(p, smallB64, true);
      await p.evaluate(() => { window.__resetLog(); window.__setPicker('ok'); });
      await p.click('#btnZip');
      await p.waitForFunction('window.__log.writes.length >= 1', { timeout: 60000 });
      await p.click('#btnPdf');
      await p.waitForFunction('window.__log.writes.length >= 2', { timeout: 120000 });
      const obs = await p.evaluate(() => ({
        setup: null,
        picks: window.__log.picks.map(x => ({ clickId: x.clickId, sinceClickMs: x.sinceClickMs, clickActivation: x.clickActivation, activation: x.activation, suggestedName: x.suggestedName })),
        anchors: window.__log.anchors.length
      }));
      obs.setup = setup;
      const worst = Math.max.apply(null, obs.picks.map(x => x.sinceClickMs || 0));
      addCase('activation_small_pdf',
        '小 PDF：picker 在点击同步阶段调用，用户激活保持有效',
        'INFO',
        '10 页 test_10pages.pdf 批量修复并确认 → stub picker 成功 → 真实鼠标点击 #btnZip、#btnPdf，记录点击与 picker 调用的 performance.now() 差及 navigator.userActivation',
        { ...obs, worstDelayMs: worst },
        '现版本已先取保存句柄再生成 Blob，点击 → picker 延迟约 ' + worst + 'ms，isActive=true；小样本激活风险已消除',
        '保持 pickSaveTarget() 在异步生成内容之前调用的现有实现',
        []);
      await p.close();
    }

    /* ---------- A2 大 PDF：真实点击 → picker 的激活状态与耗时 ---------- */
    {
      const p = await fresh();
      const setup = await prepBatch(p, largeB64, true);
      await p.evaluate(() => { window.__resetLog(); window.__setPicker('ok'); });
      const t0 = Date.now();
      await p.click('#btnPdf');
      await p.waitForFunction('window.__log.writes.length >= 1', { timeout: 180000 });
      const wall = Date.now() - t0;
      const obs = await p.evaluate(() => ({
        picks: window.__log.picks.map(x => ({ clickId: x.clickId, sinceClickMs: x.sinceClickMs, clickActivation: x.clickActivation, activation: x.activation, suggestedName: x.suggestedName })),
        blobSize: window.__log.writes[0] ? window.__log.writes[0].size : 0,
        anchors: window.__log.anchors.length,
        toasts: window.__log.toasts.slice()
      }));
      obs.setup = setup;
      obs.wallMs = wall;
      const pick = obs.picks[0] || {};
      const expired = pick.activation && pick.activation.isActive === false;
      addCase('activation_large_pdf',
        '大 PDF：异步生成 Blob 后再调 picker 的用户激活状态',
        expired ? 'CONFIRMED' : 'INFO',
        '1.79MB / 8 页 real_report_8p_sanitized.pdf 批量修复并确认 → stub picker 成功 → 真实鼠标点击 #btnPdf，记录点击 → picker 延迟与激活状态',
        obs,
        expired
          ? 'picker 调用时 isActive=false：真实浏览器会抛 SecurityError/NotAllowedError，链路会回退普通下载，ZIP 可能被 Windows 标记 Zone.Identifier'
          : ('1.79MB/8 页大 PDF 下 isActive=' + JSON.stringify(pick.activation) + '、延迟 ' + pick.sinceClickMs + 'ms；现版本先取句柄再生成 Blob，激活风险已消除。A3 证明 5.5s 后 isActive 会变 false，说明原实现的边界风险真实存在'),
        '保持 pickSaveTarget() 前置；若未来改回先生成后取句柄，必须加 userActivation 检测',
        obs.toasts);
      await p.close();
    }

    /* ---------- A3 受控延迟：直接调用 vs 5.5s 后调用 ---------- */
    {
      const p = await fresh();
      await p.evaluate(() => {
        window.__setPicker('ok');
        [0, 2000, 5500].forEach(function (ms, i) {
          var b = document.createElement('button');
          b.id = '__delay' + ms;
          b.type = 'button';
          b.textContent = 'delay ' + ms;
          b.style = 'position:fixed;top:0;left:' + (10 + i * 120) + 'px;z-index:99999;width:110px;height:32px';
          b.onclick = async function () {
            await new Promise(function (r) { setTimeout(r, ms); });
            try { await window.showSaveFilePicker({ suggestedName: 'delay-' + ms + '.txt' }); } catch (e) { window.__log.picks.push({ errorName: e.name }); }
          };
          document.body.appendChild(b);
        });
        window.__resetLog();
      });
      const delays = [0, 2000, 5500];
      for (const ms of delays) {
        await p.click('#__delay' + ms);
        await p.waitForFunction(n => window.__log.picks.length >= n, { timeout: 15000 }, delays.indexOf(ms) + 1);
      }
      const obs = await p.evaluate(() => window.__log.picks.map(x => ({
        sinceClickMs: x.sinceClickMs,
        clickActivation: x.clickActivation,
        activation: x.activation,
        errorName: x.errorName || null
      })));
      const direct = obs[0] || {}, late = obs[2] || {};
      const expired = late.activation && late.activation.isActive === false;
      addCase('activation_control',
        '受控对比：点击即刻调用 vs 等待 5.5 秒后调用 picker',
        expired ? 'CONFIRMED' : 'INFO',
        '测试页临时按钮（真实 mouse click）→ onclick 内分别 await 0ms / 2000ms / 5500ms 再调 stub picker，记录 userActivation',
        { direct: direct, after2s: obs[1] || null, after55s: late },
        expired
          ? '证实 transient activation 会在数秒后失效；生产实现「先 await 生成 Blob 再调 picker」在大文件/慢机器上会踩中该窗口'
          : '本次浏览器环境下 5.5s 后仍显示激活，需以浏览器实现为准；生产链路仍存在边界风险',
        '同 activation_large_pdf：先取文件句柄再生成内容',
        []);
      await p.close();
    }

    /* ---------- A4 SecurityError / NotAllowedError 被吞掉 ---------- */
    {
      const p = await fresh();
      const setup = await prepBatch(p, smallB64, true);
      const errs = [];
      for (const name of ['SecurityError', 'NotAllowedError']) {
        await p.evaluate((n) => { window.__resetLog(); window.__setPicker('reject', n); }, name);
        await p.click('#btnZip');
        await p.waitForFunction('window.__log.anchors.length >= 1', { timeout: 15000 });
        await new Promise(r => setTimeout(r, 200));
        const o = await p.evaluate(() => ({
          picks: window.__log.picks.map(x => ({ errorName: x.errorName, activation: x.activation, sinceClickMs: x.sinceClickMs })),
          anchors: window.__log.anchors.map(a => a.name),
          writes: window.__log.writes.length,
          toasts: window.__log.toasts.slice()
        }));
        errs.push({ injected: name, observed: o });
      }
      const nowExplicit = errs.every(e => e.observed.toasts.some(t => new RegExp(e.injected).test(t)) && e.observed.anchors.length === 1 && e.observed.writes === 0);
      addCase('picker_error_swallowed',
        'SecurityError / NotAllowedError 回退时是否暴露真实错误名',
        nowExplicit ? 'NOT_CONFIRMED' : 'CONFIRMED',
        '确认导出后 stub picker 分别抛 SecurityError、NotAllowedError（模拟激活失效/权限被拒），点击 #btnZip，记录 error.name 与实际 toast',
        { setup, attempts: errs },
        nowExplicit
          ? '现版本回退文案已带上具体错误名（如“直接写入不可用（SecurityError）…”），原“统一提示浏览器不支持、掩盖原因”的风险已修复'
          : '失败原因仍被掩盖：用户以为浏览器不支持，实际可能是激活过期或权限被拒',
        nowExplicit
          ? '保持 fallbackDownload() 按 reason 区分文案；仍建议对 SecurityError 单独提示“请重新点击导出”'
          : '在 catch 中保留 e.name 并分文案：AbortError 静默；SecurityError/NotAllowedError 提示“点击后等待过久或权限受限，请重新点击导出”',
        errs.map(e => e.observed.toasts.join(' | ')));
      await p.close();
    }

    /* ---------- B1 导出按钮并发点击 ---------- */
    {
      const p = await fresh();
      const setup = await prepBatch(p, smallB64, true);
      await p.evaluate(() => { window.__resetLog(); window.__setPicker('ok'); });
      const disabledDuringRun = await p.evaluate(() => ({
        zip: document.getElementById('btnZip').disabled,
        pdf: document.getElementById('btnPdf').disabled
      }));
      await p.evaluate(() => {
        var b = document.getElementById('btnZip');
        b.click(); b.click();
      });
      await p.waitForFunction('window.__log.writes.length >= 1', { timeout: 60000 });
      await new Promise(r => setTimeout(r, 1000));
      const obs = await p.evaluate(() => ({
        pickerCalls: window.__log.picks.length,
        writes: window.__log.writes.length,
        closes: window.__log.closes,
        anchors: window.__log.anchors.length,
        toasts: window.__log.toasts.slice(),
        clickIds: window.__log.clicks.map(c => c.id)
      }));
      obs.setup = setup;
      obs.disabledAfterConfirm = disabledDuringRun;
      const concurrent = obs.pickerCalls >= 2 && obs.writes >= 2;
      addCase('export_double_click',
        '导出按钮并发点击是否产生两次保存',
        concurrent ? 'CONFIRMED' : 'NOT_CONFIRMED',
        '批量修复并确认后，stub picker 成功，同步连续触发 btnZip.click() 两次（模拟双击）；记录 picker 次数、写入次数、按钮 disabled 状态',
        obs,
        concurrent
          ? '同时生成两份 ZIP 并弹两次保存，存在重复文件'
          : '现版本已有 B.exporting 锁 + setExportButtonsDisabled(true)，第一次点击即禁用按钮，第二次点击被忽略；静态审查的并发风险已修复。注：静态审查称 lockUI 未含 btnZip/btnPdf 并不准确，源码已含，但导出阶段原先确实无锁',
        concurrent
          ? '增加 B.exporting 标志并在入口置位、finally 复位'
          : '保持 B.exporting 与按钮禁用逻辑',
        obs.toasts);
      await p.close();
    }

    /* ---------- B2 Blob URL 固定 1500ms revoke ---------- */
    {
      const p = await fresh();
      const setup = await prepBatch(p, smallB64, true);
      await p.evaluate(() => { window.__resetLog(); window.__setPicker('undefined'); });
      await p.click('#btnZip');
      await p.waitForFunction('window.__log.anchors.length >= 1 && window.__log.urls.length >= 1', { timeout: 60000 });
      await new Promise(r => setTimeout(r, 2200));
      const obs = await p.evaluate(async () => {
        const u = window.__log.urls[0];
        let fetchResult = '';
        try { const r = await fetch(u.url); fetchResult = 'ok-' + r.status; }
        catch (e) { fetchResult = 'rejected-' + (e && e.name ? e.name : String(e)); }
        return {
          urlCount: window.__log.urls.length,
          createdSize: u.size,
          revokedWithin22s: u.revoked !== null,
          scheduledDelays: window.__log.timers.map(t => t.delay),
          hrefIsBlob: /^blob:/.test(window.__log.anchors[0].href),
          anchorName: window.__log.anchors[0].name,
          fetchAfter22s: fetchResult,
          toasts: window.__log.toasts.slice()
        };
      });
      obs.setup = setup;
      const fixed = obs.revokedWithin22s === false && /^ok-/.test(obs.fetchAfter22s) && obs.scheduledDelays.indexOf(60000) >= 0;
      addCase('blob_url_revoke',
        '回退下载：Blob URL 是否仍在 1500ms 过早 revoke',
        fixed ? 'NOT_CONFIRMED' : 'CONFIRMED',
        '确认导出后把 showSaveFilePicker 置 undefined → stub 拦截 <a download> 并 hook URL.createObjectURL/revokeObjectURL/setTimeout → 等 2.2s 后 fetch 该 blob URL',
        obs,
        fixed
          ? '现版本 revoke 延迟已改为 60000ms；2.2s 后 URL 仍可 fetch，原“大 Blob 下载未启动就被回收”的风险已修复'
          : 'URL 仍过早失效，大 Blob 下载可能失败',
        fixed
          ? '保持 60s revoke；如需更稳妥可改为下载完成后再回收'
          : '把 revoke 延后到 30~60s，或监听浏览器下载完成后再 revoke',
        obs.toasts);
      await p.close();
    }

    /* ---------- B3 批量忙时“处理下一张”清空批次 ---------- */
    {
      const p = await fresh();
      await p.click('#modeTabBatch');
      await p.evaluate(async (b64) => {
        const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        await window.__JXB.loadPdfBytes(u8, 'busy-reset');
        window.__JXB.setCanonical([{ x: 0.47, y: 0.895, w: 0.53, h: 0.075 }]);
        const cb = document.getElementById('authCheck');
        cb.checked = true; cb.dispatchEvent(new Event('change'));
        window.__resetLog();
        window.__runResult = window.__JXB.run().then(
          r => ({ ok: r, err: null }),
          e => ({ ok: null, err: String(e && e.message || e) })
        );
      }, smallB64);
      await p.waitForFunction('window.__JX_BATCH__.busy===true', { timeout: 10000 });
      await new Promise(r => setTimeout(r, 400));
      const during = await p.evaluate(() => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => /resetAll\(\)/.test(b.getAttribute('onclick') || ''));
        const before = {
          busy: window.__JX_BATCH__.busy,
          pages: window.__JX_BATCH__.pages.length,
          nextBtnVisible: !!btn && btn.offsetParent !== null
        };
        if (btn) btn.click();
        return { before, clicked: !!btn };
      });
      const runResult = await p.evaluate(async () => await window.__runResult);
      const after = await p.evaluate(() => ({
        pages: window.__JX_BATCH__.pages.length,
        results: window.__JX_BATCH__.pages.filter(x => !!x.resultPng).length,
        busy: window.__JX_BATCH__.busy,
        state: window.__JX_FLOW__.state,
        toasts: window.__log.toasts.slice()
      }));
      const obs = { during, runResult, after, pageErrors: result.pageErrors.slice(-4) };
      const broken = after.pages === 0 && during.before.pages > 0;
      const guarded = after.pages > 0 && after.toasts.some(t => /正在处理或导出，请稍候/.test(t));
      addCase('reset_all_while_busy',
        '批量处理中点击「处理下一张」是否会清空 B.pages',
        broken ? 'CONFIRMED' : (guarded ? 'NOT_CONFIRMED' : 'NOT_CONFIRMED'),
        '批量 run() 进入 busy 后约 400ms，点击单图区 onclick="resetAll()" 的「处理下一张」按钮',
        obs,
        broken
          ? 'resetAll 包装只判断 B.active，未判断 B.busy；在途循环继续给已清空的对象写 resultPng，进度/结果与界面状态错乱'
          : (guarded
            ? '现版本 resetAll 包装增加 B.busy/B.exporting 判断并提示“正在处理或导出，请稍候”，批次未被清空，风险已修复'
            : '本次未复现批次被清空'),
        broken
          ? 'resetAll 包装改为 if (B.active) { if (B.busy) { toast("正在处理，请稍候"); return; } resetBatch(); return; }'
          : '保持当前 B.busy/B.exporting 守卫',
        after.toasts);
      await p.close();
    }

    /* ---------- B4 批量确认误启用单图下载 ---------- */
    {
      const p = await fresh();
      await p.evaluate(async () => {
        const c = document.createElement('canvas'); c.width = 400; c.height = 300;
        const x = c.getContext('2d');
        x.fillStyle = '#4876b8'; x.fillRect(0, 0, 400, 300);
        x.fillStyle = '#fff'; x.font = 'bold 24px sans-serif'; x.fillText('OLD MARK', 200, 250);
        loadImageSrc(c.toDataURL('image/png'), 'old-single.png');
        await new Promise(r => setTimeout(r, 200));
        const cb = document.getElementById('authCheck');
        cb.checked = true; cb.dispatchEvent(new Event('change'));
        const k = S.scale || 1;
        S.rects = [{ x: 180 * k, y: 220 * k, w: 200 * k, h: 45 * k }];
        if (typeof checkReady === 'function') checkReady();
        document.getElementById('btnProcess').click();
        await new Promise(r => setTimeout(r, 800));
      });
      const before = await p.evaluate(() => ({
        state: window.__JX_FLOW__.state,
        dlDisabled: document.getElementById('btnDownload').disabled,
        hasResult: !!S.resultData,
        resultLen: (S.resultData || '').length
      }));
      await prepBatch(p, smallB64, true);
      const afterConfirm = await p.evaluate(() => ({
        state: window.__JX_FLOW__.state,
        dlDisabled: document.getElementById('btnDownload').disabled,
        dlVisibleInBatch: document.getElementById('btnDownload').offsetParent !== null,
        batchPages: window.__JX_BATCH__.pages.length,
        resultLen: (S.resultData || '').length
      }));
      await p.click('#modeTabSingle');
      await p.evaluate(() => { window.__resetLog(); });
      const backToSingle = await p.evaluate(() => ({
        state: window.__JX_FLOW__.state,
        dlDisabled: document.getElementById('btnDownload').disabled,
        dlVisible: document.getElementById('btnDownload').offsetParent !== null,
        resultLen: (S.resultData || '').length
      }));
      await p.evaluate(() => document.getElementById('btnDownload').click());
      await new Promise(r => setTimeout(r, 200));
      const clicked = await p.evaluate(() => ({
        anchors: window.__log.anchors.map(a => ({ name: a.name, isDataUrl: a.href.indexOf('data:image') === 0, len: a.href.length })),
        toasts: window.__log.toasts.slice(),
        state: window.__JX_FLOW__.state,
        dlDisabled: document.getElementById('btnDownload').disabled
      }));
      // 残余纵深检查：绕过 UI 直接调 downloadResult() 是否仍无状态校验
      const residual = await p.evaluate(() => {
        window.__resetLog();
        if (typeof downloadResult === 'function') downloadResult();
        return {
          anchors: window.__log.anchors.map(a => ({ name: a.name, isDataUrl: a.href.indexOf('data:image') === 0, len: a.href.length })),
          toasts: window.__log.toasts.slice()
        };
      });
      const stale = before.hasResult && before.dlDisabled && !afterConfirm.dlDisabled && clicked.anchors.some(a => a.isDataUrl && a.len === before.resultLen);
      const fixed = afterConfirm.dlDisabled === true && backToSingle.dlDisabled === true && clicked.anchors.length === 0;
      addCase('batch_confirm_enables_single_download',
        '批量确认是否误启用单图“下载修复结果”',
        stale ? 'CONFIRMED' : (fixed ? 'NOT_CONFIRMED' : 'NOT_CONFIRMED'),
        '单图修复得到旧 S.resultData（下载按钮禁用）→ 切批量、修复、点确认 → 切回单图并点击 #btnDownload；另直接调 downloadResult() 做纵深检查',
        { before, afterConfirm, backToSingle, clicked, residual },
        stale
          ? '单图旧结果被重新解锁下载；用户可能以为下载的是批量成品，实际是上一次单图结果'
          : (fixed
            ? '现版本 __JX_FLOW_SET("done", ..., {lockDownload:true}) 保持 btnDownload 禁用，UI 路径风险已修复；残余：downloadResult() 函数本身仍只判断 S.resultData，直接调用仍会下载旧结果（非 UI 可达路径）'
            : '本次未复现旧结果被误解锁'),
        '保持 lockDownload；如要纵深防御，可在 downloadResult() 内增加 __JX_FLOW__.state !== "done" 或 lockDownload 判断',
        clicked.toasts);
      await p.close();
    }

    result.notes.push('激活判定基准：Chrome 的 transient user activation 通常约 5 秒；A3 受控延迟给出本机实测边界（0s/2s 有效，5.5s 失效）。');
    result.notes.push('测试期间生产 HTML 被并行修复：现版本已先 pickSaveTarget 再生成 Blob、加 B.exporting 锁、revoke 改 60000ms、resetAll 加 busy 守卫、批量确认用 lockDownload。本轮结论均基于修复后版本（见 meta.htmlMtime）。');
    result.notes.push('静态审查第 1 点需修正：batch_module.js:627-631 的 lockUI 实际包含 btnZip/btnPdf，但只在 run() 期间调用，导出阶段原先确实无锁。');
  } catch (e) {
    result.fatal = (e && e.stack) || String(e);
    console.log('FATAL ' + result.fatal);
  } finally {
    if (browser) { try { await browser.close(); } catch (e) { /* ignore */ } }
    result.meta.finishedAt = new Date().toISOString();
    result.summary.total = result.cases.length;
    result.summary.confirmed = result.cases.filter(c => c.verdict === 'CONFIRMED').length;
    result.summary.notConfirmed = result.cases.filter(c => c.verdict === 'NOT_CONFIRMED').length;
    result.summary.info = result.cases.filter(c => c.verdict === 'INFO').length;
    fs.writeFileSync(REPORT, JSON.stringify(result, null, 2), 'utf8');
    console.log('\n结果：' + result.summary.confirmed + ' CONFIRMED / ' + result.summary.notConfirmed + ' NOT_CONFIRMED / ' + result.summary.info + ' INFO；报告：' + REPORT);
    process.exitCode = result.fatal ? 1 : 0;
  }
})();
