"""PDF 多页批量修复辅助模块（渲染 / 右下角浅灰水印定位 / PDF 合成）。

设计约束
========
- 本模块只负责「PDF 与 PNG 之间的转换」和「水印框定位」，**不含任何修复算法**。
  逐页修复必须回到 ``api_v2.process_fusion``（_build_context + Orchestrator +
  strict_box），从而与单图 / 批量图片逐字节一致。
- 右下角浅灰水印定位复刻 ``tools/batch_xhs_removal.py::auto_locate`` 的判据
  （局部纸面基线 21x21 → 暗度差 d∈[3,55] → 连通域取最大若干块），
  但不 import tools 目录，保持后端模块边界清晰。判据常量与
  ``engines/opencv_engine.py`` 的 faint 实现保持一致。
- PyMuPDF 采用延迟导入：未安装时本模块仍可 import，只在真正调用
  ``render_pdf_pages`` / ``build_pdf`` 时抛 RuntimeError，便于 API 返回
  可操作错误而不是启动即崩。

依赖：PyMuPDF>=1.24（pip install 'pymupdf>=1.24'）、Pillow、cv2/numpy（自动定位用）。
"""
from __future__ import annotations

import io
import warnings

from PIL import Image

try:
    import numpy as np
except ImportError:  # 无 numpy：自动定位不可用，手动框仍可工作
    np = None
try:
    import cv2
except ImportError:  # 无 OpenCV：自动定位不可用，手动框仍可工作
    cv2 = None

# faint 判据常量：与 tools/batch_xhs_removal.py、engines/opencv_engine.py 一致
DARK_LO, DARK_HI = 3, 55
STROKE_GRAY = 150


def _load_fitz():
    """延迟加载 PyMuPDF：优先新名 pymupdf，回退旧名 fitz。"""
    try:
        import pymupdf as fitz  # PyMuPDF 1.24+ 推荐导入名
        return fitz
    except ImportError:
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", FutureWarning)
                import fitz  # 旧版兼容（2.x 会警告，已抑制）
            return fitz
        except ImportError as e:
            raise RuntimeError("PDF 批量修复需要 PyMuPDF，请先安装：pip install 'pymupdf>=1.24'") from e


def render_pdf_pages(pdf_bytes: bytes, dpi: float = 150.0) -> list[tuple[Image.Image, tuple[float, float]]]:
    """把 PDF 逐页渲染为 RGB PIL 图。

    Returns:
        [(image, (page_width_pt, page_height_pt)), ...]，列表顺序即 PDF 页序。
        每页的像素尺寸约为 page_pt * dpi / 72。
    """
    fitz = _load_fitz()
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    pages: list[tuple[Image.Image, tuple[float, float]]] = []
    try:
        zoom = float(dpi) / 72.0
        mat = fitz.Matrix(zoom, zoom)
        for page in doc:
            pix = page.get_pixmap(matrix=mat, alpha=False)
            rgb = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            pages.append((rgb.convert("RGB"), (float(page.rect.width), float(page.rect.height))))
    finally:
        doc.close()
    return pages


def build_pdf(png_entries: list[bytes], page_sizes: list[tuple[float, float]] | None = None) -> bytes:
    """把修复后的每页 PNG 字节按原页序合成为 PDF。

    直接 ``insert_image(stream=png)``，不重编码像素，PDF 保持原有页面物理尺寸
    （point），因此导出页与输入页一一对应。失败页已被调用方跳过，不在结果中。
    """
    fitz = _load_fitz()
    doc = fitz.open()
    try:
        for i, png in enumerate(png_entries):
            if page_sizes and i < len(page_sizes):
                w_pt, h_pt = page_sizes[i]
            else:
                with Image.open(io.BytesIO(png)) as im:
                    w_pt, h_pt = im.size
            page = doc.new_page(width=float(w_pt), height=float(h_pt))
            page.insert_image(page.rect, stream=png)
        return doc.tobytes(garbage=4, deflate=True)
    finally:
        doc.close()


def is_normalized_rect(rect: dict) -> bool:
    """判定水印框是否为归一化坐标（四个值都在 0~1 且 w/h>0）。

    约定：``x/y/w/h`` 全部落在 [0,1] 视为归一化（相对页宽/页高）；
    否则视为绝对像素坐标（PDF 第 1 页渲染后的像素）。这是一个有意的简单启发式：
    真实绝对框一般至少有一个值 >1，避免把常见框误判为归一化。
    """
    vals = [rect.get(k, 0) for k in ("x", "y", "w", "h")]
    return (all(isinstance(v, (int, float)) and not isinstance(v, bool) and 0 <= v <= 1 for v in vals)
            and vals[2] > 0 and vals[3] > 0)


