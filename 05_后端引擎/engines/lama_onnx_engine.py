"""LaMA AI 修复引擎（ONNX 版，onnxruntime CPU，零 torch 依赖）。

与前端 `02_HTML版/batch_build/lama_engine.js` 同口径：
- 模型：lama_512_int8.onnx（62MB，int8 量化，CPU 可跑）
- 输入：4 通道 packing = RGB(0~1) + mask(0/1)，mask 区域 RGB 置零
- tile 512 / overlap 32 / ramp 羽化，只写回 mask 内像素
- ROI 外扩 64px 给模型上下文，避免整图推理

mask 策略（与前端"亮笔画"不同，针对浅灰半透明水印）：
- 默认 local-contrast：框内 gray>=180 且比局部 21x21 最亮基线暗 d∈[2,45] 的像素
  （小红书浅水印这种"纸面上的浅灰字"），3x3 膨胀覆盖抗锯齿边。
- 可通过 mask_mode='stroke' 切回前端亮笔画口径（gray>140）。

框外逐字节不变：只有 mask 内像素被模型输出替换，其余原样。
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .base import BaseEngine, EngineResult

_MODEL_DIR = Path(__file__).resolve().parent.parent / "models"
_MODEL_FILE = _MODEL_DIR / "lama_512_int8.onnx"

TILE = 512
OVERLAP = 32
CONTEXT_PAD = 64


class LamaOnnxEngine(BaseEngine):
    name = "lama_onnx"
    label = "LaMA AI 智能修复（ONNX·CPU·零依赖）"
    requires_model = True

    def __init__(self, model_path: str | None = None):
        self._path = Path(model_path) if model_path else (
            Path(os.environ["LAMA_ONNX_MODEL"]) if os.environ.get("LAMA_ONNX_MODEL") else _MODEL_FILE
        )
        self._sess = None
        self._err: str | None = None

    # ---------- 可用性 ----------
    @property
    def available(self) -> bool:
        if not self._path.exists():
            self._err = f"模型文件不存在：{self._path}"
            return False
        if self._sess is not None:
            return True
        try:
            import onnxruntime as ort  # noqa: F401
            return True
        except Exception as e:  # pragma: no cover
            self._err = f"onnxruntime 未安装：{e}"
            return False

    @property
    def error(self) -> str | None:
        return self._err

    def _session(self):
        if self._sess is not None:
            return self._sess
        import onnxruntime as ort
        so = ort.SessionOptions()
        so.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
        self._sess = ort.InferenceSession(
            str(self._path), so, providers=["CPUExecutionProvider"]
        )
        self._in_name = self._sess.get_inputs()[0].name
        self._out_name = self._sess.get_outputs()[0].name
        return self._sess

    # ---------- mask ----------
    @staticmethod
    def _local_max(gray: np.ndarray, r: int = 10) -> np.ndarray:
        """21x21 局部最大值（可分离：先横向 max 再纵向 max）。"""
        from scipy.ndimage import maximum_filter1d
        return maximum_filter1d(maximum_filter1d(gray, 2 * r + 1, axis=1), 2 * r + 1, axis=0)

    def _build_mask(self, rgb: np.ndarray, rects: list[dict], mode: str) -> np.ndarray:
        H, W = rgb.shape[:2]
        gray = (rgb[:, :, 0] * 0.299 + rgb[:, :, 1] * 0.587 + rgb[:, :, 2] * 0.114)
        mask = np.zeros((H, W), dtype=bool)
        if mode == "stroke":
            for rc in rects:
                x, y = max(0, int(rc["x"])), max(0, int(rc["y"]))
                x2, y2 = min(W, int(rc["x"] + rc["w"])), min(H, int(rc["y"] + rc["h"]))
                mask[y:y2, x:x2] |= gray[y:y2, x:x2] > 140
        else:  # local-contrast（默认，浅灰水印）
            bg = self._local_max(gray)
            d = bg - gray
            for rc in rects:
                x, y = max(0, int(rc["x"])), max(0, int(rc["y"]))
                x2, y2 = min(W, int(rc["x"] + rc["w"])), min(H, int(rc["y"] + rc["h"]))
                if x2 <= x or y2 <= y:
                    continue
                sel = (gray[y:y2, x:x2] >= 180) & (d[y:y2, x:x2] >= 2) & (d[y:y2, x:x2] <= 45)
                mask[y:y2, x:x2] |= sel
        # 3x3 膨胀，限制在各框内
        if mask.any():
            from scipy.ndimage import binary_dilation
            mask = binary_dilation(mask, structure=np.ones((3, 3), dtype=bool))
            keep = np.zeros((H, W), dtype=bool)
            for rc in rects:
                x, y = max(0, int(rc["x"])), max(0, int(rc["y"]))
                x2, y2 = min(W, int(rc["x"] + rc["w"])), min(H, int(rc["y"] + rc["h"]))
                keep[y:y2, x:x2] = True
            mask &= keep
        return mask

    @staticmethod
    def _reflect(v: int, n: int) -> int:
        v = v % (2 * n)
        return v if v < n else 2 * n - 1 - v

    def _tile_input(self, rgb: np.ndarray, mask: np.ndarray, tx: int, ty: int) -> np.ndarray:
        H, W = mask.shape
        out = np.zeros((1, 4, TILE, TILE), dtype=np.float32)
        ys = np.array([self._reflect(ty + j, H) for j in range(TILE)])
        xs = np.array([self._reflect(tx + i, W) for i in range(TILE)])
        patch = rgb[np.ix_(ys, xs)].astype(np.float32) / 255.0
        m = mask[np.ix_(ys, xs)].astype(np.float32)
        patch[m > 0] = 0.0  # hole 置零
        out[0, 0] = patch[:, :, 0]
        out[0, 1] = patch[:, :, 1]
        out[0, 2] = patch[:, :, 2]
        out[0, 3] = m
        return out

    @staticmethod
    def _feather1d(d: int, has_before: bool, has_after: bool) -> float:
        w = 1.0
        if has_before:
            w = min(w, d / OVERLAP)
        if has_after:
            w = min(w, (TILE - 1 - d) / OVERLAP)
        return max(0.0, w)

    # ---------- 主入口 ----------
    def inpaint(
        self,
        image: Image.Image,
        rects: list[dict],
        strength: int = 2,
        enhance: bool = True,
        face: bool = False,
        **kwargs,
    ) -> EngineResult:
        t0 = time.time()
        if not self.available:
            raise RuntimeError(self._err or "LaMA ONNX 不可用")
        if not rects:
            raise ValueError("没有有效的待修复区域")

        src = np.asarray(image.convert("RGB"))
        H, W = src.shape[:2]
        mode = kwargs.get("mask_mode", "local-contrast")
        mask = self._build_mask(src, rects, mode)
        if not mask.any():
            raise RuntimeError("未检测到可修复的水印像素（mask 为空）")

        # ROI = 各框外扩 CONTEXT_PAD 后合并
        boxes = []
        for rc in rects:
            x, y = max(0, int(rc["x"])), max(0, int(rc["y"]))
            x2, y2 = min(W, int(rc["x"] + rc["w"])), min(H, int(rc["y"] + rc["h"]))
            boxes.append((max(0, x - CONTEXT_PAD), max(0, y - CONTEXT_PAD),
                          min(W, x2 + CONTEXT_PAD), min(H, y2 + CONTEXT_PAD)))
        rx0 = min(b[0] for b in boxes); ry0 = min(b[1] for b in boxes)
        rx1 = max(b[2] for b in boxes); ry1 = max(b[3] for b in boxes)
        roi = src[ry0:ry1, rx0:rx1].copy()
        roi_mask = mask[ry0:ry1, rx0:rx1].copy()
        rh, rw = roi.shape[:2]

        sess = self._session()
        acc = np.zeros((rh, rw, 3), dtype=np.float32)
        acc_w = np.zeros((rh, rw), dtype=np.float32)

        step = TILE - OVERLAP
        for ty in range(0, rh, step):
            for tx in range(0, rw, step):
                # 该 tile 是否有 mask
                sx0, sy0 = max(0, tx), max(0, ty)
                sx1, sy1 = min(rw, tx + TILE), min(rh, ty + TILE)
                if not roi_mask[sy0:sy1, sx0:sx1].any():
                    continue
                feed = self._tile_input(roi, roi_mask, tx, ty)
                out = sess.run([self._out_name], {self._in_name: feed})[0]
                pred = np.clip(out[0].transpose(1, 2, 0) * 255.0, 0, 255)  # (TILE,TILE,3)

                # ramp 权重
                wy = np.array([self._feather1d(j, ty > 0, ty + TILE < rh) for j in range(TILE)])
                wx = np.array([self._feather1d(i, tx > 0, tx + TILE < rw) for i in range(TILE)])
                w = np.outer(wy, wx).astype(np.float32)

                # 累加（只累加 mask 区域）
                dst_y0, dst_y1 = sy0, sy1
                dst_x0, dst_x1 = sx0, sx1
                src_y0, src_x0 = sy0 - ty, sx0 - tx
                src_y1, src_x1 = sy1 - ty, sx1 - tx
                ww = w[src_y0:src_y1, src_x0:src_x1]
                mm = roi_mask[dst_y0:dst_y1, dst_x0:dst_x1]
                wm = ww * mm
                acc[dst_y0:dst_y1, dst_x0:dst_x1] += pred[src_y0:src_y1, src_x0:src_x1] * wm[:, :, None]
                acc_w[dst_y0:dst_y1, dst_x0:dst_x1] += wm

        result = src.copy()
        valid = acc_w > 1e-6
        blended = np.where(valid[:, :, None], acc / np.maximum(acc_w[:, :, None], 1e-6), 0)
        # 只写回 mask 内（整图像素坐标）
        roi_result = np.where(roi_mask[:, :, None], blended, roi)
        result[ry0:ry1, rx0:rx1] = roi_result

        return EngineResult(
            image=Image.fromarray(result.astype(np.uint8), "RGB"),
            engine=self.name,
            elapsed_ms=(time.time() - t0) * 1000,
            meta={"model": str(self._path), "mask_mode": mode,
                  "mask_pixels": int(mask.sum()), "tiles": "onnx-cpu"},
        )
