/**
 * 后端版 HTML 新增能力回归：源头解析链接框 + PDF 多页 + faint 框架
 *   node 08_自测/html/test_backend_source_pdf.js
 *
 * 在 vm 沙箱里加载后端版页面脚本，mock fetch/FormData，验证：
 *   1) UI 含链接框 / PDF accept / faint 框架按钮，FRAMEWORKS 含 faint/faint_white
 *   2) parseSourceFromUrl 调 /api/v2/process 且带 source_url/prefer_engine=source/authorized，无 file
 *   3) handlePdf 调 /api/v2/batch/pdf 且带 dpi/format=zip/framework
 *   4) 未勾选授权时两者都拒绝发请求
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '../..');
const HTML = path.join(ROOT, '02_HTML版/原始原型_对接后端版.html');
const html = fs.readFileSync(HTML, 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(m, '未找到页面脚本');
const code = m[1] + '\n;globalThis.__B=B;globalThis.__FW=FRAMEWORKS;globalThis.__parseSource=parseSourceFromUrl;globalThis.__handlePdf=handlePdf;';

let pass = 0, fail = 0;
function ok(name, cond, msg) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (msg ? '  -> ' + msg : '')); }
}

function makeEl(id) {
  const ctxMock = new Proxy({}, { get: (t, k) => (k === 'measureText' ? function () { return { width: 40 }; } : (k in t ? t[k] : () => {})) });
  return {
    id, style: {}, dataset: {}, value: '', textContent: '', innerHTML: '', disabled: false, checked: false,
    width: 720, height: 480,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, getContext() { return ctxMock; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 720, height: 480 }; },
    click() {}, scrollIntoView() {}, removeAttribute() {}, querySelector() { return makeEl('inner'); }
  };
}
const els = {};
function buildContext() {
  Object.keys(els).forEach(k => delete els[k]);
  const calls = [];
  const document = {
    getElementById(id) { return els[id] || (els[id] = makeEl(id)); },
    querySelector() { return makeEl('q'); }, querySelectorAll() { return []; },
    createElement() { return makeEl('tmp'); }
  };
  const FormDataMock = class {
    constructor() { this._kv = {}; }
    append(k, v) { this._kv[k] = v; }
    get(k) { return this._kv[k]; }
  };
  const sandbox = {
    document, window: { addEventListener() {}, scrollTo() {} },
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, Math, Date, JSON, Object, Array, String, Number,
    Boolean, RegExp, Error, parseInt, parseFloat, isNaN, Uint8Array, Uint8ClampedArray,
    Float32Array, Uint32Array, Promise,
    AbortSignal: { timeout() { return {}; } },
    URL: { createObjectURL() { return 'blob:mock'; }, revokeObjectURL() {} },
    Image: class { set src(v) {} },
    FileReader: class {},
    FormData: FormDataMock,
    fetch: async function (url, opt) {
      calls.push({ url, fd: opt && opt.body ? Object.assign({}, opt.body._kv) : {} });
      if (/\/api\/v2\/engines$/.test(url)) {
        return { ok: true, json: async () => ({ engines: [
          { kind: 'source', available: true }, { kind: 'opencv', available: true }
        ] }), headers: { get() { return null; } } };
      }
      return { ok: true, blob: async () => 'BLOB', json: async () => ({}), headers: { get() { return null; } } };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  // 预创建脚本会用到的元素（DOMContentLoaded 在 vm 中不触发）
  ['sourceUrl', 'btnParseSource', 'authCheck', 'serverStatus', 'serverStatusText',
   'compare', 'resultMeta', 'imgAfter', 'imgBefore', 'handle', 'imgActions', 'pdfResult',
   'pdfStat', 'pdfErr', 'compareBox', 'fileInput'].forEach(id => document.getElementById(id));
  return { ctx: sandbox, calls, doc: document };
}

(async () => {
  // 1) UI 结构与框架定义
  ok('UI：源头解析链接框 + 解析按钮', /id="sourceUrl"/.test(html) && /id="btnParseSource"/.test(html));
  ok('UI：PDF accept + 结果卡片', /accept="image\/\*,application\/pdf"/.test(html) && /id="pdfResult"/.test(html));
  ok('UI：faint / faint_white 框架按钮', /data-key="faint"/.test(html) && /data-key="faint_white"/.test(html));
  const { ctx, calls, doc } = buildContext();
  ok('FRAMEWORKS 含 faint / faint_white', !!(ctx.__FW.faint && ctx.__FW.faint_white));

  // 2) 源头解析：未授权拒绝
  calls.length = 0;
  doc.getElementById('sourceUrl').value = 'https://www.xiaohongshu.com/explore/abc';
  doc.getElementById('authCheck').checked = false;
  await ctx.__parseSource();
  ok('源头解析：未授权不发请求', calls.length === 0, `${calls.length} 次请求`);

  // 3) 源头解析：请求契约
  calls.length = 0;
  doc.getElementById('authCheck').checked = true;
  ctx.__B.serverOnline = true;
  await ctx.__parseSource();
  const src = calls.find(c => /\/api\/v2\/process$/.test(c.url));
  ok('源头解析：调用 /api/v2/process', !!src, calls.map(c => c.url).join(','));
  if (src) {
    ok('源头解析：source_url 正确', src.fd.source_url === 'https://www.xiaohongshu.com/explore/abc', JSON.stringify(src.fd));
    ok('源头解析：prefer_engine=source', src.fd.prefer_engine === 'source');
    ok('源头解析：authorized=true', src.fd.authorized === 'true');
    ok('源头解析：不带 file / rects', !('file' in src.fd) && !('rects' in src.fd));
  }

  // 4) PDF：未授权拒绝
  calls.length = 0;
  doc.getElementById('authCheck').checked = false;
  ctx.__B.serverOnline = true;
  await ctx.__handlePdf({ name: 'notes.pdf', type: 'application/pdf' });
  ok('PDF：未授权不发请求', calls.filter(c => /batch\/pdf/.test(c.url)).length === 0, `${calls.length} 次请求`);

  // 5) PDF：请求契约
  calls.length = 0;
  doc.getElementById('authCheck').checked = true;
  ctx.__B.framework = 'faint_white';
  ctx.__B.strength = 2;
  await ctx.__handlePdf({ name: 'notes.pdf', type: 'application/pdf' });
  const pdf = calls.find(c => /\/api\/v2\/batch\/pdf$/.test(c.url));
  ok('PDF：调用 /api/v2/batch/pdf', !!pdf, calls.map(c => c.url).join(','));
  if (pdf) {
    ok('PDF：dpi=150 / format=zip', pdf.fd.dpi === '150' && pdf.fd.format === 'zip', JSON.stringify(pdf.fd));
    ok('PDF：framework=faint_white', pdf.fd.framework === 'faint_white');
    ok('PDF：rects 留空走逐页自动定位', pdf.fd.rects === '');
    ok('PDF：authorized=true', pdf.fd.authorized === 'true');
  }

  console.log(`\n合计 ${pass + fail} 项，PASS ${pass}，FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
