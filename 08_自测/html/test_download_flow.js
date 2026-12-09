/* ============================================================
 * 下载流程专项测试：批量 ZIP / PDF 导出链路
 * ------------------------------------------------------------
 * 覆盖：
 *   1) 正常路径：showSaveFilePicker 直接保存，不触发 <a download>
 *   2) 完整性：ZIP 10 条目 + 逐条目 CRC32 校验；PDF 头 + 页数
 *   3) 取消路径：AbortError 静默取消，不误报失败
 *   4) 非权限异常：普通 Error → 回退 <a download> + 提示
 *   5) 不支持路径：showSaveFilePicker undefined → 回退 + 提示
 *   6) 未确认闸门：确认前导出被拒绝，无保存/下载
 *
 * 只 stub，不弹系统保存框；<a download> 的原生 click 也被拦截，
 * 不会真的往磁盘写测试文件。
 *
 * 运行：node "08_自测/html/test_download_flow.js"
 * 输出：08_自测/html/report_download_flow.json
 * ============================================================ */
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const ROOT = path.dirname(path.dirname(HERE));
const HTML = path.join(ROOT, '02_HTML版', '净像去水印_普通版_双击即用.html');
const PDF = path.join(ROOT, '08_自测', 'fixtures', 'test_10pages.pdf');
const REPORT = path.join(HERE, 'report_download_flow.json');
const puppeteer = require(path.join(HERE, '..', '_tools', 'node_modules', 'puppeteer-core'));
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(p => fs.existsSync(p));

const result = {
  meta: {
    page: HTML,
    fixture: PDF,
    chrome: CHROME || null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    interception: 'showSaveFilePicker 全部 stub；<a download> 的原生 click 被拦截，仅计数不落盘'
  },
  summary: { total: 0, passed: 0, failed: 0 },
  cases: [],
  pageErrors: [],
  networkRequests: [],
  notes: []
};

function addCase(id, name, passed, conditions, observed, expected, promptTexts, cause, suggestion) {
  result.cases.push({
    id, name,
    status: passed ? 'PASS' : 'FAIL',
    reproduction: conditions,
    observed,
    expected,
    promptTexts: promptTexts || [],
    possibleCause: passed ? '无' : (cause || '待排查'),
    suggestion: passed ? '无需修复' : (suggestion || '待补充修复建议')
  });
  console.log((passed ? 'PASS  ' : 'FAIL  ') + id + '  ' + name);
  if (!passed) console.log('       observed=' + JSON.stringify(observed));
}

