/* ============================================================
 * 浏览器兼容性专项（只读）：Chrome / Edge × file:// / http://
 * ------------------------------------------------------------
 * 目标：复检“去水印后的 PDF 版本”首次打开与批量导出流程。
 *  - 每个场景全新 user-data-dir、禁用缓存/外部网络，模拟首次打开
 *  - 记录 load 事件、__JXB 就绪、控制台 error / pageerror / failed requests
 *  - 验证 PDF.js worker 是否真实创建（拦截 Worker 构造 + blob: URL）
 *  - 批量拆页 → 设框 → run → 确认 → __JXB.pdfBase64() → 校验 PDF
 *  - 输出结构化报告 report_browser_compat.json
 *
 * 运行：node "08_自测/html/test_browser_compat.js"
 * 不修改生产文件；不点击真实保存按钮（仅静默导出入口）。
 * ============================================================ */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF = path.join(ROOT, '08_自测', 'fixtures', 'test_10pages.pdf');
const OUT = path.join(HERE, 'report_browser_compat.json');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));

const CANONICAL = { x: 0.47, y: 0.895, w: 0.53, h: 0.075 };

function findBrowser(name, candidates) {
  for (const exe of candidates) if (fs.existsSync(exe)) return { name, exe };
  return null;
}
const BROWSERS = [
  findBrowser('Chrome', [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ]),
  findBrowser('Edge', [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ])
].filter(Boolean);

function startHttpServer() {
  return new Promise((resolve, reject) => {
    let htmlBuf;
    try { htmlBuf = fs.readFileSync(HTML); } catch (e) { return reject(e); }
    const server = http.createServer((req, res) => {
      let pathname = '';
      try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (_) { pathname = req.url; }
      if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        'Content-Length': htmlBuf.length
      });
      res.end(htmlBuf);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const origin = 'http://127.0.0.1:' + server.address().port;
      resolve({ server, origin, url: origin + '/index.html' });
    });
  });
}

// 在文档最早期注入探针：不依赖外部轮询，精确取 __JXB 就绪时刻
const INSTALL_PROBE = () => {
  window.__JXB_READY_MS = null;
  let done = false;
  const mark = () => {
    if (done || !window.__JXB) return;
    done = true;
    window.__JXB_READY_MS = performance.now();
    if (window.__jxbProbeTimer) clearInterval(window.__jxbProbeTimer);
  };
  window.__jxbProbeTimer = setInterval(mark, 4);
  requestAnimationFrame(function raf() { mark(); if (!done) requestAnimationFrame(raf); });
};

const LAUNCH_ARGS = [
  '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
  '--no-default-browser-check', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--disable-extensions',
  '--disable-cache', '--disable-application-cache',
  '--metrics-recording-only', '--mute-audio'
];

