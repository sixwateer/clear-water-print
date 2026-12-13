# -*- coding: utf-8 -*-
"""把「PDF / 多页批量（增强版 C）」装配成单文件 HTML。

设计要点
--------
1. 永远从**权威基准**（版本库 v1.0 里的普通版快照）出发构建，保证幂等：
   重复执行结果完全一致，不会把改动叠加上去。
2. 第三方库（pdf.js / JSZip / pdf-lib）与 pdf.js 的 worker 源码全部内联，
   双击 file:// 打开、断网也能用，不请求任何网络资源。
3. 以权威基准为母版做"拼接"；单图算法与移动兼容补丁在构建期由 patch_sources.py
   以唯一锚点文本替换注入，基准文件本身保持只读、不被直接改写。

用法：
    python "02_HTML版/build/build_batch.py"
    python "02_HTML版/build/build_batch.py" --no-publish   # 只生成，不同步 Pages
"""
import argparse
import hashlib
import shutil
import sys
from pathlib import Path

from patch_sources import patch_algorithm, patch_lama, patch_faint

HERE = Path(__file__).resolve().parent          # 02_HTML版/build
HTML_DIR = HERE.parent                          # 02_HTML版
ROOT = HTML_DIR.parent                          # 项目根

BASE = ROOT / "00_使用指南/版本库/v1.0_基准_20261208/净像去水印_普通版_双击即用.html"
VENDOR = HTML_DIR / "vendor"
OUT = HTML_DIR / "净像去水印_普通版_双击即用.html"
COPY = HTML_DIR / "净像去水印_普通版_双击即用(2).html"

LIB_FILES = [
    ("pdf.min.js", "pdf.js 2.16.105 · Apache-2.0 · 逐页渲染 PDF"),
    ("jszip.min.js", "JSZip 3.10.1 · MIT · 打包 ZIP"),
    ("pdf-lib.min.js", "pdf-lib 1.17.1 · MIT · 合成 PDF"),
]
WORKER = "pdf.worker.min.js"


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8")


