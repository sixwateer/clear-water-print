#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
小红书浅灰 AI 标识批量去除工具（识别 → 定位 → 计算 → 去除 → 量化 → 出图）

对每张图片执行同一流程：
  1. 识别：detect_content + detect_faint_watermark 输出水印特征诊断
  2. 定位：局部纸面基线(21x21 最亮值) → 暗度差 d → 投影法算水印 bbox
  3. 计算：暗度分段软权重（仅重建浅灰带，深色笔画核心硬保护）
  4. 去除：OpenCVEngine.inpaint(framework="faint")
  5. 量化：水印残留 / 笔画保留 / 框外逐字节不变
  6. 出图：成品 + 前后对比 + 处理说明 JSON

用法：
  python tools/batch_xhs_removal.py <输入图片或目录> [-o 输出目录] [--rect x,y,w,h]
  不传 --rect 时自动定位右下角水印区域（可批量）。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from engines.opencv_engine import OpenCVEngine  # noqa: E402

IMG_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
# faint 算法口径（与后端 engines/opencv_engine.py 一致）
DARK_LO, DARK_HI = 3, 55
STROKE_GRAY = 150


def auto_locate(gray: np.ndarray) -> dict | None:
    """右下角浅灰水印自动定位：返回覆盖胶囊+底部文字的框。"""
    h, w = gray.shape[:2]
    x0, y0 = int(w * 0.55), int(h * 0.80)          # 只看右下角
    sub = gray[y0:, x0:]
    if sub.size == 0:
        return None
    bg = cv2.dilate(sub, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d = bg.astype(np.float32) - sub.astype(np.float32)
    strong = sub < STROKE_GRAY
    wm = (d >= DARK_LO) & (d <= DARK_HI) & (~strong)
    # 形态学闭运算把胶囊/文字连成块，去掉零散纸纹
    wm8 = (wm.astype(np.uint8) * 255)
    wm8 = cv2.morphologyEx(wm8, cv2.MORPH_CLOSE,
                           cv2.getStructuringElement(cv2.MORPH_RECT, (9, 5)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(wm8, 8)
    if n <= 1:
        return None
    # 取面积最大的若干块（水印块通常最大），合并 bbox
    areas = sorted(range(1, n), key=lambda i: stats[i, cv2.CC_STAT_AREA], reverse=True)
    xs, ys, xe, ye = w, h, 0, 0
    picked = 0
    for i in areas:
        area = stats[i, cv2.CC_STAT_AREA]
        if area < 40:            # 噪点
            continue
        bx, by = int(stats[i, cv2.CC_STAT_LEFT]), int(stats[i, cv2.CC_STAT_TOP])
        bw_, bh_ = int(stats[i, cv2.CC_STAT_WIDTH]), int(stats[i, cv2.CC_STAT_HEIGHT])
        # 只纳入右下角的水印状块：偏亮、扁或细长、非超大
        if bw_ > w * 0.6 or bh_ > h * 0.4:
            continue
        xs, ys = min(xs, x0 + bx), min(ys, y0 + by)
        xe, ye = max(xe, x0 + bx + bw_), max(ye, y0 + by + bh_)
        picked += 1
        if picked >= 4:
            break
    if picked == 0 or xe <= xs or ye <= ys:
        return None
    pad = 6
    return {
        "x": max(0, xs - pad), "y": max(0, ys - pad),
        "w": min(w, xe + pad) - max(0, xs - pad),
        "h": min(h, ye + pad) - max(0, ys - pad),
    }


def quantify(src: np.ndarray, out: np.ndarray, rect: dict) -> dict:
    """量化：水印浅灰残留 / 深色笔画保留 / 框外逐字节不变。"""
    x, y, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
    sg = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)
    og = cv2.cvtColor(out, cv2.COLOR_RGB2GRAY)
    bg = cv2.dilate(sg, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d = bg.astype(np.float32) - sg.astype(np.float32)
    faint_mask = (d >= DARK_LO) & (d <= DARK_HI)
    stroke_mask = sg < STROKE_GRAY
    box = np.zeros(sg.shape, bool)
    box[y:y + h, x:x + w] = True

    faint_in = faint_mask & box
    before = int(faint_in.sum())
    # 处理后仍在浅灰带（未被拉回纸面）的像素
    after_bg = cv2.dilate(og, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    after_d = after_bg.astype(np.float32) - og.astype(np.float32)
    after = int(((after_d >= DARK_LO) & (after_d <= DARK_HI) & faint_in).sum())

    stroke_in = stroke_mask & box
    stroke_before = int(stroke_in.sum())
    stroke_kept = int(np.array_equal(src[stroke_in], out[stroke_in]))

    outside_changed = int(np.any(src[~box] != out[~box], axis=-1).sum())
    return {
        "faint_pixels_before": before,
        "faint_pixels_after": after,
        "faint_removed_pct": round(100.0 * (before - after) / max(1, before), 2),
        "stroke_pixels": stroke_before,
        "stroke_pixels_identical": bool(stroke_kept),
        "outside_box_changed_pixels": outside_changed,
    }


def process_one(path: Path, out_dir: Path, eng: OpenCVEngine, rect_override=None) -> dict:
    t0 = time.perf_counter()
    im = Image.open(path).convert("RGB")
    src = np.asarray(im).copy()
    gray = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)

    # 1) 识别
    diag_rect = rect_override or {"x": int(im.width * 0.55), "y": int(im.height * 0.80),
                                  "w": int(im.width * 0.45), "h": int(im.height * 0.20)}
    detect = eng.detect_faint_watermark(im, diag_rect)
    content = eng.detect_content(im, diag_rect)

    # 2) 定位
    rect = rect_override or auto_locate(gray)
    if not rect:
        return {"file": path.name, "ok": False, "reason": "未定位到浅灰水印",
                "detect": detect, "content": content}

    # 3+4) 计算并去除
    res = eng.inpaint(im, [rect], strength=2, enhance=False, framework="faint")
    out_rgb = np.asarray(res.image.convert("RGB"))
    meta = res.meta or {}

    # 5) 量化
    q = quantify(src, out_rgb, rect)

    # 6) 出图
    stem = path.stem
    out_path = out_dir / f"{stem}_去水印.png"
    Image.fromarray(out_rgb).save(out_path)
    # 前后对比（框区域 3 倍放大拼左右）
    x, y, w, h = rect["x"], rect["y"], rect["w"], rect["h"]
    pad = 20
    cx0, cy0 = max(0, x - pad), max(0, y - pad)
    cx1, cy1 = min(im.width, x + w + pad), min(im.height, y + h + pad)
    crop_b = src[cy0:cy1, cx0:cx1]
    crop_a = out_rgb[cy0:cy1, cx0:cx1]
    scale = max(1, min(4, 900 // max(1, crop_b.shape[1])))
    cb = Image.fromarray(crop_b).resize((crop_b.shape[1] * scale, crop_b.shape[0] * scale))
    ca = Image.fromarray(crop_a).resize((crop_a.shape[1] * scale, crop_a.shape[0] * scale))
    cmp = Image.new("RGB", (cb.width * 2 + 12, cb.height), (255, 255, 255))
    cmp.paste(cb, (0, 0)); cmp.paste(ca, (cb.width + 12, 0))
    cmp_path = out_dir / f"{stem}_前后对比.png"
    cmp.save(cmp_path)

    return {
        "file": path.name,
        "ok": True,
        "image_size": [im.width, im.height],
        "rect": rect,
        "detect": detect,
        "content_type": content.get("type"),
        "engine_meta": {k: meta.get(k) for k in ("framework", "masked_pixels", "stroke_pixels",
                                                  "bg_level", "residual_estimate", "error") if k in meta},
        "quantify": q,
        "elapsed_ms": int((time.perf_counter() - t0) * 1000),
        "output": str(out_path),
        "comparison": str(cmp_path),
    }


def main():
    ap = argparse.ArgumentParser(description="小红书浅灰 AI 标识批量去除（识别→定位→计算→去除→量化）")
    ap.add_argument("input", help="输入图片文件或目录")
    ap.add_argument("-o", "--output", default=None, help="输出目录（默认 <输入目录>/xhs_removed）")
    ap.add_argument("--rect", default=None, help="手动指定框 x,y,w,h（默认自动定位右下角）")
    args = ap.parse_args()

    src = Path(args.input)
    if src.is_dir():
        files = sorted(p for p in src.iterdir() if p.suffix.lower() in IMG_EXTS)
        out_dir = Path(args.output) if args.output else src / "xhs_removed"
    else:
        files = [src]
        out_dir = Path(args.output) if args.output else src.parent / "xhs_removed"
    out_dir.mkdir(parents=True, exist_ok=True)

    rect_override = None
    if args.rect:
        vals = [int(v) for v in args.rect.split(",")]
        if len(vals) != 4:
            raise SystemExit("--rect 需为 x,y,w,h 四个整数")
        rect_override = dict(zip(("x", "y", "w", "h"), vals))

    eng = OpenCVEngine()
    results = []
    for f in files:
        try:
            results.append(process_one(f, out_dir, eng, rect_override))
        except Exception as e:
            results.append({"file": f.name, "ok": False, "reason": f"{type(e).__name__}: {e}"})

    report = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "input": str(src),
        "count": len(files),
        "succeeded": sum(1 for r in results if r.get("ok")),
        "failed": sum(1 for r in results if not r.get("ok")),
        "algorithm": {
            "framework": "faint",
            "detect": "局部纸面基线(21x21最亮) - 灰度 = 暗度差 d；faint: d∈[3,55] 且非深色笔画",
            "remove": "深色笔画核心(gray<150)硬保护；浅灰带按暗度分段软权重拉回纸面基线；框外逐字节不变",
        },
        "results": results,
    }
    def _json_safe(o):
        # numpy 标量 → Python 原生，供 JSON 序列化
        if hasattr(o, "item"):
            return o.item()
        if isinstance(o, (set, tuple)):
            return list(o)
        return str(o)

    report_path = out_dir / "处理报告.json"
    report_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2, default=_json_safe), encoding="utf-8")
    print(json.dumps({"succeeded": report["succeeded"], "failed": report["failed"],
                      "report": str(report_path)}, ensure_ascii=False))
    for r in results:
        q = r.get("quantify", {})
        print(f"  {r['file']}: ok={r.get('ok')} rect={r.get('rect')} "
              f"残留={q.get('faint_pixels_after')}/{q.get('faint_pixels_before')} "
              f"笔画保留={q.get('stroke_pixels_identical')} 框外改动={q.get('outside_box_changed_pixels')}")


if __name__ == "__main__":
    main()