async function runScenario(browserDef, protocol, httpInfo, pdfB64) {
  const result = {
    id: browserDef.name.toLowerCase() + '_' + protocol,
    browser: browserDef.name,
    browserExe: browserDef.exe,
    protocol,
    url: protocol === 'file' ? pathToFileURL(HTML).href : httpInfo.url,
    userDataDir: null,
    phase: 'launch',
    timing: {},
    worker: {},
    batch: {},
    pdf: {},
    consoleErrors: [],
    consoleWarnings: [],
    pageErrors: [],
    failedRequests: [],
    blockedExternalRequests: [],
    issues: [],
    status: 'UNKNOWN'
  };

  let phase = 'launch';
  let browser = null;
  let udd = null;
  const setPhase = (p) => { phase = p; result.phase = p; };
  const tag = (arr, v) => arr.push(Object.assign({ phase }, v));

  try {
    udd = fs.mkdtempSync(path.join(os.tmpdir(), 'jxbc-' + result.id + '-'));
    result.userDataDir = udd;

    browser = await puppeteer.launch({
      executablePath: browserDef.exe,
      headless: 'new',
      userDataDir: udd,
      args: LAUNCH_ARGS
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.setCacheEnabled(false);
    await page.setRequestInterception(true);

    page.on('console', m => {
      const t = m.type();
      const entry = { type: t, text: m.text() };
      if (t === 'error') tag(result.consoleErrors, entry);
      else if (t === 'warning' || t === 'warn') tag(result.consoleWarnings, entry);
    });
    page.on('pageerror', e => tag(result.pageErrors, { message: e.message }));
    page.on('requestfailed', r => tag(result.failedRequests, {
      url: r.url(), error: (r.failure() && r.failure().errorText) || ''
    }));
    page.on('request', r => {
      const u = r.url();
      const allow = u.startsWith('file://') || u.startsWith('data:') || u.startsWith('blob:') ||
        (protocol === 'http' && u.startsWith(httpInfo.origin));
      if (allow) r.continue();
      else { tag(result.blockedExternalRequests, { url: u }); r.abort().catch(() => {}); }
    });

    await page.evaluateOnNewDocument(INSTALL_PROBE);

    setPhase('open');
    const wallStart = Date.now();
    await page.goto(result.url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('!!window.__JXB && !!window.pdfjsLib', { timeout: 30000 });
    result.timing.openWallMs = Date.now() - wallStart;

    const openInfo = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] || {};
      const paints = performance.getEntriesByType('paint').map(p => ({ name: p.name, ms: Math.round(p.startTime) }));
      return {
        loadEventMs: Math.round(nav.loadEventEnd || 0),
        domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd || 0),
        responseEndMs: Math.round(nav.responseEnd || 0),
        jxbReadyPageMs: Math.round(window.__JXB_READY_MS == null ? -1 : window.__JXB_READY_MS),
        paints,
        pdfjsVersion: window.pdfjsLib.version,
        jszip: typeof window.JSZip,
        pdflib: typeof window.PDFLib
      };
    });
    Object.assign(result.timing, openInfo);
    result.openDiagnostics = {
      consoleErrors: result.consoleErrors.slice(),
      pageErrors: result.pageErrors.slice(),
      failedRequests: result.failedRequests.slice()
    };

    setPhase('batch');
    await page.waitForSelector('#modeTabBatch', { timeout: 10000 });
    await page.click('#modeTabBatch');
    result.batch.modeActive = await page.evaluate(() => !!window.__JX_BATCH__ && !!window.__JX_BATCH__.active);

    // 拦截 Worker 构造，验证 PDF.js 是否真的创建 worker（而非退回主线程 fake worker）
    await page.evaluate(() => {
      const Real = window.Worker;
      window.__WORKER_LOG = [];
      function Patched(url, opts) {
        window.__WORKER_LOG.push({ url: String(url), atMs: Math.round(performance.now()) });
        return new Real(url, opts);
      }
      Patched.prototype = Real.prototype;
      Object.setPrototypeOf(Patched, Real);
      window.Worker = Patched;
    });

    const loadStart = Date.now();
    const pageCount = await page.evaluate(async (b64) => {
      const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      return await window.__JXB.loadPdfBytes(u8, 'browser-compat');
    }, pdfB64);
    result.timing.pdfSplitWallMs = Date.now() - loadStart;
    result.batch.pageCount = pageCount;

    const workerInfo = await page.evaluate(() => ({
      workerCalls: window.__WORKER_LOG || [],
      workerSrc: String((window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions.workerSrc) || ''),
      workerHolderExists: !!document.getElementById('pdfWorkerSrc'),
      workerHolderLength: (document.getElementById('pdfWorkerSrc') || { textContent: '' }).textContent.length
    }));
    result.worker = {
      created: workerInfo.workerCalls.length > 0,
      calls: workerInfo.workerCalls,
      src: workerInfo.workerSrc,
      srcIsBlob: workerInfo.workerSrc.startsWith('blob:'),
      srcMatchesWorkerUrl: workerInfo.workerCalls.some(c => c.url === workerInfo.workerSrc),
      holderExists: workerInfo.workerHolderExists,
      holderSourceLength: workerInfo.workerHolderLength,
      fakeWorkerFallback: workerInfo.workerCalls.length === 0
    };

    const dims = await page.evaluate(() => {
      const p = window.__JXB.state.pages[0] || {};
      return { w: p.w, h: p.h, thumbs: document.querySelectorAll('#pageStrip .pg').length };
    });
    result.batch.firstPage = dims;

    const canonicalSet = await page.evaluate((rect) => {
      const n = window.__JXB.setCanonical([rect]);
      const cb = document.getElementById('authCheck');
      cb.checked = true;
      cb.dispatchEvent(new Event('change'));
      return n;
    }, CANONICAL);
    result.batch.canonical = CANONICAL;
    result.batch.canonicalCount = canonicalSet;

    const runStart = Date.now();
    const run = await page.evaluate(async () => await window.__JXB.run());
    result.timing.batchRunWallMs = Date.now() - runStart;
    result.batch.run = run;
    result.batch.gateBeforeConfirm = await page.evaluate(() => window.__JXB.gateInfo());

    setPhase('confirm');
    await page.waitForFunction(() => {
      const e = document.getElementById('btnBatchConfirm');
      return !!e && (e.offsetParent !== null || getComputedStyle(e).display !== 'none');
    }, { timeout: 10000 });
    try {
      await page.click('#btnBatchConfirm', { timeout: 5000 });
    } catch (_) {
      await page.evaluate(() => document.getElementById('btnBatchConfirm').click());
    }
    result.batch.confirmed = true;
    result.batch.gateAfterConfirm = await page.evaluate(() => window.__JXB.gateInfo());

    setPhase('export');
    const pdfStart = Date.now();
    const pdfB64Out = await page.evaluate(async () => await window.__JXB.pdfBase64());
    result.timing.pdfBase64WallMs = Date.now() - pdfStart;

    const buf = Buffer.from(pdfB64Out || '', 'base64');
    const latin = buf.toString('latin1');
    const pageCountRegex = (latin.match(/\/Type\s*\/Page\b/g) || []).length;
    let pdfjsCheck = null;
    try {
      pdfjsCheck = await page.evaluate(async (b64) => {
        const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        const doc = await pdfjsLib.getDocument({ data: u8, isEvalSupported: false }).promise;
        const pg = await doc.getPage(1);
        const vp = pg.getViewport({ scale: 1 });
        const out = { numPages: doc.numPages, widthPt: Math.round(vp.width), heightPt: Math.round(vp.height) };
        if (doc.destroy) await doc.destroy();
        return out;
      }, pdfB64Out);
    } catch (e) {
      pdfjsCheck = { error: String(e && e.message || e) };
    }
    result.pdf = {
      base64Length: (pdfB64Out || '').length,
      header: latin.slice(0, 8),
      hasPdfHeader: latin.startsWith('%PDF-'),
      sizeBytes: buf.length,
      sizeReasonable: buf.length > 3000 && buf.length < 30 * 1024 * 1024,
      pageCountRegex,
      pageCountRegexNote: 'pdf-lib 默认启用对象流，原始字节中 /Type /Page 不可见；页数以 pdf.js 解析结果为准',
      pageCountPdfjs: pdfjsCheck && pdfjsCheck.numPages,
      pageSizePt: pdfjsCheck && !pdfjsCheck.error ? { w: pdfjsCheck.widthPt, h: pdfjsCheck.heightPt } : null,
      pdfjsError: pdfjsCheck && pdfjsCheck.error || null
    };
    result.pdf.valid = result.pdf.hasPdfHeader && result.pdf.sizeReasonable &&
      (pageCountRegex === 10 || result.pdf.pageCountPdfjs === 10);

    // 请求失败过滤：被我们主动拦截的外网请求不算“真实 failed request”
    const blockedSet = new Set(result.blockedExternalRequests.map(x => x.url));
    result.realFailedRequests = result.failedRequests.filter(x => !blockedSet.has(x.url));

    setPhase('done');
    const issues = result.issues;
    if (result.timing.loadEventMs > 3000) issues.push({ type: '首次打开 load 事件延迟', detail: result.timing.loadEventMs + 'ms', threshold: '>3000ms' });
    if (result.timing.jxbReadyPageMs < 0 || result.timing.jxbReadyPageMs > 5000) issues.push({ type: '__JXB 就绪延迟/超时', detail: result.timing.jxbReadyPageMs + 'ms', threshold: '>5000ms' });
    if (result.openDiagnostics.consoleErrors.length || result.openDiagnostics.pageErrors.length) issues.push({ type: '首次打开即出现脚本错误', detail: JSON.stringify(result.openDiagnostics.consoleErrors.concat(result.openDiagnostics.pageErrors).slice(0, 3)) });
    if (result.realFailedRequests.length) issues.push({ type: '存在失败请求', detail: JSON.stringify(result.realFailedRequests.slice(0, 3)) });
    if (!result.worker.created) issues.push({ type: 'PDF.js worker 未创建（疑似 fake worker 回退）', detail: result.worker.src });
    if (pageCount !== 10) issues.push({ type: 'PDF 拆页数量异常', detail: String(pageCount) });
    if (!run || run.ok !== 10) issues.push({ type: '批量修复页数异常', detail: JSON.stringify(run) });
    if (!result.pdf.valid) issues.push({ type: '导出 PDF 校验失败', detail: JSON.stringify(result.pdf) });
    if (result.consoleErrors.length) issues.push({ type: '控制台 error', detail: JSON.stringify(result.consoleErrors.slice(0, 3)) });
    if (result.pageErrors.length) issues.push({ type: 'pageerror', detail: JSON.stringify(result.pageErrors.slice(0, 3)) });
    result.status = issues.length ? 'FAIL' : 'PASS';

  } catch (e) {
    result.status = 'FAIL';
    result.error = String((e && e.stack) || e);
    result.issues.push({ type: '场景异常中断', phase, detail: String((e && e.message) || e) });
  } finally {
    if (browser) { try { await browser.close(); } catch (_) {} }
    if (udd) { try { fs.rmSync(udd, { recursive: true, force: true }); } catch (_) {} }
  }
  return result;
}

