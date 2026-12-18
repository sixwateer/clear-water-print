#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""去水印框架对照检测（同一批线性代数笔记，4 种算法 + 传统 OpenCV inpaint）。

对照维度：
  1. faint_white   —— 本项目主方案（只拉白浅灰带，深墨笔画硬保护）
  2. smart         —— 本项目智能整框重建（对齐 HTML smartFill）
  3. texture       —— 本项目纹理重建（拉普拉斯扩散）
  4. cv2_Telea     —— 传统 OpenCV inpaint（通用去水印工具常用底层基线）

量化：
  - 水印区浅灰残留率（右下 ROI 中 d∈[3,55] 像素的残余）
  - 深墨笔画 gray<150 逐字节保真
  - 框外逐字节不变
  - 处理耗时

输出：对照报告.json + 每页各框架对比拼图（人工视觉复核）。

用法：py -3 tools/compare_frameworks.py
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engines.opencv_engine import OpenCVEngine  # noqa: E402

LIB = ROOT.parent / "06_素材与示例" / "测试输入" / "线性代数笔记_13页"
OUT = ROOT.parent / "08_自测" / "framework_compare"
if not OUT.exists():
    OUT = ROOT.parent / "08_自测" / "framework_compare"
OUT = ROOT.parent / "08_自测" / "framework_compare"
DARK_LO, DARK_HI, STROKE_GRAY = 3, 55, 150


def auto_locate(gray: np.ndarray) -> list[dict] | None:
    h, w = gray.shape[:2]
    x0, y0 = int(w * 0.55), int(h * 0.78)  # 略放宽到 0.78 以覆盖 p13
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
        if area >= 240 and ratio >= 1.05 and 20 <= bw_ <= 340 and 8 <= bh_ <= 100:
            blk = sub[by:by + bh_, bx:bx + bw_]
            if float((blk < STROKE_GRAY).mean()) > 0.18:
                continue
            pad = 5
            rects.append({"x": max(0, x0 + bx - pad), "y": max(0, y0 + by - pad),
                          "w": min(w, x0 + bx + bw_ + pad) - max(0, x0 + bx - pad),
                          "h": min(h, y0 + by + bh_ + pad) - max(0, y0 + by - pad)})
    return rects or None


