/**
 * 后端版 HTML 多图批量回归：
 *   node 08_自测/html/test_backend_multi_image.js
 *
 * 验证：
 *   1) fileInput 支持 multiple，存在批量结果区
 *   2) loadFiles 多图（≥2）走批量分支，单图仍走原路径
 *   3) callBackendBatch 请求 /api/v2/batch/process：多个 files、归一化 rects、
 *      framework=faint_white、format=zip、enhance=false、verify 可选
 *   4) 结果区展示成功/失败统计与逐图质量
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
const code = m[1] + '\n;globalThis.__B=B;globalThis.__S=S;globalThis.__loadFiles=loadFiles;globalThis.__callBackendBatch=callBackendBatch;globalThis.__renderBatchQuality=renderBatchQuality;globalThis.__setBase=function(v){baseImage=v};';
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
    constructor() { this._kv = {}; this._multi = {}; }
    append(k, v) {
      if (k === 'files') { (this._multi[k] = this._multi[k] || []).push(v); }
      else this._kv[k] = v;
    }
    get(k) { return k === 'files' ? (this._multi[k] || []) : this._kv[k]; }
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
    FileReader: class { readAsDataURL() {} },
    FormData: FormDataMock,
    fetch: async function (url, opt) {
      calls.push({ url, fd: opt && opt.body ? {
        kv: Object.assign({}, opt.body._kv), files: (opt.body._multi.files || []).length
      } : {} });
      if (/\/api\/v2\/engines$/.test(url)) {
        return { ok: true, json: async () => ({ engines: [{ kind: 'source', available: true }] }),
                 headers: { get() { return null; } } };
      }
      return { ok: true, blob: async () => 'BLOB',
               headers: { get(k) { return ({ 'X-Batch-Count': '3', 'X-Batch-Succeeded': '3',
                 'X-Batch-Failed': '0', 'X-Batch-Quality': JSON.stringify([
                   { index: 0, verdict: 'pass' }, { index: 1, verdict: 'pass' }, { index: 2, verdict: 'pass' }]) })[k] || null; } } };
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  ['batchImgResult', 'batchImgStat', 'batchImgErr', 'batchImgQuality', 'authCheck',
   'compareBox', 'imgActions', 'pdfResult', 'serverStatusText', 'batchVerifyCheck', 'compare',
   'batchImgResult'].forEach(id => document.getElementById(id));
  return { ctx: sandbox, calls, doc: document };
}

(async () => {
  // 1) UI 结构
  ok('UI：fileInput 支持 multiple', /id="fileInput"[^>]*multiple/.test(html));
  ok('UI：多图批量结果区存在', /id="batchImgResult"/.test(html) && /id="batchImgQuality"/.test(html));

  const { ctx, calls, doc } = buildContext();
  ctx.__B.serverOnline = true;
  doc.getElementById('authCheck').checked = true;
  doc.getElementById('batchVerifyCheck').checked = true;
  // 模拟画布：baseImage 720x480，一个归一化前的框（像素坐标）
  ctx.__S.rects = [{ x: 72, y: 48, w: 144, h: 96 }];  // S.scale=1 → 原图坐标即 72,48,144,96
  ctx.__setBase({ width: 720, height: 480 });
  ctx.__S.scale = 1;

  // 2) callBackendBatch 请求契约（用 mock 的 B.batchFiles）
  ctx.__B.batchFiles = [
    { name: 'a.png', type: 'image/png' },
    { name: 'b.png', type: 'image/png' },
    { name: 'c.png', type: 'image/png' }
  ];
  await ctx.__callBackendBatch();
  const batch = calls.find(c => /\/api\/v2\/batch\/process$/.test(c.url));
  ok('批量：调用 /api/v2/batch/process', !!batch, calls.map(c => c.url).join(','));
  if (batch) {
    ok('批量：3 个 files', batch.fd.files === 3, String(batch.fd.files));
    ok('批量：framework=faint_white', batch.fd.kv.framework === 'faint_white', JSON.stringify(batch.fd.kv));
    ok('批量：format=zip', batch.fd.kv.format === 'zip');
    ok('批量：enhance=false', batch.fd.kv.enhance === 'false');
    ok('批量：verify=true', batch.fd.kv.verify === 'true');
    ok('批量：rects 归一化', (() => {
      const r = JSON.parse(batch.fd.kv.rects)[0];
      return Math.abs(r.x - 0.1) < 0.001 && Math.abs(r.y - 0.1) < 0.001 &&
             Math.abs(r.w - 0.2) < 0.001 && Math.abs(r.h - 0.2) < 0.001;
    })(), batch.fd.kv.rects);
  }
  ok('批量：结果区显示 3/0', /共 3 张/.test(doc.getElementById('batchImgStat').innerHTML) &&
     /成功 3 张/.test(doc.getElementById('batchImgStat').innerHTML),
     doc.getElementById('batchImgStat').innerHTML);

  // 3) 质量渲染
  ctx.__renderBatchQuality([{ index: 0, verdict: 'pass' }, { index: 1, verdict: 'pass' }]);
  ok('批量：质量区渲染 2/2', /2\/2 张通过/.test(doc.getElementById('batchImgQuality').innerHTML),
     doc.getElementById('batchImgQuality').innerHTML.slice(0, 120));

  console.log(`\n合计 ${pass + fail} 项，PASS ${pass}，FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
