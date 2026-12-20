"""批量去水印效果验证（可选模块，numpy 缺失时降级为 PIL 采样）。

设计目标（对应迭代报告问题 C）：为 `/batch/process`、`/batch/pdf` 的每一项输出
**可量化的效果指标**，回答三个问题：
  1. 修复是否生效 —— 框内像素确实发生变化（changed_in_box > 0）。
  2. 是否守住契约 —— 框外逐字节不变（strict_box）、深墨笔画 gray<150 逐字节保真。
  3. 浅灰水印是否被拉白 —— 对 faint/faint_white 框架给出 lifted 比例（其他框架仅供参考）。

不改写任何像素、不引入新的修复算法；只比较「原图字节」与「修复后字节」，
因此与单图 `/process` 的逐字节一致性契约完全正交。

用法：
  q = verify_repair(src_bytes, out_bytes, rects_px, framework="faint_white")
"""
from __future__ import annotations

import io

from PIL import Image

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

STROKE_GRAY = 150
LIFT_DELTA = 12  # gray 上升 ≥12 视为被拉白（淡化）


def _clip_rects(rects, w: int, h: int) -> list[tuple[int, int, int, int]]:
    out = []
    for r in rects or []:
        try:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
        except (AttributeError, TypeError, ValueError):
            continue
        if x2 > x1 and y2 > y1:
            out.append((x1, y1, x2, y2))
    return out


def verify_repair(src_bytes: bytes, out_bytes: bytes, rects: list[dict] | None,
                  framework: str = "smart") -> dict:
    """比较原图与修复图，返回结构化效果指标。任何异常都以 ok=False 返回，不抛出。"""
    base = {
        "ok": False, "size_match": False, "changed_in_box": 0,
        "changed_outside_box": 0, "faint_lifted_in_box": 0,
        "stroke_preserved": None, "verdict": "unverified", "engine": "numpy" if np else "pil",
    }
    try:
        src = Image.open(io.BytesIO(src_bytes)).convert("RGB")
        out = Image.open(io.BytesIO(out_bytes)).convert("RGB")
    except Exception as e:
        base["error"] = f"解码失败: {type(e).__name__}: {e}"
        return base
    if src.size != out.size:
        base["error"] = f"尺寸不一致: {src.size} vs {out.size}"
        return base
    base["size_match"] = True
    w, h = src.size
    boxes = _clip_rects(rects, w, h)
    if not boxes:
        base["error"] = "无有效框，无法验证框内效果"
        return base

    if np is not None:
        a = np.asarray(src).astype(np.int16)
        b = np.asarray(out).astype(np.int16)
        diff = np.any(a != b, axis=2)
        box = np.zeros((h, w), bool)
        for x1, y1, x2, y2 in boxes:
            box[y1:y2, x1:x2] = True
        outside = ~box
        base["changed_in_box"] = int((diff & box).sum())
        base["changed_outside_box"] = int((diff & outside).sum())
        # 灰度加权和最大约 255*16384≈4.2M，必须用 int32；int16 会溢出导致深墨误判。
        ai = a.astype(np.int32)
        bi = b.astype(np.int32)
        ga = (ai[:, :, 0] * 4899 + ai[:, :, 1] * 9617 + ai[:, :, 2] * 1868 + 8192) >> 14
        gb = (bi[:, :, 0] * 4899 + bi[:, :, 1] * 9617 + bi[:, :, 2] * 1868 + 8192) >> 14
        stroke = (ga < STROKE_GRAY) & box
        base["stroke_preserved"] = bool(np.array_equal(a[stroke], b[stroke])) if stroke.any() else True
        faint = (gb - ga >= LIFT_DELTA) & box
        base["faint_lifted_in_box"] = int(faint.sum())
    else:
        # 降级：PIL 逐像素（仅对框内全量 + 框外等距采样，避免大图过慢）
        sp = src.load(); op = out.load()
        changed_in = changed_out = lifted = 0
        stroke_ok = True
        boxset = set()
        for x1, y1, x2, y2 in boxes:
            for yy in range(y1, y2):
                for xx in range(x1, x2):
                    boxset.add((xx, yy))
        for yy in range(h):
            for xx in range(w):
                pa, pb = sp[xx, yy], op[xx, yy]
                changed = pa != pb
                if (xx, yy) in boxset:
                    if changed:
                        changed_in += 1
                        ga = (pa[0] * 4899 + pa[1] * 9617 + pa[2] * 1868 + 8192) >> 14
                        gb = (pb[0] * 4899 + pb[1] * 9617 + pb[2] * 1868 + 8192) >> 14
                        if ga < STROKE_GRAY:
                            stroke_ok = False
                        if gb - ga >= LIFT_DELTA:
                            lifted += 1
                elif changed and (xx % 7 == 0 and yy % 7 == 0):
                    changed_out += 1  # 采样估计
        base["changed_in_box"] = changed_in
        base["changed_outside_box"] = changed_out
        base["faint_lifted_in_box"] = lifted
        base["stroke_preserved"] = stroke_ok

    # 判定优先级：契约违规（框外改动/笔画损伤）优先于"没变化"，避免掩盖真问题。
    outside_clean = base["changed_outside_box"] == 0
    stroke_ok = base["stroke_preserved"] is not False
    effective = base["changed_in_box"] > 0
    if not outside_clean:
        base["verdict"] = "strict_box_violated"
    elif not stroke_ok:
        base["verdict"] = "stroke_damaged"
    elif not effective:
        base["verdict"] = "no_change"
    else:
        base["verdict"] = "pass"
    base["ok"] = True
    return base
