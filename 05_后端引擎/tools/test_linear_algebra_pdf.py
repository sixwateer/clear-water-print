#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""线性代数 13 页 PDF 去水印端到端测试（识别→定位→faint_white→量化→出图）。

不启 HTTP 服务，直接 import api_v2.batch_pdf（TestClient 语义），把素材库
13 张图合成 PDF，跑 PDF 多页链路，导出 ZIP 逐页 PNG，量化每页：
  - 水印区浅灰残留率（越少越好）
  - 深墨笔画 gray<150 逐字节保真
  - 框外逐字节不变
  - 定位成功率 / 引擎 / 耗时
并生成前后对比拼图供视觉验收。

用法：py -3 tools/test_linear_algebra_pdf.py [--dpi 150] [--framework faint_white]
"""
from __future__ import annotations

import argparse
import asyncio
import io
import json
import sys
import time
import zipfile
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

LIB = ROOT.parent / "06_素材与示例" / "测试输入" / "线性代数笔记_13页"
OUT = ROOT.parent / "08_自测" / "linear_algebra_pdf"
DARK_LO, DARK_HI, STROKE_GRAY = 3, 55, 150


def build_pdf(pages: list[Path], dpi: int) -> tuple[bytes, list[tuple[float, float]]]:
    """把 N 张图按页序合成 PDF，物理尺寸按 dpi 反算 point，保持像素1:1。"""
    import pymupdf
    doc = pymupdf.open()
    sizes = []
    for p in pages:
        with Image.open(p) as im:
            w, h = im.size
            rgb = im.convert("RGB")
        pt_w, pt_h = w * 72.0 / dpi, h * 72.0 / dpi
        sizes.append((pt_w, pt_h))
        pg = doc.new_page(width=pt_w, height=pt_h)
        buf = io.BytesIO()
        rgb.save(buf, format="PNG")
        pg.insert_image(pg.rect, stream=buf.getvalue())
    data = doc.tobytes(garbage=4, deflate=True)
    doc.close()
    return data, sizes


def auto_locate(gray: np.ndarray) -> list[dict] | None:
    h, w = gray.shape[:2]
    x0, y0 = int(w * 0.55), int(h * 0.80)
    sub = gray[y0:, x0:]
    if sub.size == 0:
        return None
    bg = cv2.dilate(sub, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d = bg.astype(np.float32) - sub.astype(np.float32)
    wm = ((d >= DARK_LO) & (d <= DARK_HI) & (sub >= STROKE_GRAY)).astype(np.uint8) * 255
    n, _lab, stats, _ = cv2.connectedComponentsWithStats(wm, 8)
    rects = []
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        bx, by = int(stats[i, cv2.CC_STAT_LEFT]), int(stats[i, cv2.CC_STAT_TOP])
        bw_, bh_ = int(stats[i, cv2.CC_STAT_WIDTH]), int(stats[i, cv2.CC_STAT_HEIGHT])
        ratio = bw_ / max(1, bh_)
        if area >= 300 and ratio >= 1.1 and 25 <= bw_ <= 300 and 12 <= bh_ <= 90:
            blk = sub[by:by + bh_, bx:bx + bw_]
            if float((blk < STROKE_GRAY).mean()) > 0.15:
                continue
            pad = 4
            rects.append({"x": max(0, x0 + bx - pad), "y": max(0, y0 + by - pad),
                          "w": min(w, x0 + bx + bw_ + pad) - max(0, x0 + bx - pad),
                          "h": min(h, y0 + by + bh_ + pad) - max(0, y0 + by - pad)})
    return rects or None


def quantify_pair(src: Image.Image, out: Image.Image) -> dict:
    """整页量化：右下角区域浅灰残留 + 全页深墨笔画保真 + 框外不变。"""
    s = np.asarray(src.convert("RGB")).copy()
    o = np.asarray(out.convert("RGB")).copy()
    sg = cv2.cvtColor(s, cv2.COLOR_RGB2GRAY)
    og = cv2.cvtColor(o, cv2.COLOR_RGB2GRAY)
    h, w = sg.shape[:2]
    roi = np.zeros(sg.shape, bool)
    # 用与 API 完全相同的定位函数，确保"框外"判断与实际 strict_box 一致
    from engines import pdf_watermark
    rects = pdf_watermark.auto_locate(src)
    if rects:
        for r in rects:
            x1, y1 = r["x"], r["y"]
            x2, y2 = min(w, x1 + r["w"]), min(h, y1 + r["h"])
            roi[y1:y2, x1:x2] = True
    else:
        roi[int(h*0.78):, int(w*0.5):] = True
    bg_s = cv2.dilate(sg, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d_s = bg_s.astype(np.float32) - sg.astype(np.float32)
    faint_roi = (d_s >= DARK_LO) & (d_s <= DARK_HI) & (sg >= STROKE_GRAY) & roi
    before = int(faint_roi.sum())
    bg_o = cv2.dilate(og, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d_o = bg_o.astype(np.float32) - og.astype(np.float32)
    after = int(((d_o >= DARK_LO) & (d_o <= DARK_HI) & (og >= STROKE_GRAY) & roi).sum())
    stroke = (sg < STROKE_GRAY)
    stroke_kept = bool(np.array_equal(s[stroke], o[stroke]))
    outside = ~roi
    outside_changed = int(np.any(s[outside] != o[outside], axis=-1).sum())
    return {
        "faint_before": before, "faint_after": after,
        "faint_removed_pct": round(100.0*(before-after)/max(1, before), 2),
        "stroke_pixels": int(stroke.sum()), "stroke_identical": stroke_kept,
        "outside_roi_changed": outside_changed,
        "full_identical": bool(np.array_equal(s, o)),
    }


def make_compare(src: Image.Image, out: Image.Image, rects: list[dict], path: Path):
    h, w = np.asarray(src).shape[:2]
    if rects:
        ux = min(r["x"] for r in rects); uy = min(r["y"] for r in rects)
        ux2 = max(r["x"]+r["w"] for r in rects); uy2 = max(r["y"]+r["h"] for r in rects)
    else:
        ux, uy, ux2, uy2 = int(w*0.5), int(h*0.78), w, h
    pad = 25
    x0, y0 = max(0, ux-pad), max(0, uy-pad)
    x1, y1 = min(w, ux2+pad), min(h, uy2+pad)
    cb = src.crop((x0, y0, x1, y1))
    ca = out.crop((x0, y0, x1, y1))
    scale = max(1, min(5, 1000 // max(1, cb.width)))
    cb = cb.resize((cb.width*scale, cb.height*scale), Image.LANCZOS)
    ca = ca.resize((ca.width*scale, ca.height*scale), Image.LANCZOS)
    cmp = Image.new("RGB", (cb.width*2+14, cb.height), (255,255,255))
    cmp.paste(cb, (0,0)); cmp.paste(ca, (cb.width+14, 0))
    cmp.save(path)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dpi", type=int, default=150)
    ap.add_argument("--framework", default="faint_white")
    args = ap.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    pages = [LIB / f"page{i:02d}.jpg" for i in range(1, 14)]
    pdf_bytes, sizes = build_pdf(pages, args.dpi)
    (OUT / f"test_13pages_{args.dpi}dpi.pdf").write_bytes(pdf_bytes)
    print(f"PDF合成: {len(pdf_bytes)} bytes, {len(sizes)} 页")

    from api_v2 import batch_pdf

    t0 = time.perf_counter()
    # 直接构造 UploadFile
    from starlette.datastructures import UploadFile
    upload = UploadFile(filename="test.pdf", file=io.BytesIO(pdf_bytes))
    resp = await batch_pdf(
        file=upload, rects="", framework=args.framework, prompt="", strength=2,
        enhance=False, face=False, authorized=True, prefer_engine="auto",
        strict_quality=False, strict_box=True, dpi=args.dpi, format="zip",
    )
    elapsed = int((time.perf_counter()-t0)*1000)
    print(f"batch_pdf 返回 status={getattr(resp,'status_code',200)} 耗时={elapsed}ms")

    body = bytes(resp.body)
    hdr = resp.headers
    meta = {k: hdr.get(k) for k in ("X-Pdf-Pages", "X-Succeeded", "X-Failed", "X-Pdf-Errors") if hdr.get(k)}
    print("响应头:", json.dumps(meta, ensure_ascii=False))

    results = []
    if getattr(resp, "status_code", 200) == 200 and body[:2] == b"PK":
        zf = zipfile.ZipFile(io.BytesIO(body))
        names = sorted(n for n in zf.namelist() if n.lower().endswith(".png"))
        # 基线 = PDF 在同等 dpi 下渲染的未修复页（与修复页唯一差别就是算法本身），
        # 这样"框外逐字节不变"才能被真实衡量，排除 PDF 光栅化重采样干扰。
        from engines import pdf_watermark
        baseline_pages = [im for im, _sz in pdf_watermark.render_pdf_pages(pdf_bytes, args.dpi)]
        for i, name in enumerate(names, 1):
            src = baseline_pages[i-1]
            out = Image.open(io.BytesIO(zf.read(name))).convert("RGB")
            q = quantify_pair(src, out)
            rects = auto_locate(cv2.cvtColor(np.asarray(src), cv2.COLOR_RGB2GRAY))
            cmp_path = OUT / f"page{i:02d}_对比.png"
            make_compare(src, out, rects or [], cmp_path)
            out.save(OUT / f"page{i:02d}_去水印.png")
            results.append({"page": i, "zip_entry": name, **q})
    else:
        print("非ZIP响应:", body[:500].decode("utf-8", "ignore"))

    report = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "dpi": args.dpi, "framework": args.framework,
        "pdf": str(OUT / f"test_13pages_{args.dpi}dpi.pdf"),
        "response_headers": meta, "elapsed_ms": elapsed,
        "pages": results,
        "summary": {
            "count": len(results),
            "stroke_all_identical": all(r["stroke_identical"] for r in results),
            "outside_all_unchanged": all(r["outside_roi_changed"] == 0 for r in results),
            "avg_faint_removed_pct": round(sum(r["faint_removed_pct"] for r in results)/max(1,len(results)), 2),
        },
    }
    (OUT / "PDF测试报告.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report["summary"], ensure_ascii=False))
    for r in results:
        print(f"  p{r['page']:02d}: 浅灰残留 {r['faint_after']}/{r['faint_before'] if False else r['faint_before']} "
              f"去除{r['faint_removed_pct']}% 笔画保真={r['stroke_identical']} "
              f"框外改动={r['outside_roi_changed']}")


if __name__ == "__main__":
    asyncio.run(main())