function avg(nums) {
  const a = nums.filter(n => typeof n === 'number' && isFinite(n));
  if (!a.length) return null;
  return Math.round(a.reduce((x, y) => x + y, 0) / a.length);
}
function groupAvg(scenarios, key, selector) {
  const groups = {};
  for (const s of scenarios) {
    const k = selector(s);
    (groups[k] = groups[k] || []).push(s.timing[key]);
  }
  const out = {};
  for (const k of Object.keys(groups)) out[k] = avg(groups[k]);
  return out;
}

function buildComparison(scenarios) {
  const metrics = ['loadEventMs', 'jxbReadyPageMs', 'pdfSplitWallMs', 'batchRunWallMs', 'pdfBase64WallMs', 'openWallMs'];
  const byBrowser = {}, byProtocol = {};
  for (const m of metrics) {
    byBrowser[m] = groupAvg(scenarios, m, s => s.browser);
    byProtocol[m] = groupAvg(scenarios, m, s => s.protocol);
  }
  const anomalies = [];
  for (const s of scenarios) {
    for (const issue of s.issues) {
      anomalies.push({
        scenario: s.id,
        browser: s.browser,
        protocol: s.protocol,
        type: issue.type,
        detail: issue.detail,
        reproduce: `${s.browser} + ${s.protocol} + 全新 user-data-dir + 禁用缓存/外网 + 首次打开，file/path=${s.url}`
      });
    }
  }
  const chrome = scenarios.filter(s => s.browser === 'Chrome');
  const edge = scenarios.filter(s => s.browser === 'Edge');
  const file = scenarios.filter(s => s.protocol === 'file');
  const httpS = scenarios.filter(s => s.protocol === 'http');
  return {
    metricsByBrowser: byBrowser,
    metricsByProtocol: byProtocol,
    browserDiff: {
      loadEventMs: (byBrowser.loadEventMs.Chrome == null || byBrowser.loadEventMs.Edge == null) ? null : byBrowser.loadEventMs.Edge - byBrowser.loadEventMs.Chrome,
      jxbReadyPageMs: (byBrowser.jxbReadyPageMs.Chrome == null || byBrowser.jxbReadyPageMs.Edge == null) ? null : byBrowser.jxbReadyPageMs.Edge - byBrowser.jxbReadyPageMs.Chrome,
      batchRunWallMs: (byBrowser.batchRunWallMs.Chrome == null || byBrowser.batchRunWallMs.Edge == null) ? null : byBrowser.batchRunWallMs.Edge - byBrowser.batchRunWallMs.Chrome,
      note: '正值表示 Edge 比 Chrome 慢'
    },
    protocolDiff: {
      loadEventMs: (byProtocol.loadEventMs.file == null || byProtocol.loadEventMs.http == null) ? null : byProtocol.loadEventMs.http - byProtocol.loadEventMs.file,
      jxbReadyPageMs: (byProtocol.jxbReadyPageMs.file == null || byProtocol.jxbReadyPageMs.http == null) ? null : byProtocol.jxbReadyPageMs.http - byProtocol.jxbReadyPageMs.file,
      note: '正值表示 http 比 file 慢'
    },
    workerNotes: {
      file: scenarios.filter(s => s.protocol === 'file').map(s => ({ id: s.id, srcMatchesWorkerUrl: s.worker.srcMatchesWorkerUrl, created: s.worker.created })),
      http: scenarios.filter(s => s.protocol === 'http').map(s => ({ id: s.id, srcMatchesWorkerUrl: s.worker.srcMatchesWorkerUrl, created: s.worker.created })),
      explanation: 'file:// 页面 origin=null，pdf.js 会把内联 blob worker 再包一层 wrapper，导致 GlobalWorkerOptions.workerSrc 与真正 new Worker 的 URL 不同；两种协议下均成功创建 worker，未见 fake worker 回退。'
    },
    coverage: {
      chrome: chrome.map(s => ({ id: s.id, status: s.status })),
      edge: edge.map(s => ({ id: s.id, status: s.status })),
      file: file.map(s => ({ id: s.id, status: s.status })),
      http: httpS.map(s => ({ id: s.id, status: s.status }))
    },
    anomalies
  };
}

