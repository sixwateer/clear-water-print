#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""复杂纹理场景对照：smart/texture/faint 对衣物条纹+地板砖纹的保真度。

用用户提供的街拍海报，对右下角"豆包AI生成"水印框分别处理，量化：
- 框内高频能量保留率（纹理保真，越接近 100% 越好）
- 框内与原图的平均像素差（越小越好）
- 水印区浅灰残留

运行：py -3 tools/test_texture_fidelity.py <图片路径>
"""
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from engines.opencv_engine import OpenCVEngine  # noqa: E402


def high_freq_energy(gray: np.ndarray) -> float:
    """拉普拉斯能量 = 纹理高频，越大纹理越丰富。"""
    lap = cv2.Laplacian(gray, cv2.CV_64F)
    return float(np.mean(np.abs(lap)))


def main():
    src_path = sys.argv[1] if len(sys.argv) > 1 else None
    if not src_path:
        raise SystemExit("用法: py -3 tools/test_texture_fidelity.py <图片路径>")
    im = Image.open(src_path).convert("RGB")
    src = np.asarray(im).copy()
    h, w = src.shape[:2]
    # 右下角水印框（豆包AI生成）
    rect = [{"x": int(w * 0.75), "y": int(h * 0.93),
             "w": int(w * 0.25), "h": int(h * 0.07)}]
    x, y, rw, rh = rect[0]["x"], rect[0]["y"], rect[0]["w"], rect[0]["h"]
    src_gray = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)
    box_src = src_gray[y:y+rh, x:x+rw]
    hf_src = high_freq_energy(box_src)

    eng = OpenCVEngine()
    print(f"原图 {w}x{h}，框 {x},{y} {rw}x{rh}，原框高频能量={hf_src:.2f}")
    print(f"{'框架':<12}{'高频保留%':>12}{'平均像素差':>12}{'视觉判定':>12}")
    for fw in ("smart", "texture", "average", "faint", "faint_white"):
        try:
            res = eng.inpaint(im, rect, strength=2, enhance=False, framework=fw)
            out = np.asarray(res.image.convert("RGB"))
            og = cv2.cvtColor(out, cv2.COLOR_RGB2GRAY)
            box_out = og[y:y+rh, x:x+rw]
            hf_out = high_freq_energy(box_out)
            keep = 100.0 * hf_out / max(0.01, hf_src)
            diff = float(np.mean(np.abs(box_src.astype(float) - box_out.astype(float))))
            verdict = "糊" if keep < 60 else ("一般" if keep < 85 else "保真")
            print(f"{fw:<12}{keep:>11.1f}%{diff:>12.2f}{verdict:>12}")
        except Exception as e:
            print(f"{fw:<12}ERROR {e}")


if __name__ == "__main__":
    main()