(async () => {
  if (!CHROME) {
    result.fatal = '找不到 Chrome/Edge 可执行文件';
    fs.writeFileSync(REPORT, JSON.stringify(result, null, 2), 'utf8');
    console.log('FAIL  找不到 Chrome/Edge');
    process.exitCode = 1;
    return;
  }
  const b64 = fs.readFileSync(PDF).toString('base64');
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      args: ['--allow-file-access-from-files', '--no-sandbox', '--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    page.on('pageerror', e => result.pageErrors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') result.pageErrors.push('console: ' + m.text()); });
    page.on('request', r => {
      const u = r.url();
      if (!u.startsWith('file://') && !u.startsWith('data:') && !u.startsWith('blob:')) result.networkRequests.push(u);
    });

    await page.goto(pathToFileURL(HTML).href, { waitUntil: 'load', timeout: 60000 });
    await page.waitForFunction('window.__JXB && window.pdfjsLib && window.JSZip && window.PDFLib && window.__JX_FLOW__', { timeout: 30000 });

    /* ---------- 测试探针：toast / 下载点击 / picker ---------- */
    await page.evaluate(() => {
      window.__log = { toasts: [], anchors: [], pickerCalls: 0, pickerOpts: [], writes: [], closes: 0 };
      const origToast = window.toast;
      window.toast = function (msg) { window.__log.toasts.push(String(msg)); return origToast.apply(this, arguments); };
      const origClick = HTMLAnchorElement.prototype.click;
      HTMLAnchorElement.prototype.click = function () {
        if (this.hasAttribute('download')) {
          window.__log.anchors.push(this.getAttribute('download') || '');
          return; // 仅计数，不触发真实下载
        }
        return origClick.apply(this, arguments);
      };
      window.__resetLog = function () {
        window.__log.toasts = []; window.__log.anchors = [];
        window.__log.pickerCalls = 0; window.__log.pickerOpts = [];
        window.__log.writes = []; window.__log.closes = 0;
      };
      window.__setPicker = function (mode) {
        if (mode === 'undefined') { window.showSaveFilePicker = undefined; return; }
        if (mode === 'delete') { delete window.showSaveFilePicker; return; }
        if (mode === 'abort') {
          window.showSaveFilePicker = async function (opts) {
            window.__log.pickerCalls++;
            window.__log.pickerOpts.push({ suggestedName: (opts && opts.suggestedName) || '', types: JSON.parse(JSON.stringify((opts && opts.types) || [])) });
            const e = new Error('用户取消保存'); e.name = 'AbortError'; throw e;
          };
          return;
        }
        if (mode === 'error') {
          window.showSaveFilePicker = async function (opts) {
            window.__log.pickerCalls++;
            window.__log.pickerOpts.push({ suggestedName: (opts && opts.suggestedName) || '', types: JSON.parse(JSON.stringify((opts && opts.types) || [])) });
            throw new Error('模拟文件写入权限被拒绝');
          };
          return;
        }
        window.showSaveFilePicker = async function (opts) {
          window.__log.pickerCalls++;
          window.__log.pickerOpts.push({ suggestedName: (opts && opts.suggestedName) || '', types: JSON.parse(JSON.stringify((opts && opts.types) || [])) });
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
      // CRC32 + ZIP 中央目录解析，独立于 JSZip 校验条目完整性
      window.__inspectZip = async function (blob) {
        const u8 = new Uint8Array(await blob.arrayBuffer());
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const table = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
          let c = i;
          for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
          table[i] = c >>> 0;
        }
        function crc32(bytes) {
          let c = 0xFFFFFFFF;
          for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
          return (c ^ 0xFFFFFFFF) >>> 0;
        }
        let eocd = -1;
        for (let i = u8.length - 22; i >= 0 && i >= u8.length - 65558; i--) {
          if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd < 0) return { eocdFound: false, size: u8.length };
        const eocdCount = dv.getUint16(eocd + 10, true);
        let off = dv.getUint32(eocd + 16, true);
        const entries = [];
        for (let n = 0; n < eocdCount; n++) {
          if (dv.getUint32(off, true) !== 0x02014b50) break;
          const method = dv.getUint16(off + 10, true);
          const crc = dv.getUint32(off + 16, true);
          const csize = dv.getUint32(off + 20, true);
          const usize = dv.getUint32(off + 24, true);
          const nameLen = dv.getUint16(off + 28, true);
          const extraLen = dv.getUint16(off + 30, true);
          const commentLen = dv.getUint16(off + 32, true);
          const local = dv.getUint32(off + 42, true);
          const name = new TextDecoder().decode(u8.subarray(off + 46, off + 46 + nameLen));
          const localOk = dv.getUint32(local, true) === 0x04034b50;
          const localNameLen = dv.getUint16(local + 26, true);
          const localExtraLen = dv.getUint16(local + 28, true);
          const dataStart = local + 30 + localNameLen + localExtraLen;
          const data = u8.subarray(dataStart, dataStart + csize);
          const actual = crc32(data);
          const isPng = /\.png$/i.test(name);
          const isJpg = /\.jpe?g$/i.test(name);
          const imgSigOk = isPng
            ? (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a)
            : isJpg ? (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) : null;
          entries.push({ name, method, csize, usize, crcExpected: crc, crcActual: actual, crcOk: actual === crc, localHeaderOk: localOk, imgSigOk });
          off += 46 + nameLen + extraLen + commentLen;
        }
        return {
          eocdFound: true, size: u8.length, type: blob.type,
          eocdCount, centralCount: entries.length, entries,
          allCrcOk: entries.length === eocdCount && entries.every(e => e.crcOk),
          allLocalOk: entries.every(e => e.localHeaderOk),
          allImgSigOk: entries.filter(e => e.imgSigOk !== null).every(e => e.imgSigOk)
        };
      };
      window.__inspectPdf = async function (blob) {
        const u8 = new Uint8Array(await blob.arrayBuffer());
        const head = new TextDecoder().decode(u8.subarray(0, 8));
        const tail = new TextDecoder().decode(u8.subarray(Math.max(0, u8.length - 1024)));
        let numPages = -1, pageSize = null, pdfLibOk = false, err = '';
        try {
          const doc = await pdfjsLib.getDocument({ data: u8, isEvalSupported: false }).promise;
          numPages = doc.numPages;
          const pg = await doc.getPage(1);
          const vp = pg.getViewport({ scale: 1 });
          pageSize = { w: Math.round(vp.width), h: Math.round(vp.height) };
        } catch (e) { err = 'pdfjs: ' + e.message; }
        try { await PDFLib.PDFDocument.load(u8); pdfLibOk = true; }
        catch (e) { err += (err ? ' | ' : '') + 'pdf-lib: ' + e.message; }
        return { size: u8.length, type: blob.type, head, hasEof: tail.indexOf('%%EOF') >= 0, numPages, pageSize, pdfLibOk, err };
      };
    });

    /* ---------- 初始化批量任务：10 页 PDF，不跳页 ---------- */
    await page.click('#modeTabBatch');
    const nPages = await page.evaluate(async (b64) => {
      const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      return await window.__JXB.loadPdfBytes(u8, 'download-flow');
    }, b64);
    await page.evaluate(() => {
      window.__JXB.setCanonical([{ x: 0.47, y: 0.895, w: 0.53, h: 0.075 }]);
      const cb = document.getElementById('authCheck');
      cb.checked = true; cb.dispatchEvent(new Event('change'));
      const fmt = document.getElementById('fmtSel');
      if (fmt) fmt.value = 'png';
    });
    await page.evaluate(async () => { await window.__JXB.run(); });
    await page.waitForFunction("window.__JX_FLOW__.state==='preview'", { timeout: 30000 });

    const setup = await page.evaluate(() => ({
      pages: window.__JX_BATCH__.pages.length,
      results: window.__JX_BATCH__.pages.filter(p => !!p.resultPng).length,
      confirmed: window.__JX_BATCH__.confirmed,
      exportDisplay: document.getElementById('batchExport').style.display,
      confirmDisplay: document.getElementById('batchConfirm').style.display,
      dpi: document.getElementById('dpiSel') ? document.getElementById('dpiSel').value : 'default',
      fmt: document.getElementById('fmtSel') ? document.getElementById('fmtSel').value : 'default'
    }));
    result.meta.pages = setup.pages;
    result.meta.results = setup.results;

    /* ---------- 6. 未确认导出闸门（先测，避免状态被确认污染） ---------- */
    await page.evaluate(() => { window.__resetLog(); window.__setPicker('ok'); });
    const gate = await page.evaluate(async () => {
      const guard = await window.__JXB.tryExportZip();
      document.getElementById('btnZip').click();
      document.getElementById('btnPdf').click();
      await new Promise(r => setTimeout(r, 600));
      return {
        guard, confirmed: window.__JX_BATCH__.confirmed,
        pickerCalls: window.__log.pickerCalls, writes: window.__log.writes.length,
        anchors: window.__log.anchors.slice(), toasts: window.__log.toasts.slice()
      };
    });
    addCase('gate_unconfirmed', '未确认导出闸门：确认前调用导出被拒绝，无保存/下载',
      /请先预览|确认|启用导出/.test(gate.guard) && gate.pickerCalls === 0 && gate.writes === 0 && gate.anchors.length === 0 && !gate.confirmed,
      '批量修复完成但未点「确认满意，启用导出」时：调用 __JXB.tryExportZip()，并程序化点击 #btnZip / #btnPdf',
      gate,
      { guard: '拒绝并提示先确认', pickerCalls: 0, writes: 0, anchors: 0, confirmed: false },
      gate.toasts,
      'exportZip/exportPdf 的非静默分支没有检查 B.confirmed，或确认标志被提前置 true',
      '保持 exportZip(false)/exportPdf(false) 的 B.confirmed 闸门；任何导出入口统一走同一校验');

    /* ---------- 确认，解锁导出 ---------- */
    await page.click('#btnBatchConfirm');
    await page.waitForFunction("window.__JX_BATCH__.confirmed===true", { timeout: 5000 });
    const afterConfirm = await page.evaluate(() => ({
      confirmed: window.__JX_BATCH__.confirmed,
      exportDisplay: document.getElementById('batchExport').style.display,
      state: window.__JX_FLOW__.state
    }));

    /* ---------- 1. 正常路径：ZIP / PDF 各一次直接保存 ---------- */
    await page.evaluate(() => { window.__resetLog(); window.__setPicker('ok'); });
    await page.click('#btnZip');
    await page.waitForFunction('window.__log.writes.length >= 1', { timeout: 30000 });
    await page.click('#btnPdf');
    await page.waitForFunction('window.__log.writes.length >= 2', { timeout: 60000 });
    await new Promise(r => setTimeout(r, 300));
    const normal = await page.evaluate(() => ({
      pickerCalls: window.__log.pickerCalls,
      closes: window.__log.closes,
      writes: window.__log.writes.length,
      blobs: window.__log.writes.map(b => ({ size: b.size, type: b.type })),
      opts: window.__log.pickerOpts,
      anchors: window.__log.anchors.slice(),
      toasts: window.__log.toasts.slice()
    }));
    const zOpt = normal.opts[0] || {};
    const pOpt = normal.opts[1] || {};
    const nameRe = /^净像_批量修复_\d{8}_\d{4}\.(zip|pdf)$/;
    const zipNameOk = nameRe.test(zOpt.suggestedName || '') && /\.zip$/i.test(zOpt.suggestedName || '');
    const pdfNameOk = nameRe.test(pOpt.suggestedName || '') && /\.pdf$/i.test(pOpt.suggestedName || '');
    const mimeOk = !!((zOpt.types || [])[0] || {}).accept && Object.keys((zOpt.types[0] || {}).accept || {})[0] === 'application/zip'
      && !!((pOpt.types || [])[0] || {}).accept && Object.keys((pOpt.types[0] || {}).accept || {})[0] === 'application/pdf';
    addCase('normal_direct_save', '正常路径：#btnZip/#btnPdf 各调用一次直接保存，无 <a download>',
      normal.pickerCalls === 2 && normal.writes === 2 && normal.closes === 2 && normal.anchors.length === 0 && zipNameOk && pdfNameOk && mimeOk,
      '批量修复完成 → 点「确认满意，启用导出」→ stub showSaveFilePicker 成功返回 handle → 依次点击 #btnZip、#btnPdf',
      { pickerCalls: normal.pickerCalls, writes: normal.writes, closes: normal.closes, anchors: normal.anchors, blobs: normal.blobs, zipSuggestedName: zOpt.suggestedName, pdfSuggestedName: pOpt.suggestedName, zipTypes: zOpt.types, pdfTypes: pOpt.types, mimeOk, confirmed: afterConfirm },
      { pickerCalls: 2, writes: 2, closes: 2, anchors: 0, names: '净像_批量修复_YYYYMMDD_HHmm.zip / .pdf', mime: 'application/zip / application/pdf' },
      normal.toasts,
      'showSaveFilePicker 分支抛错被 catch 后走了回退下载；或按钮绑定丢了导出调用',
      '检查 saveBlob() 的 picker 分支与 catch；确认 suggestedName 由 stamp() 生成且按扩展名设置 accept');
    result.meta.capturedBlobs = normal.blobs;

    /* ---------- 2. 完整性：ZIP 10 条目 + CRC；PDF 头 + 页数 ---------- */
    const integrity = await page.evaluate(async () => {
      const zipBlob = window.__log.writes[0];
      const pdfBlob = window.__log.writes[1];
      return {
        zip: zipBlob ? await window.__inspectZip(zipBlob) : null,
        pdf: pdfBlob ? await window.__inspectPdf(pdfBlob) : null
      };
    });
    const zip = integrity.zip || {};
    const pdf = integrity.pdf || {};
    addCase('integrity_zip', '完整性：ZIP 含 10 个条目，本地头/CRC32/图片签名正常',
      zip.eocdFound === true && zip.centralCount === 10 && zip.eocdCount === 10 && zip.allCrcOk === true && zip.allLocalOk === true && zip.allImgSigOk === true,
      '复用正常路径中 stub 捕获的 ZIP Blob，解析 EOCD + 中央目录，逐条目按 STORE 数据重算 CRC32 并与目录记录比对',
      {
        size: zip.size, eocdCount: zip.eocdCount, centralCount: zip.centralCount,
        allCrcOk: zip.allCrcOk, allLocalOk: zip.allLocalOk, allImgSigOk: zip.allImgSigOk,
        entries: (zip.entries || []).map(e => ({ name: e.name, method: e.method, usize: e.usize, crcOk: e.crcOk, imgSigOk: e.imgSigOk })),
        err: zip.err || ''
      },
      { count: 10, allCrcOk: true, allLocalOk: true, allImgSigOk: true },
      [],
      '页数不足（有页面无 resultPng 且未标记 skipped）；或 generateAsync 使用了非 STORE 压缩/流式描述符导致 CRC 记录与数据不一致',
      '导出前确保 10 页都有 resultPng 或明确 skipped；保持 compression:"STORE"，并在 generateAsync 后做一次 CRC 自检');
    addCase('integrity_pdf', '完整性：PDF 有 %PDF 头、%%EOF 且页数合理（10 页）',
      /^%PDF-/.test(pdf.head || '') && pdf.hasEof === true && pdf.numPages === setup.pages && pdf.pdfLibOk === true && !pdf.err,
      '复用正常路径中 stub 捕获的 PDF Blob，检查文件头/尾，用 pdfjsLib 取页数、pdf-lib 解析结构',
      { size: pdf.size, head: pdf.head, hasEof: pdf.hasEof, numPages: pdf.numPages, expectedPages: setup.pages, pageSize: pdf.pageSize, pdfLibOk: pdf.pdfLibOk, err: pdf.err || '' },
      { head: '%PDF-', hasEof: true, numPages: setup.pages, pdfLibOk: true },
      [],
      'embedPng/embedJpg 失败导致页面缺失；或 doc.save() 未完整写入',
      '确认所有页面均 embed 成功后再 addPage，并对 doc.save() 的字节做结构校验');

    /* ---------- 3. 取消路径：AbortError 静默 ---------- */
    await page.evaluate(() => { window.__resetLog(); window.__setPicker('abort'); });
    await page.click('#btnZip');
    await page.waitForFunction('window.__log.pickerCalls >= 1', { timeout: 10000 });
    await page.click('#btnPdf');
    // PDF 合成较慢，必须等第二次 picker 调用落地，避免异步残留污染下一用例
    await page.waitForFunction('window.__log.pickerCalls >= 2', { timeout: 60000 });
    await new Promise(r => setTimeout(r, 300));
    const cancel = await page.evaluate(() => ({
      pickerCalls: window.__log.pickerCalls,
      writes: window.__log.writes.length,
      anchors: window.__log.anchors.slice(),
      toasts: window.__log.toasts.slice()
    }));
    const cancelBadToast = cancel.toasts.filter(t => /失败|error|错误/i.test(t));
    addCase('cancel_abort', '取消路径：AbortError 不算失败，不误报、不下载',
      cancel.pickerCalls === 2 && cancel.writes === 0 && cancel.anchors.length === 0 && cancelBadToast.length === 0,
      '确认导出后，stub showSaveFilePicker 抛 name="AbortError" 的错误（模拟用户在保存对话框点取消），依次点击 #btnZip、#btnPdf',
      cancel,
      { pickerCalls: 2, writes: 0, anchors: 0, failureToasts: 0 },
      cancel.toasts,
      'catch 里没有先判断 e.name === "AbortError"，导致取消也被当成异常回退下载或 toast 失败',
      '保留并前置 AbortError 判断，直接 return "canceled"，不进入下载回退与失败提示');

    /* ---------- 4. 非权限异常：普通 Error → 回退下载 + 提示 ---------- */
    await page.evaluate(() => { window.__resetLog(); window.__setPicker('error'); });
    await page.click('#btnZip');
    await page.waitForFunction('window.__log.anchors.length >= 1', { timeout: 10000 });
    await new Promise(r => setTimeout(r, 300));
    const errCase = await page.evaluate(() => ({
      pickerCalls: window.__log.pickerCalls,
      writes: window.__log.writes.length,
      anchors: window.__log.anchors.slice(),
      toasts: window.__log.toasts.slice()
    }));
    addCase('fallback_on_error', '非权限异常：普通 Error 回退到 <a download> 并出现提示',
      errCase.pickerCalls === 1 && errCase.writes === 0 && errCase.anchors.length === 1 && /\.zip$/i.test(errCase.anchors[0] || '') && errCase.toasts.length >= 1,
      '确认导出后，stub showSaveFilePicker 抛普通 Error("模拟文件写入权限被拒绝")，点击 #btnZip',
      errCase,
      { pickerCalls: 1, writes: 0, anchors: 1, anchorName: '净像_批量修复_*.zip', toast: '至少一条提示' },
      errCase.toasts,
      'catch 吞掉异常后没有走回退分支；或回退时未调用 toast',
      '在 catch 中区分 AbortError 与其他异常，后者必须创建 <a download> 并给出明确提示（建议区分“不支持”与“写入失败”）');

    /* ---------- 5. 浏览器不支持：undefined → 回退下载 + 提示 ---------- */
    await page.evaluate(() => { window.__resetLog(); window.__setPicker('undefined'); });
    await page.click('#btnPdf');
    await page.waitForFunction('window.__log.anchors.length >= 1', { timeout: 10000 });
    await new Promise(r => setTimeout(r, 300));
    const unsupported = await page.evaluate(() => ({
      hasPicker: typeof window.showSaveFilePicker,
      pickerCalls: window.__log.pickerCalls,
      writes: window.__log.writes.length,
      anchors: window.__log.anchors.slice(),
      toasts: window.__log.toasts.slice()
    }));
    addCase('fallback_unsupported', '浏览器不支持：showSaveFilePicker 为 undefined 时回退下载并提示',
      unsupported.hasPicker === 'undefined' && unsupported.pickerCalls === 0 && unsupported.writes === 0 && unsupported.anchors.length === 1 && /\.pdf$/i.test(unsupported.anchors[0] || '') && unsupported.toasts.length >= 1,
      '确认导出后，把 window.showSaveFilePicker 设为 undefined，点击 #btnPdf',
      unsupported,
      { hasPicker: 'undefined', pickerCalls: 0, writes: 0, anchors: 1, anchorName: '净像_批量修复_*.pdf', toast: '至少一条提示' },
      unsupported.toasts,
      'saveBlob 未做能力检测；或不支持分支缺少 toast',
      '保留 if (window.showSaveFilePicker) 能力检测，回退 <a download> 时提示用户可能被 Windows 拦截');

    result.notes.push('提示文案统一从 window.toast 拦截记录；<a download> 的原生 click 被替换，仅记录 download 属性，不产生真实下载文件。');
    result.notes.push('页面报错数：' + result.pageErrors.length + '；外部网络请求数：' + result.networkRequests.length);
  } catch (e) {
    result.fatal = (e && e.stack) || String(e);
    console.log('FATAL ' + result.fatal);
  } finally {
    if (browser) { try { await browser.close(); } catch (e) { /* ignore */ } }
    result.meta.finishedAt = new Date().toISOString();
    result.summary.total = result.cases.length;
    result.summary.passed = result.cases.filter(c => c.status === 'PASS').length;
    result.summary.failed = result.cases.filter(c => c.status === 'FAIL').length;
    fs.writeFileSync(REPORT, JSON.stringify(result, null, 2), 'utf8');
    console.log('\n结果：' + result.summary.passed + ' PASS / ' + result.summary.failed + ' FAIL；报告：' + REPORT);
    process.exitCode = result.summary.failed || result.fatal ? 1 : 0;
  }
})();
