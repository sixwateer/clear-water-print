"""LaMA AI 修复引擎（可选，高质量）。

基于 large-mask inpainting 模型（big-lama），对纹理背景上的文字/物体去除
重建效果显著优于传统算法（FFT 全局感受野可重建砖缝、木纹、结构边缘）。

依赖 torch + simple-lama-inpainting，模型约 200MB，首次运行自动下载。
依赖不满足时 ``available`` 返回 False，服务自动降级到 OpenCV 引擎。

关键实现（对比旧版）：
1. 笔画级 mask：只标记白字笔画（gray > 阈值），不整框填充——避免把袖子等
   前景误标，也避免 LaMa 在大面积 mask 上的暗化。
2. 分 ROI 推理：只对「文字框 + 周围上下文」裁剪后推理，避免整图大分辨率
   在 CPU/低显存上的内存压力（全图 1280×1800 CPU 会段错误，ROI 500×225 仅 ~1.6s）。
3. 只写回 mask 内像素，框外与袖子逐字节不变。
4. 输出对齐：LaMa pad 到 mod 8，写回前裁剪回 ROI 尺寸。
5. 模型可替换：环境变量 LAMA_MODEL 指定本地 .pt，或 LAMA_MODEL_URL 指定下载。

安装（可选）：
    pip install torch --index-url https://download.pytorch.org/whl/cu121
    pip install simple-lama-inpainting
"""

import os
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageFilter

from .base import BaseEngine, EngineResult

_MODEL_DIR = Path(__file__).resolve().parent.parent / "models"


class LamaEngine(BaseEngine):
    name = "lama"
    label = "LaMA AI 智能修复（高质量，需模型）"
    requires_model = True

    # 文字框外扩的上下文边距（px）：给 LaMa 足够的周围纹理做重建依据
    CONTEXT_PAD = 80
    # 白字笔画灰度阈值（深色纹理背景上的白字）
    STROKE_THRESH = 140

    def __init__(self, device: str | None = None, model_path: str | None = None):
        self._model = None
        self._err: str | None = None
        self._device = device
        self._model_path = model_path or os.environ.get("LAMA_MODEL")

    def _load(self) -> bool:
        if self._model is not None:
            return True
        if self._err:
            return False
        try:
            from simple_lama_inpainting import SimpleLama  # noqa: PLC0415

            _MODEL_DIR.mkdir(parents=True, exist_ok=True)
            if self._model_path:
                os.environ["LAMA_MODEL"] = self._model_path
            self._model = SimpleLama()
            return True
        except Exception as e:  # noqa: BLE001 - 依赖缺失时降级
            self._err = f"{type(e).__name__}: {e}"
            return False

    @property
    def available(self) -> bool:
        if self._model is not None:
            return True
        try:
            import torch  # noqa: F401
            import simple_lama_inpainting  # noqa: F401
        except ImportError:
            return False
        return True

    @property
    def error(self) -> str | None:
        return self._err

    def inpaint(
        self,
        image: Image.Image,
        rects: list[dict],
        strength: int = 2,
        enhance: bool = True,
        face: bool = False,
        **kwargs,
    ) -> EngineResult:
        t0 = time.perf_counter()
        if not self._load():
            raise RuntimeError(f"LaMA 引擎不可用: {self._err}")

        import cv2  # noqa: PLC0415

        rgb = np.asarray(image.convert("RGB"))
        h, w = rgb.shape[:2]
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

        # 收集有效框
        boxes: list[tuple[int, int, int, int]] = []
        for r in rects:
            x1 = max(0, int(r.get("x", 0)))
            y1 = max(0, int(r.get("y", 0)))
            x2 = min(w, int(r.get("x", 0) + r.get("w", 0)))
            y2 = min(h, int(r.get("y", 0) + r.get("h", 0)))
            if x2 > x1 and y2 > y1:
                boxes.append((x1, y1, x2, y2))
        if not boxes:
            return EngineResult(image=image, engine=self.name,
                                elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
                                meta={"error": "空框"})

        # 笔画级 mask：白字（gray > 阈值），不做整框填充
        box_union = np.zeros((h, w), bool)
        mask = np.zeros((h, w), np.uint8)
        for (x1, y1, x2, y2) in boxes:
            box_union[y1:y2, x1:x2] = True
            sub = np.zeros((h, w), bool)
            sub[y1:y2, x1:x2] = True
            mask[(gray > self.STROKE_THRESH) & sub] = 255
        mask = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)), 1)
        mask = cv2.bitwise_and(mask, box_union.astype(np.uint8) * 255)
        if not mask.any():
            return EngineResult(image=image, engine=self.name,
                                elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
                                meta={"error": "未检测到水印笔画"})

        # ROI 裁剪：框并集 + 上下文边距
        xs = [b[0] for b in boxes] + [b[2] for b in boxes]
        ys = [b[1] for b in boxes] + [b[3] for b in boxes]
        rx1 = max(0, min(xs) - self.CONTEXT_PAD)
        ry1 = max(0, min(ys) - self.CONTEXT_PAD)
        rx2 = min(w, max(xs) + self.CONTEXT_PAD)
        ry2 = min(h, max(ys) + self.CONTEXT_PAD)

        roi_img = rgb[ry1:ry2, rx1:rx2]
        roi_mask = mask[ry1:ry2, rx1:rx2]

        t1 = time.perf_counter()
        try:
            out_roi = self._model(roi_img, roi_mask)
        except Exception as e:  # noqa: BLE001
            return EngineResult(image=image, engine=self.name,
                                elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
                                meta={"error": f"推理失败: {e}"})
        infer_ms = (time.perf_counter() - t1) * 1000
        out_roi = np.asarray(out_roi)
        # LaMa 输出 pad 到 mod 8，裁剪回 ROI 尺寸
        out_roi = out_roi[: roi_img.shape[0], : roi_img.shape[1]]

        # 只写回 mask 内像素
        result = rgb.copy()
        write = roi_mask > 0
        result[ry1:ry2, rx1:rx2][write] = out_roi[write]

        out_img = Image.fromarray(result)
        if enhance:
            # 只对修复区域做非锐化，避免整图被改动
            enhanced = out_img.filter(ImageFilter.UnsharpMask(radius=1.0, percent=100, threshold=3))
            ea = np.asarray(enhanced)
            out_arr = np.asarray(out_img).copy()
            for (x1, y1, x2, y2) in boxes:
                out_arr[y1:y2, x1:x2] = ea[y1:y2, x1:x2]
            out_img = Image.fromarray(out_arr)

        elapsed = (time.perf_counter() - t0) * 1000
        return EngineResult(
            image=out_img,
            engine=self.name,
            elapsed_ms=round(elapsed, 1),
            meta={
                "model": os.path.basename(self._model_path or "big-lama.pt"),
                "masked_pixels": int((mask > 0).sum()),
                "roi": [rx1, ry1, rx2, ry2],
                "infer_ms": round(infer_ms, 1),
                "enhance": enhance,
                "note": "笔画级mask + 分ROI推理 + 仅写回mask",
            },
        )