def metrics(src: np.ndarray, out: np.ndarray, rects: list[dict]) -> dict:
    sg = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)
    og = cv2.cvtColor(out, cv2.COLOR_RGB2GRAY)
    h, w = sg.shape[:2]
    roi = np.zeros((h, w), bool)
    for r in rects:
        x1, y1 = r["x"], r["y"]
        x2, y2 = min(w, x1 + r["w"]), min(h, y1 + r["h"])
        roi[y1:y2, x1:x2] = True
    if not roi.any():
        roi[int(h*0.78):, int(w*0.5):] = True
    bg_s = cv2.dilate(sg, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d_s = bg_s.astype(np.float32) - sg.astype(np.float32)
    faint = (d_s >= DARK_LO) & (d_s <= DARK_HI) & (sg >= STROKE_GRAY) & roi
    before = int(faint.sum())
    after = int((faint & (og > sg + 8)).sum())  # 被显著拉白的原水印像素（gray 变大=更接近纸面白）
    stroke = (sg < STROKE_GRAY) & roi
    stroke_kept = bool(np.array_equal(src[stroke], out[stroke]))
    outside = ~roi
    outside_chg = int(np.any(src[outside] != out[outside], axis=-1).sum())
    return {
        "faint_before": before,
        "faint_lifted": after,
        "faint_removed_pct": round(100.0*after/max(1, before), 2),
        "stroke_kept": stroke_kept,
        "outside_changed": outside_chg,
    }


def telea_inpaint(src: np.ndarray, rects: list[dict]) -> np.ndarray:
    """传统 OpenCV Telea：把整个框作为 mask 交给 inpaint（通用基线，通常会伤笔画）。"""
    bgr = cv2.cvtColor(src, cv2.COLOR_RGB2BGR)
    mask = np.zeros(src.shape[:2], np.uint8)
    for r in rects:
        x1, y1 = r["x"], r["y"]
        x2, y2 = min(src.shape[1], x1 + r["w"]), min(src.shape[0], y1 + r["h"])
        mask[y1:y2, x1:x2] = 255
    out = cv2.inpaint(bgr, mask, 3, cv2.INPAINT_TELEA)
    return cv2.cvtColor(out, cv2.COLOR_BGR2RGB)


def build_grid(src: np.ndarray, outs: dict[str, np.ndarray], path: Path):
    """拼一张对照图：第一列原图（框区），后续各框架同区域。"""
    h, w = src.shape[:2]
    # 取右下 45% 宽 × 30% 高作为观察窗
    x0, y0 = int(w*0.52), int(h*0.70)
    crop = src[y0:, x0:]
    scale = max(1, min(4, 480 // max(1, crop.shape[1])))
    ch, cw = crop.shape[0]*scale, crop.shape[1]*scale
    labels = list(outs.keys())
    cols = 1 + len(labels)
    canvas = Image.new("RGB", (cw*cols + 10*(cols-1), ch+34), (255,255,255))
    from PIL import ImageDraw
    dr = ImageDraw.Draw(canvas)
    def paste(imarr, idx, label):
        c = Image.fromarray(imarr[y0:, x0:]).resize((cw, ch), Image.LANCZOS)
        canvas.paste(c, (idx*(cw+10), 30))
        dr.text((idx*(cw+10)+4, 8), label, fill=(0,0,0))
    paste(src, 0, "原图(before)")
    for i, lb in enumerate(labels, 1):
        paste(outs[lb], i, lb)
    canvas.save(path)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    eng = OpenCVEngine()
    pages = [LIB / f"page{i:02d}.jpg" for i in range(1, 14)]
    frameworks = ["faint_white", "smart", "texture", "average"]
    report = {"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"), "pages": [], "frameworks": frameworks+["cv2_Telea"]}
    for p in pages:
        src = np.asarray(Image.open(p).convert("RGB")).copy()
        gray = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)
        rects = auto_locate(gray) or []
        outs: dict[str, np.ndarray] = {}
        page_metrics = {"page": int(p.stem[4:]), "rects": rects, "methods": {}}
        for fw in frameworks:
            t0 = time.perf_counter()
            res = eng.inpaint(Image.fromarray(src), rects, strength=2, enhance=False, framework=fw)
            arr = np.asarray(res.image.convert("RGB"))
            ms = metrics(src, arr, rects)
            ms["elapsed_ms"] = int((time.perf_counter()-t0)*1000)
            page_metrics["methods"][fw] = ms
            outs[fw] = arr
        t0 = time.perf_counter()
        telea = telea_inpaint(src, rects)
        ms = metrics(src, telea, rects)
        ms["elapsed_ms"] = int((time.perf_counter()-t0)*1000)
        page_metrics["methods"]["cv2_Telea"] = ms
        outs["cv2_Telea"] = telea
        build_grid(src, outs, OUT / f"{p.stem}_框架对照.png")
        report["pages"].append(page_metrics)
        print(f"{p.stem}: rects={len(rects)} " + " ".join(
            f"{m}={page_metrics['methods'][m]['faint_removed_pct']}%/笔画{'保' if page_metrics['methods'][m]['stroke_kept'] else '损'}"
            for m in page_metrics["methods"]))

    # 汇总
    summary = {}
    for fw in report["frameworks"]:
        vals = [pg["methods"][fw] for pg in report["pages"] if fw in pg["methods"]]
        summary[fw] = {
            "avg_removed_pct": round(sum(v["faint_removed_pct"] for v in vals)/max(1,len(vals)), 2),
            "stroke_kept_pages": sum(1 for v in vals if v["stroke_kept"]),
            "outside_clean_pages": sum(1 for v in vals if v["outside_changed"]==0),
            "avg_ms": round(sum(v["elapsed_ms"] for v in vals)/max(1,len(vals))),
        }
    report["summary"] = summary
    (OUT / "对照报告.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print("\n汇总:", json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