def scale_rect(rect: dict, image: Image.Image, page_size: tuple[float, float] | None = None) -> dict:
    """把 PDF 第 1 页的框映射到当前页的渲染像素坐标。

    - 归一化框：按**当前页**渲染像素宽高缩放（跨页框选同步）。
    - 绝对框：原样返回；越界部分由 compose_strict / 引擎内部统一裁剪。
    """
    if not is_normalized_rect(rect):
        return {k: rect.get(k, 0) for k in ("x", "y", "w", "h")}
    w, h = image.size
    return {
        "x": rect["x"] * w, "y": rect["y"] * h,
        "w": rect["w"] * w, "h": rect["h"] * h,
    }


def auto_locate(image: Image.Image) -> list[dict] | None:
    """右下角浅灰水印自动定位（与 tools/batch_xhs_removal.py::auto_locate 同口径）。

    输入 PIL RGB 图，输出像素坐标系下的**框列表**（胶囊与账号行常被手写
    笔画切割成多个块，逐块成框避免漏检）；定位不到返回 None。
    候选判据：右下角 (x>=0.55w, y>=0.80h)；局部纸面基线暗度差 d∈[3,55]
    且 gray>=150；面积>=300、宽高比>=1.2、宽25~300、高12~90、块内深色
    比例<=12%（手写碎片剔除；faint_white 只动 gray>=210，框内笔画零损伤）。
    cv2/numpy 缺失时返回 None（调用方记为失败页）。
    """
    if cv2 is None or np is None:
        return None
    src = np.asarray(image.convert("RGB"))
    gray = cv2.cvtColor(src, cv2.COLOR_RGB2GRAY)
    h, w = gray.shape[:2]
    # 右下角起点放宽到 0.70h：短页（如 1440x786）水印相对位置更高，
    # 固定 0.80h 会漏掉胶囊 logo；faint_white 只动浅灰，放宽不伤笔画。
    x0, y0 = int(w * 0.55), int(h * 0.70)
    sub = gray[y0:, x0:]
    if sub.size == 0:
        return None
    bg = cv2.dilate(sub, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    d = bg.astype(np.float32) - sub.astype(np.float32)
    wm = ((d >= DARK_LO) & (d <= DARK_HI) & (sub >= STROKE_GRAY)).astype(np.uint8) * 255

    n, _lab, stats, _cent = cv2.connectedComponentsWithStats(wm, 8)
    candidates = []
    for i in range(1, n):
        area = int(stats[i, cv2.CC_STAT_AREA])
        bx = int(stats[i, cv2.CC_STAT_LEFT])
        by = int(stats[i, cv2.CC_STAT_TOP])
        bw_ = int(stats[i, cv2.CC_STAT_WIDTH])
        bh_ = int(stats[i, cv2.CC_STAT_HEIGHT])
        ratio = bw_ / max(1, bh_)
        # 放宽小碎块门槛：账号号数字常被切成 w<25 的小块，需纳入后按带合并
        if area >= 60 and bw_ >= 8 and bh_ >= 8 and 8 <= bh_ <= 90 and bw_ <= 400:
            blk = sub[by:by + bh_, bx:bx + bw_]
            if float((blk < STROKE_GRAY).mean()) > 0.18:
                continue  # 手写碎片为主，不是水印块
            candidates.append((bx, by, bw_, bh_))

    # 同水平带合并：胶囊 logo 与账号号常被手写笔画切成多块，逐块会漏。
    # 把 y 中心相近（<=18px）的块合成一个覆盖框；faint_white 只动 gray>=210，
    # 框变大不会伤深墨笔画，却能把整行水印一次性覆盖（修复短页漏检）。
    candidates.sort(key=lambda c: (c[1] + c[3] / 2, c[0]))
    bands: list[list[tuple[int, int, int, int]]] = []
    for c in candidates:
        cy = c[1] + c[3] / 2
        placed = False
        for band in bands:
            bcy = sum(b[1] + b[3] / 2 for b in band) / len(band)
            if abs(cy - bcy) <= 18:
                band.append(c)
                placed = True
                break
        if not placed:
            bands.append([c])

    rects = []
    for band in bands:
        bx = min(c[0] for c in band)
        by = min(c[1] for c in band)
        ex = max(c[0] + c[2] for c in band)
        ey = max(c[1] + c[3] for c in band)
        bw_, bh_ = ex - bx, ey - by
        # 合并后过窄的小带（孤立噪点）剔除；成带的水印保留
        if bw_ < 20 or bh_ < 8:
            continue
        pad = 5
        rects.append({
            "x": max(0, x0 + bx - pad), "y": max(0, y0 + by - pad),
            "w": min(w, x0 + bx + bw_ + pad) - max(0, x0 + bx - pad),
            "h": min(h, y0 + by + bh_ + pad) - max(0, y0 + by - pad),
        })
    return rects or None
