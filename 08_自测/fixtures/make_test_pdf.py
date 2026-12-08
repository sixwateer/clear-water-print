# -*- coding: utf-8 -*-
"""生成 10 页测试 PDF（纯标准库，无第三方依赖）。

用途：验收「拆页 → 全页框选 → 批量修复 → 导出 ZIP / PDF」全流程。
每页结构：浅灰底 + 若干深灰文字条 + 页脚深蓝色带 + 右下白色水印文字，
水印与背景对比明显，便于验证“框一次、全页同步”和去除效果。
"""
import sys
import zlib
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE / "test_10pages.pdf"

PAGES = 10
W, H = 595, 842


def esc(s: str) -> str:
    return s.replace("\\", r"\\").replace("(", r"\(").replace(")", r"\)")


def page_stream(i: int) -> bytes:
    """第 i 页（从 1 开始）的内容流。"""
    ops = []
    ops.append("q")
    # 页面底色
    ops.append("0.95 0.95 0.96 rg 0 0 %d %d re f" % (W, H))
    # 标题
    ops.append("0.16 0.20 0.26 rg")
    ops.append("BT /F2 22 Tf 56 %d Td (%s) Tj ET" % (H - 64, esc("Final Report - Lecture %02d" % i)))
    ops.append("BT /F1 11 Tf 56 %d Td (%s) Tj ET" % (H - 88, esc("NetImage Batch Test Document 2026")))
    # 正文文字条（模拟段落）
    ops.append("0.45 0.48 0.53 rg")
    y = H - 130
    n = 14
    for k in range(n):
        wbar = 480 - (k % 5) * 40
        ops.append("56 %d %.1f 9 re f" % (y, wbar))
        y -= 26
    # 页脚色带（深蓝）
    ops.append("0.16 0.24 0.42 rg 0 0 %d 96 re f" % W)
    ops.append("1 1 1 rg")
    ops.append("BT /F1 10 Tf 56 34 Td (%s) Tj ET" % esc("INTERNAL DOC - PAGE %02d/%02d" % (i, PAGES)))
    # 右下角白色水印：正是要被去掉的目标
    ops.append("BT /F2 20 Tf 300 56 Td (%s) Tj ET" % esc("INTERNAL USE ONLY 2026"))
    ops.append("BT /F1 9 Tf 420 42 Td (%s) Tj ET" % esc("CONFIDENTIAL · DO NOT DISTRIBUTE"))
    ops.append("Q")
    return ("\n".join(ops)).encode("latin-1")


def build() -> bytes:
    objs = {}          # obj number -> bytes
    # 1 catalog, 2 pages, 3 font F1, 4 font F2
    page_ids = []
    next_id = 5
    for i in range(1, PAGES + 1):
        content = page_stream(i)
        comp = zlib.compress(content)
        cid = next_id; next_id += 1
        pid = next_id; next_id += 1
        objs[cid] = (b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(comp)) + comp + b"\nendstream"
        objs[pid] = ("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] "
                     "/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> "
                     "/Contents %d 0 R >>" % (W, H, cid)).encode()
        page_ids.append(pid)

    objs[1] = b"<< /Type /Catalog /Pages 2 0 R >>"
    kids = " ".join("%d 0 R" % p for p in page_ids)
    objs[2] = ("<< /Type /Pages /Count %d /Kids [%s] >>" % (PAGES, kids)).encode()
    objs[3] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
    objs[4] = b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>"

    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for num in sorted(objs):
        offsets[num] = len(out)
        out += b"%d 0 obj\n" % num + objs[num] + b"\nendobj\n"
    xref = len(out)
    total = max(objs) + 1
    out += b"xref\n0 %d\n" % total
    out += b"0000000000 65535 f \n"
    for num in range(1, total):
        out += b"%010d 00000 n \n" % offsets.get(num, 0)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (total, xref)
    return bytes(out)


if __name__ == "__main__":
    data = build()
    OUT.write_bytes(data)
    print(f"已生成 {OUT.name}：{len(data)/1024:.0f} KB，{PAGES} 页，A4 {W}×{H} pt")