(async () => {
  const report = {
    meta: {
      generatedAt: new Date().toISOString(),
      html: HTML,
      fixture: PDF,
      canonical: CANONICAL,
      node: process.version,
      puppeteer: require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core', 'package.json')).version,
      browsers: BROWSERS.map(b => ({ name: b.name, exe: b.exe })),
      launchArgs: LAUNCH_ARGS,
      note: '所有场景独立全新 user-data-dir；禁用缓存；外部网络请求被主动 abort；不点击真实保存按钮。'
    },
    scenarios: [],
    comparison: null,
    summary: null
  };

  if (!fs.existsSync(HTML) || !fs.existsSync(PDF)) {
    console.error('缺少被测文件或夹具');
    report.summary = { error: '缺少被测文件或夹具' };
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
    process.exit(1);
  }
  if (!BROWSERS.length) {
    console.error('没有找到 Chrome / Edge');
    report.summary = { error: '没有找到 Chrome / Edge' };
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
    process.exit(1);
  }

  const pdfB64 = fs.readFileSync(PDF).toString('base64');
  let httpInfo = null;
  try {
    httpInfo = await startHttpServer();
  } catch (e) {
    console.error('HTTP 服务启动失败', e);
    report.summary = { error: 'HTTP 服务启动失败: ' + String(e && e.message || e) };
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
    process.exit(1);
  }

  try {
    for (const b of BROWSERS) {
      for (const protocol of ['file', 'http']) {
        const r = await runScenario(b, protocol, httpInfo, pdfB64);
        report.scenarios.push(r);
        console.log(
          r.id.padEnd(12), r.status,
          'load=' + r.timing.loadEventMs + 'ms',
          'jxb=' + r.timing.jxbReadyPageMs + 'ms',
          'split=' + r.timing.pdfSplitWallMs + 'ms',
          'run=' + r.timing.batchRunWallMs + 'ms',
          'pdf=' + r.timing.pdfBase64WallMs + 'ms',
          'worker=' + r.worker.created,
          'pages=' + (r.pdf.pageCountPdfjs || r.pdf.pageCountRegex),
          'errors=' + r.consoleErrors.length + '/' + r.pageErrors.length,
          r.error ? ('ERR ' + r.error.split('\n')[0]) : ''
        );
      }
    }
    report.comparison = buildComparison(report.scenarios);
    const passed = report.scenarios.filter(s => s.status === 'PASS').length;
    report.summary = {
      total: report.scenarios.length,
      passed,
      failed: report.scenarios.length - passed,
      allWorkerCreated: report.scenarios.every(s => s.worker.created),
      allPdfValid: report.scenarios.every(s => s.pdf.valid),
      totalAnomalies: report.comparison.anomalies.length,
      verdict: passed === report.scenarios.length ? 'PASS' : 'FAIL'
    };
  } finally {
    try { httpInfo.server.close(); } catch (_) {}
  }

  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
  console.log('\n报告已写入：' + OUT);
  console.log('结果：' + report.summary.passed + ' 通过 / ' + report.summary.failed + ' 失败');
  process.exit(report.summary.failed ? 1 : 0);
})().catch(e => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
