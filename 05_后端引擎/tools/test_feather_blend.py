#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""羽化贴回对照实验：验证 feather 能消除修复框边缘接缝（GitHub 实践采纳）。

对比硬写回 vs 羽化写回：
- 框外逐字节不变（两者都必须满足）
- 框内边缘与框外的色差突变（羽化应显著降低）

运行：py -3 tools/test_feather_blend.py
"""
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def compose_hard(orig: np.ndarray, rep: np.ndarray, box: tuple) -> np.ndarray:
    out = orig.copy()
    x1, y1, x2, y2 = box
    out[y1:y2, x1:x2] = rep[y1:y2, x1:x2]
    return out


def compose_feather(orig: np.ndarray, rep: np.ndarray, box: tuple, feather: int = 6) -> np.ndarray:
    """框内羽化：中心用修复结果，向框内边缘 feather 像素渐变回原图。框外绝不动。"""
    out = orig.copy()
    x1, y1, x2, y2 = box
    w, h = x2 - x1, y2 - y1
    r = min(feather, w // 2, h // 2)
    if r <= 0:
        return compose_hard(orig, rep, box)
    # 距框内边缘的最小距离 → 权重（边缘 0 用原图，内部 r 以外用修复）
    yy, xx = np.mgrid[0:h, 0:w]
    dist = np.minimum.reduce([xx, w - 1 - xx, yy, h - 1 - yy]).astype(float)
    alpha = np.clip(dist / r, 0, 1)
    alpha = alpha[..., None]  # (h,w,1)
    region_out = orig[y1:y2, x1:x2].astype(float) * (1 - alpha) + rep[y1:y2, x1:x2].astype(float) * alpha
    out[y1:y2, x1:x2] = np.clip(np.rint(region_out), 0, 255).astype(np.uint8)
    return out


def edge_discontinuity(arr: np.ndarray, box: tuple) -> float:
    """框边界两侧的平均色差（越小越自然）。"""
    x1, y1, x2, y2 = box
    g = cv2.cvtColor(arr, cv2.COLOR_RGB2GRAY).astype(float)
    diffs = []
    if x1 > 0 and x2 < arr.shape[1]:
        diffs.append(np.abs(g[y1:y2, x1] - g[y1:y2, x1 - 1]).mean())
        diffs.append(np.abs(g[y1:y2, x2 - 1] - g[y1:y2, x2]).mean())
    if y1 > 0 and y2 < arr.shape[0]:
        diffs.append(np.abs(g[y1, x1:x2] - g[y1 - 1, x1:x2]).mean())
        diffs.append(np.abs(g[y2 - 1, x1:x2] - g[y2, x1:x2]).mean())
    return float(np.mean(diffs))


def main():
    # 合成：渐变背景 + 框内被"修复"成不同色（模拟接缝）
    W, H = 200, 160
    yy, xx = np.mgrid[0:H, 0:W]
    base = np.stack([(xx * 255 // W).astype(np.uint8)] * 3, axis=-1)
    rep = base.copy()
    box = (60, 40, 140, 110)
    rep[box[1]:box[3], box[0]:box[2]] = (180, 180, 180)  # 修复区偏色

    hard = compose_hard(base, rep, box)
    feather = compose_feather(base, rep, box, 8)

    outside_base = base.copy()
    mask = np.zeros((H, W), bool)
    mask[box[1]:box[3], box[0]:box[2]] = True
    hard_outside_ok = np.array_equal(hard[~mask], base[~mask])
    feather_outside_ok = np.array_equal(feather[~mask], base[~mask])

    print(f"框外逐字节不变: hard={hard_outside_ok} feather={feather_outside_ok}")
    print(f"边界色差突变:   hard={edge_discontinuity(hard, box):.2f}  feather={edge_discontinuity(feather, box):.2f}")
    assert hard_outside_ok and feather_outside_ok, "框外被改动"
    improvement = 1 - edge_discontinuity(feather, box) / max(0.01, edge_discontinuity(hard, box))
    print(f"羽化降低边界突变: {improvement * 100:.1f}%")
    assert improvement > 0.2, "羽化未显著改善边界"


if __name__ == "__main__":
    main()
