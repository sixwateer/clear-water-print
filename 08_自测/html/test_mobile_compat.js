/* ============================================================
   净像 · 移动端补丁独立验证（只读生产文件）
   ------------------------------------------------------------
   仅写：08_自测/html/test_mobile_compat.js（本文件）
        08_自测/html/report_mobile_compat.json
   运行：node D:/去水印/08_自测/html/test_mobile_compat.js
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const puppeteer = require('D:/去水印/08_自测/_tools/node_modules/puppeteer-core');

const HTML = 'D:/去水印/02_HTML版/净像去水印_普通版_双击即用.html';
const PDF = 'D:/去水印/08_自测/fixtures/test_10pages.pdf';
const OUT = 'D:/去水印/08_自测/html/report_mobile_compat.json';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const pageErrors = [];
const consoleErrors = [];
const cases = [];

function ok(cond, msg) { if (!cond) throw new Error(msg); }
function stamp() { return new Date().toISOString(); }

async function runCase(id, title, fn) {
  const rec = { id, title, status: 'FAIL', startedAt: stamp() };
  try {
    rec.evidence = await fn();
    rec.status = 'PASS';
    console.log('[PASS] ' + id + ' ' + title);
  } catch (e) {
    rec.error = (e && e.stack) || String(e);
    console.log('[FAIL] ' + id + ' ' + title + ' :: ' + (e && e.message || e));
  }
  rec.finishedAt = stamp();
  cases.push(rec);
}

(async () => {
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
      '--disable-background-networking', '--disable-extensions', '--mute-audio']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  page.on('pageerror', e => pageErrors.push(String(e && e.message || e)));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  // 在页面脚本执行前挂桩：记录 <a download> 点击、Blob URL、60s 定时器；阻止真实下载。
  await page.evaluateOnNewDocument(() => {
    window.__mob = { anchors: [], objectUrls: [], revoked: [], timers: [] };
    const oc = URL.createObjectURL.bind(URL);
    URL.createObjectURL = function (obj) {
      const u = oc(obj);
      window.__mob.objectUrls.push({ url: u, type: obj && obj.type, size: obj && obj.size, at: Date.now() });
      return u;
    };
    const or = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = function (u) {
      window.__mob.revoked.push({ url: u, at: Date.now() });
      return or(u);
    };
    const ac = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.download) {
        window.__mob.anchors.push({
          href: this.href,
          download: this.download,
          connected: this.isConnected,
          parentTag: this.parentElement ? this.parentElement.tagName : null,
          at: Date.now()
        });
        return;
      }
      return ac.call(this);
    };
    const st = window.setTimeout.bind(window);
    window.setTimeout = function (fn, delay) {
      const args = Array.prototype.slice.call(arguments, 2);
      const rec = { delay: delay, fn: fn, args: args, fired: false };
      rec.id = st(function () { rec.fired = true; return fn.apply(window, args); }, delay);
      window.__mob.timers.push(rec);
      return rec.id;
    };
  });

  await page.goto(pathToFileURL(HTML).href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction('typeof window.__JXB === "object" && typeof window.loadExample === "function"', { timeout: 30000 });

  // ---- 1. 单图下载 ----
  await runCase('M1', '单图下载：blob: URL + 挂载 DOM + 文件名 + 60s revoke', async () => {
    await page.evaluate(() => { window.loadExample(0); });
    await page.waitForFunction('document.getElementById("fileInfo").textContent.indexOf("内置示例") === 0', { timeout: 10000 });
    await page.evaluate(() => {
      window.eval('S.rects=[{x:40,y:40,w:90,h:40}]; S.resultData=repair(); showResult(S.resultData);');
      window.__JX_FLOW_SET('done');
    });
    await page.evaluate(() => { document.getElementById('btnDownload').click(); });
    await page.waitForFunction('window.__mob.anchors.length > 0', { timeout: 5000 });
    const before = await page.evaluate(() => {
      const a = window.__mob.anchors[window.__mob.anchors.length - 1];
      const t = window.__mob.timers.filter(x => x.delay === 60000).pop();
      const u = window.__mob.objectUrls.filter(x => x.url === a.href).pop();
      return { anchor: a, timerDelay: t && t.delay, timerIndex: window.__mob.timers.indexOf(t), urlRec: u,
        resultDataPrefix: window.eval('S.resultData.slice(0,22)') };
    });
    ok(before.anchor.href.indexOf('blob:') === 0, 'href 不是 blob:，实际=' + before.anchor.href.slice(0, 40));
    ok(before.anchor.download === '净像_修复结果.png', '文件名错误：' + before.anchor.download);
    ok(before.anchor.connected === true, '点击时 <a> 未挂载到 DOM');
    ok(before.anchor.parentTag === 'BODY', '点击时父节点不是 BODY：' + before.anchor.parentTag);
    ok(!!before.urlRec && before.urlRec.type === 'image/png', 'createObjectURL 未记录 image/png Blob');
    ok(before.timerDelay === 60000, '未发现 60000ms 的 revoke 定时器');
    // 手动触发该 60s 回调以验证 revoke/remove 行为（避免真的等待 60 秒）。
    const after = await page.evaluate(idx => {
      window.__mob.timers[idx].fn();
      const a = window.__mob.anchors[window.__mob.anchors.length - 1];
      return {
        revoked: window.__mob.revoked.some(x => x.url === a.href),
        stillConnected: !!document.body.querySelector('a[download="净像_修复结果.png"]')
      };
    }, before.timerIndex);
    ok(after.revoked, '60s 回调未调用 URL.revokeObjectURL');
    ok(!after.stillConnected, '60s 回调未移除 <a> 节点');
    return { before, after, note: '60s 定时器以手动触发回调方式验证，已断言 delay=60000' };
  });

  // ---- 2. file.type 为空的图片 ----
  await runCase('M2', '空 MIME + .png 文件名：单图与批量均接受', async () => {
    const fileInfo = await page.evaluate(async () => {
      const c = document.createElement('canvas'); c.width = 12; c.height = 12;
      const x = c.getContext('2d'); x.fillStyle = '#e91e63'; x.fillRect(0, 0, 12, 12);
      const blob = await (await fetch(c.toDataURL('image/png'))).blob();
      const f = new File([blob], 'empty_mime.png', { type: '' });
      window.__emptyPng = f;
      return { name: f.name, type: f.type, size: f.size };
    });
    ok(fileInfo.type === '', '构造的 File.type 不是空字符串');
    await page.evaluate(() => { window.loadFile(window.__emptyPng); });
    await page.waitForFunction('document.getElementById("fileInfo").textContent.indexOf("empty_mime.png") >= 0', { timeout: 10000 });
    const single = await page.evaluate(() => ({ fileInfo: document.getElementById('fileInfo').textContent,
      editorActive: document.getElementById('editor').classList.contains('active') }));
    ok(single.fileInfo.indexOf('empty_mime.png') >= 0, '单图未接收空 MIME 图片');
    ok(single.editorActive, '单图编辑器未激活');
    const batch = await page.evaluate(async () => {
      const n = await window.__JXB.loadImageList([window.__emptyPng]);
      const p = window.__JXB.state.pages[0];
      return { count: n, name: p && p.name, w: p && p.w, h: p && p.h };
    });
    ok(batch.count === 1 && /empty_mime\.png/.test(batch.name || ''), '批量未接收空 MIME 图片：' + JSON.stringify(batch));
    return { file: fileInfo, single, batch };
  });

  // ---- 4. 对比滑块触摸（先做，避免批量 run 改变显隐） ----
  await runCase('M4', '对比滑块 touchmove 阻止默认、touchend/touchcancel 复位、页面不滚动', async () => {
    const synth = await page.evaluate(() => {
      function simulate(boxId) {
        const box = document.getElementById(boxId);
        const sec = box && box.closest('.compare-section');
        if (sec) sec.classList.add('active');
        if (!box || !box.getBoundingClientRect().width) return { error: 'box 宽度为 0' };
        const r = box.getBoundingClientRect();
        const mkTouch = () => new Touch({ identifier: 7, target: box,
          clientX: r.left + r.width / 2, clientY: r.top + Math.min(60, r.height / 2) });
        const ev = type => new TouchEvent(type, { bubbles: true, cancelable: true,
          touches: type === 'touchend' || type === 'touchcancel' ? [] : [mkTouch()],
          targetTouches: type === 'touchend' || type === 'touchcancel' ? [] : [mkTouch()],
          changedTouches: [mkTouch()] });
        box.dispatchEvent(ev('touchstart'));
        const move1 = ev('touchmove'); window.dispatchEvent(move1);
        const activePrevented = move1.defaultPrevented;
        window.dispatchEvent(ev('touchend'));
        const move2 = ev('touchmove'); window.dispatchEvent(move2);
        const afterEndPrevented = move2.defaultPrevented;
        box.dispatchEvent(ev('touchstart'));
        window.dispatchEvent(ev('touchcancel'));
        const move3 = ev('touchmove'); window.dispatchEvent(move3);
        const afterCancelPrevented = move3.defaultPrevented;
        return { boxWidth: r.width, activePrevented, afterEndPrevented, afterCancelPrevented };
      }
      return { single: simulate('compareBox'), batch: simulate('bpBox') };
    });
    ok(synth.single.activePrevented === true, '单图滑块 touchmove 未 preventDefault');
    ok(synth.single.afterEndPrevented === false, '单图滑块 touchend 后 dragging 未复位');
    ok(synth.single.afterCancelPrevented === false, '单图滑块 touchcancel 后 dragging 未复位');
    ok(synth.batch.activePrevented === true, '批量滑块 touchmove 未 preventDefault');
    ok(synth.batch.afterEndPrevented === false, '批量滑块 touchend 后 bpDrag 未复位');
    ok(synth.batch.afterCancelPrevented === false, '批量滑块 touchcancel 后 bpDrag 未复位');

    // CDP 真实触摸手势：确认拖拽不带动页面滚动
    const client = await page.target().createCDPSession();
    await client.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const el = await page.$('#compareBox');
    await el.scrollIntoView();
    const box = await el.boundingBox();
    const beforeY = await page.evaluate(() => window.scrollY);
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + Math.min(80, box.height / 2));
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 4; i++) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + i * 18, y }] });
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const afterY = await page.evaluate(() => window.scrollY);
    const scroll = { beforeY, afterY, delta: afterY - beforeY, x, y };
    ok(Math.abs(scroll.delta) <= 2, 'CDP 触摸拖拽导致页面滚动：' + JSON.stringify(scroll));
    await client.detach();
    return { synth, scroll };
  });

  // ---- 3/5/6. PDF 空 arrayBuffer 兜底 + MAX_SIDE + run ----
  await runCase('M3M5M6', '删除 File.arrayBuffer 后 PDF 拆 10 页；MAX_SIDE<=1800；批量 run', async () => {
    const pdfB64 = fs.readFileSync(PDF).toString('base64');
    const env = await page.evaluate(() => ({
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      coarse: !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches),
      deviceMemory: navigator.deviceMemory || null,
      hadArrayBuffer: typeof File.prototype.arrayBuffer
    }));
    const load = await page.evaluate(async b64 => {
      const bin = atob(b64); const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      const f = new File([u8], 'test_10pages.pdf', { type: 'application/pdf' });
      // File 自身通常没有 arrayBuffer，它继承自 Blob.prototype；要让 f.arrayBuffer 消失必须删 Blob 上的实现。
      const orig = Blob.prototype.arrayBuffer;
      const before = { file: typeof File.prototype.arrayBuffer, blob: typeof Blob.prototype.arrayBuffer,
        ownOnFile: Object.prototype.hasOwnProperty.call(File.prototype, 'arrayBuffer') };
      delete Blob.prototype.arrayBuffer;
      const after = { file: typeof File.prototype.arrayBuffer, blob: typeof Blob.prototype.arrayBuffer,
        instance: typeof f.arrayBuffer };
      const count = await window.__JXB.loadImageList([f]);
      const expectedMaxSide = ((window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
        Math.min(window.innerWidth || 9999, window.innerHeight || 9999) < 700 ||
        (navigator.deviceMemory && navigator.deviceMemory <= 4)) ? 1800 : 2600;
      const pages = window.__JXB.state.pages.map(p => ({ w: p.w, h: p.h, name: p.name }));
      Blob.prototype.arrayBuffer = orig;
      return { before, after, restored: typeof File.prototype.arrayBuffer, count, expectedMaxSide, pages,
        maxSideObserved: Math.max.apply(null, pages.map(p => Math.max(p.w, p.h))) };
    }, pdfB64);
    ok(load.before.file === 'function' && load.before.ownOnFile === false,
      '前置条件不符：File.arrayBuffer 应为继承得到的方法：' + JSON.stringify(load.before));
    ok(load.after.instance === 'undefined', 'f.arrayBuffer 未消失，FileReader 兜底未被触发：' + JSON.stringify(load.after));
    ok(load.restored === 'function', 'Blob.prototype.arrayBuffer 未恢复');
    ok(load.count === 10, 'PDF 拆页数不是 10：' + load.count);
    ok(load.expectedMaxSide === 1800, '窄视口下 MAX_SIDE 期望值不是 1800：' + load.expectedMaxSide);
    ok(load.maxSideObserved <= 1800, '拆页最长边超过 1800：' + load.maxSideObserved);

    const run = await page.evaluate(async () => {
      document.getElementById('authCheck').checked = true;
      window.__JXB.setCanonical([{ x: 0.45, y: 0.87, w: 0.5, h: 0.09 }]);
      const t0 = performance.now();
      const r = await window.__JXB.run();
      return Object.assign(r, { wallMs: Math.round(performance.now() - t0),
        reportedMs: window.__JXB.state.ms });
    });
    ok(run.pages === 10, '批量页数不是 10：' + run.pages);
    ok(run.ok === 10, '批量成功页不是 10：' + run.ok);
    ok(run.reportedMs > 0, '批量耗时未记录');

    // 10 页夹具原始页面仅 595x842pt，MAX_SIDE=1800/2600 都会命中 scale=2，无法区分。
    // 用 pdf-lib 在内存中造一张 1200x1600pt 的大页：1800 档应得到 1350x1800，2600 档会得到 1950x2600。
    const probe = await page.evaluate(async () => {
      const doc = await PDFLib.PDFDocument.create();
      doc.addPage([1200, 1600]);
      const bytes = await doc.save();
      const u8 = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) u8[i] = bytes[i];
      await window.__JXB.loadPdfBytes(u8, 'probe-large');
      const p = window.__JXB.state.pages[0];
      return { w: p.w, h: p.h, maxSide: Math.max(p.w, p.h) };
    });
    ok(probe.maxSide <= 1800, '大页探针拆页超过 1800：' + JSON.stringify(probe));
    ok(probe.maxSide >= 1700, '大页探针未触发降档缩放（疑似仍为 2600 档）：' + JSON.stringify(probe));
    return { env, load: Object.assign({}, load, { pages: load.pages.slice(0, 2).concat([{ note: '共10页，仅列前2页' }]) }),
      run, probe, pageErrors: pageErrors.slice(), consoleErrors: consoleErrors.slice() };
  });

  await browser.close();

  const report = {
    meta: {
      generatedAt: stamp(),
      html: HTML,
      fixture: PDF,
      viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
      browser: 'Chrome (puppeteer-core, headless=new)',
      note: '仅新建本测试脚本与报告；未修改生产文件。<a download> 点击被拦截，不产生真实落盘下载；60s revoke 通过手动触发已断言的 60000ms 回调验证。File.arrayBuffer 在 Chrome 中继承自 Blob.prototype，故删除 Blob.prototype.arrayBuffer 以模拟旧 WebView 缺失。'
    },
    summary: {
      total: cases.length,
      pass: cases.filter(c => c.status === 'PASS').length,
      fail: cases.filter(c => c.status === 'FAIL').length,
      failedIds: cases.filter(c => c.status === 'FAIL').map(c => c.id),
      pageErrorCount: pageErrors.length,
      consoleErrorCount: consoleErrors.length
    },
    cases,
    pageErrors,
    consoleErrors,
    limitations: [
      '桌面 Chrome 的 390px + hasTouch 模拟不等同于 QQ 浏览器 X5 真机；',
      '真实下载未落盘，验证的是 <a download> 的属性、DOM 挂载与 revoke 行为；',
      'CDP 合成触摸用于页面滚动断言，合成 TouchEvent 用于 defaultPrevented 与状态复位断言。',
      '10 页夹具原始页仅 595x842pt，1800/2600 两档都会命中 scale=2；另用内存生成的 1200x1600pt 大页探针验证窄视口降档确实生效（实测 1350x1800）。'
    ]
  };
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');
  console.log('\nSUMMARY ' + JSON.stringify(report.summary));
  console.log('REPORT ' + OUT);
  process.exit(report.summary.fail ? 1 : 0);
})().catch(e => {
  console.error('FATAL', e);
  const report = { meta: { generatedAt: stamp(), html: HTML }, summary: { total: cases.length, fail: cases.length + 1, fatal: String(e && e.stack || e) }, cases, pageErrors, consoleErrors };
  try { fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8'); } catch (_) {}
  process.exit(1);
});