def sha8(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()[:8]


def kb(p: Path) -> float:
    return p.stat().st_size / 1024


def inject_once(html: str, anchor: str, payload: str, where: str) -> str:
    """在 anchor 前/后插入 payload，并确保锚点唯一，避免插错位置。"""
    n = html.count(anchor)
    if n != 1:
        raise SystemExit(f"[失败] 锚点出现 {n} 次（应为 1 次）：{anchor[:60]!r}")
    if where == "before":
        return html.replace(anchor, payload + anchor, 1)
    return html.replace(anchor, anchor + payload, 1)


def build() -> Path:
    if not BASE.exists():
        raise SystemExit(f"[失败] 找不到权威基准：{BASE}")
    for name, _ in LIB_FILES:
        if not (VENDOR / name).exists():
            raise SystemExit(f"[失败] 缺少库文件：{VENDOR / name}")
    if not (VENDOR / WORKER).exists():
        raise SystemExit(f"[失败] 缺少 worker：{VENDOR / WORKER}")

    raw = BASE.read_bytes().decode("utf-8")
    crlf = "\r\n" in raw
    html = raw.replace("\r\n", "\n")   # 统一用 LF 组装，最后再还原成基准的换行风格

    # 2.5) 构建期注入：算法触边修复 + 单图移动兼容（基准保持只读）
    html = patch_algorithm(html)
    # 2.55) 构建期注入：LaMa AI 修复的文案 + 下拉选项（基准保持只读）
    html = patch_lama(html)
    # 2.56) 构建期注入：faint 浅灰淡水印框架的文案 + 下拉选项 + 批量提示（基准保持只读）
    html = patch_faint(html)

    css = read(HERE / "batch_style.css")
    css2 = read(HERE / "flow_style.css")
    ui = read(HERE / "batch_ui.html")
    ui2 = read(HERE / "flow_ui.html")
    panel2 = read(HERE / "flow_panel.html")
    preview = read(HERE / "preview_section.html")
    module = read(HERE / "batch_module.js")
    gate = read(HERE / "flow_gate.js")

    # 1) 样式
    html = html.replace("</style>", "\n" + css + "\n" + css2 + "\n</style>", 1)

    # 2) 模式切换 tab（放在上传区之上）
    tabs = ("        <div class=\"mode-tabs\" role=\"tablist\" aria-label=\"处理模式\">\n"
            "          <button class=\"mode-tab active\" id=\"modeTabSingle\" type=\"button\" role=\"tab\">单张图片</button>\n"
            "          <button class=\"mode-tab\" id=\"modeTabBatch\" type=\"button\" role=\"tab\">PDF / 多页批量"
            "<span class=\"tab-new\">新</span></button>\n"
            "        </div>\n\n" + ui2)
    html = inject_once(html, '        <div class="dropzone" id="dropzone">', tabs, "before")

    # 3) 批量面板（放在画布编辑器之上）
    html = inject_once(html, '        <div class="editor" id="editor">', ui + "\n", "before")

    # 3.35) 批量预览卡片：沿用单图对比区的版式（插在帮助区之前）
    html = inject_once(html, '  <section class="help">', preview, "before")

    # 3.4) 补一句场景建议：纯色浅底上的角标/细字，快速填充比智能修复更干净（实测结论）
    md_old = "average: '直接取边缘颜色平铺填充，速度最快，适合面积很小、背景单一的水印。',"
    md_new = ("average: '直接取边缘颜色平铺填充，速度最快，适合面积很小、背景单一的水印；"
              "纯色浅底上的角标、细字标识用它最干净。',")
    if html.count(md_old) == 1:
        html = html.replace(md_old, md_new, 1)

    # 3.5) 下载闸门：按钮默认禁用，确认后才启用；补“确认”按钮与提示
    dl_old = '<button class="btn-primary" style="width:auto;padding:12px 28px" onclick="downloadResult()">'
    dl_new = ('<button class="btn-primary" id="btnDownload" style="width:auto;padding:12px 28px" '
              'onclick="downloadResult()" disabled>')
    if html.count(dl_old) != 1:
        raise SystemExit("[失败] 下载按钮锚点不唯一")
    html = html.replace(dl_old, dl_new, 1)

    next_old = '<button class="tool" style="padding:12px 24px" onclick="resetAll()">处理下一张</button>'
    next_new = ('<button class="btn-primary" id="btnConfirm" type="button" '
                'style="width:auto;padding:12px 28px;display:none">确认满意，启用下载</button>\n'
                '          ' + next_old + '\n'
                '          <div class="dl-hint" id="dlHint"></div>')
    if html.count(next_old) != 1:
        raise SystemExit("[失败] 结果区锚点不唯一")
    html = html.replace(next_old, next_new, 1)

    # 3.6) 图标替换面板（放在“开始修复”按钮所在区块之前）
    panel_anchor = ('      <div class="panel-section">\n'
                    '        <button class="btn-primary" id="btnProcess" disabled>')
    if html.count(panel_anchor) != 1:
        raise SystemExit("[失败] 修复设置面板锚点不唯一")
    html = html.replace(panel_anchor, panel2 + panel_anchor, 1)

    # 4) 第三方库：放在**主脚本之后、批量模块之前**
    #    这样文档里第一个 <script> 仍是修复算法本体，既有测试的抽取方式不受影响
    libs = []
    for name, note in LIB_FILES:
        libs.append(f"<!-- {note} -->\n<script>\n{read(VENDOR / name)}\n</script>\n")
    lib_payload = ("<!-- ===== 第三方库（内联，保证双击 file:// 离线可用；均为 MIT/Apache-2.0） ===== -->\n"
                   + "".join(libs))
    html = inject_once(html, "</body>", "\n" + lib_payload, "before")

    # 5) pdf.js worker 源码（text/plain，运行时转 Blob URL，不参与主线程解析）
    worker_src = read(VENDOR / WORKER)
    if "</script" in worker_src.lower():
        raise SystemExit("[失败] worker 源码含 </script，需改为 base64 内联")
    worker_tag = (f'<script id="pdfWorkerSrc" type="text/plain">\n{worker_src}\n</script>\n')
    html = inject_once(html, "</body>", "\n" + worker_tag, "before")

    # 5.5) LaMa AI 修复引擎（可选 HQ；模型运行时按需下载，加载期绝不联网）
    lama = read(HERE / "lama_engine.js")
    if "</script" in lama.lower():
        raise SystemExit("[失败] lama_engine.js 含 </script，需改写为运行时拼接")
    lama_tag = ("<!-- ===== LaMa AI 修复引擎（可选 HQ 增强；默认关闭，运行时按需下载模型） ===== -->\n"
                "<script>\n" + lama + "\n</script>\n")
    html = inject_once(html, "</body>", "\n" + lama_tag, "before")

    # 5.6) 浅灰淡水印修复引擎（framework=faint；与后端同口径，保深色数字）
    faint = read(HERE / "faint_engine.js")
    if "</script" in faint.lower():
        raise SystemExit("[失败] faint_engine.js 含 </script，需改写为运行时拼接")
    faint_tag = ("<!-- ===== 浅灰淡水印修复引擎（framework=faint；保深色数字逐字节不变） ===== -->\n"
                 "<script>\n" + faint + "\n</script>\n")
    html = inject_once(html, "</body>", "\n" + faint_tag, "before")

    # 6) 批量模块（必须在主脚本之后，才能复用 CONFIG / S / smartFill 等）
    mod_tag = ("<!-- ===== PDF / 多页批量模式（增强版 C） ===== -->\n<script>\n" + module + "\n</script>\n")
    html = inject_once(html, "</body>", mod_tag, "before")

    # 7) 流程闸门（状态提示 + 下载锁 + 图标替换），必须在批量模块之后包装
    gate_tag = ("<!-- ===== 交付流程状态机：预览确认后才可下载 ===== -->\n<script>\n" + gate + "\n</script>\n")
    html = inject_once(html, "</body>", gate_tag, "before")

    if crlf:
        html = html.replace("\n", "\r\n")
    OUT.write_bytes(html.encode("utf-8"))

    # 校验：关键元素都存在且各出现一次
    for key in ['id="modeTabBatch"', 'id="batchInput"', 'id="pageStrip"', 'id="btnBatchRun"',
                'id="btnZip"', 'id="btnPdf"', 'id="pdfWorkerSrc"', "window.__JXB",
                'id="stateBar"', 'id="btnDownload"', 'id="btnConfirm"', 'id="iconInput"',
                "id=\"btnIconPick\""]:
        if html.count(key) != 1:
            raise SystemExit(f"[失败] 关键元素缺失或重复：{key}")
    for key in ['function smartFill', 'function repair(', 'function sharpen']:
        if key not in html:
            raise SystemExit(f"[失败] 单图算法被破坏：找不到 {key}")
    if 'window.__JX_HQ__' not in html:
        raise SystemExit("[失败] LaMa 引擎未注入：找不到 window.__JX_HQ__")
    if 'window.__JX_FAINT__' not in html:
        raise SystemExit("[失败] faint 引擎未注入：找不到 window.__JX_FAINT__")
    if html.count('id="faintBatchTip"') != 1:
        raise SystemExit("[失败] 批量 faint 场景提示缺失或重复")
    return OUT


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-publish", action="store_true", help="不同步到 docs/index.html")
    args = ap.parse_args()

    out = build()
    shutil.copyfile(out, COPY)
    print(f"[生成] {out.name}  {kb(out):.0f} KB  sha {sha8(out)}")
    print(f"[同步] {COPY.name}（与主文件同 MD5）")

    if not args.no_publish:
        import subprocess
        r = subprocess.run([sys.executable, str(HTML_DIR / "发布到Pages.py")],
                           capture_output=True, text=True)
        print(r.stdout.strip() or r.stderr.strip())

    print(f"[校验] 单文件 {kb(OUT):.0f} KB，含 pdf.js / JSZip / pdf-lib / worker，可离线双击运行")
    return 0


if __name__ == "__main__":
    sys.exit(main())
