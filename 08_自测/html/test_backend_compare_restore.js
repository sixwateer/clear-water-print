/* 后端版效果对比区恢复测试（用户截图"对比不见了"）
   场景：先 PDF/批量处理（compareBox 被隐藏）→ 单图修复 → 对比区必须恢复显示。
   验证 showResult 恢复 compareBox/handle display，且 before/after 图正确设置。
   运行：node 08_自测/html/test_backend_compare_restore.js */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');
const ROOT = path.resolve(__dirname, '../..');
const HTML = path.join(ROOT, '02_HTML版/原始原型_对接后端版.html');
const html = fs.readFileSync(HTML, 'utf8');
const m = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(m, '未找到页面脚本');
const code = m[1] + '\n;globalThis.__showResult=showResult;globalThis.__S=S;globalThis.__setBase=function(v){baseImage=v};';

let pass = 0, fail = 0;
function ok(name, cond, msg) {
  if (cond) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (msg ? '  -> ' + msg : '')); }
}

function makeEl(id) {
  return {
    id, style: {}, dataset: {}, value: '', textContent: '', innerHTML: '',
    width: 720, height: 480, src: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, getContext() { return new Proxy({}, { get: () => () => {} }); },
    getBoundingClientRect() { return { left: 0, top: 0, width: 720, height: 480 }; },
    click() {}, scrollIntoView() {}, removeAttribute() {}, querySelector() { return makeEl('inner'); }
  };
}
const els = {};
const document = {
  getElementById(id) { return els[id] || (els[id] = makeEl(id)); },
  querySelector() { return makeEl('q'); }, querySelectorAll() { return []; },
  createElement() { return makeEl('tmp'); }
};
const sandbox = {
  document, window: { addEventListener() {}, scrollTo() {} },
  console: { log() {}, warn() {}, error() {} },
  setTimeout, clearTimeout, Math, Date, JSON, Object, Array, String, Number,
  Boolean, RegExp, Error, parseInt, parseFloat, isNaN, Uint8Array, Uint8ClampedArray,
  Float32Array, Uint32Array, Promise,
  AbortSignal: { timeout() { return {}; } },
  URL: { createObjectURL() { return 'blob:mock'; }, revokeObjectURL() {} },
  Image: class { set src(v) {} }, FileReader: class {},
  FormData: class { append() {} get() {} },
  fetch: async () => ({ ok: true, json: async () => ({ engines: [] }), headers: { get() { return null; } } })
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

// 初始元素
const cb = document.getElementById('compareBox');
const hd = document.getElementById('handle');
const after = document.getElementById('imgAfter');
const before = document.getElementById('imgBefore');
const meta = document.getElementById('resultMeta');
sandbox.__setBase({ src: 'data:image/png;base64,fake' });

// 模拟 PDF/批量处理后的状态：对比区被隐藏
cb.style.display = 'none';
hd.style.display = 'none';
sandbox.__S.resultData = null;

// 单图修复调用 showResult
sandbox.__showResult('blob:after', { framework: 'smart', strict: 'true', effect: 'inpaint' });

ok('compareBox 恢复显示', cb.style.display === 'block', String(cb.style.display));
ok('handle 恢复显示', hd.style.display === '', String(hd.style.display));
ok('imgAfter 设置为修复结果', after.src === 'blob:after', String(after.src));
ok('resultMeta 有内容', meta.innerHTML.length > 0, meta.innerHTML.slice(0, 60));
ok('S.resultData 记录结果', sandbox.__S.resultData === 'blob:after', String(sandbox.__S.resultData));

console.log(`\n合计 ${pass + fail} 项，PASS ${pass}，FAIL ${fail}`);
process.exit(fail ? 1 : 0);
