"""羽化贴回 API 测试：feather 参数真生效，框外逐字节不变。"""
import asyncio
import io
import json
import unittest

import numpy as np
from fastapi import UploadFile
from PIL import Image, ImageDraw

import api_v2


def _grad_image() -> Image.Image:
    """渐变背景（便于观察边界接缝）。"""
    arr = np.zeros((120, 160, 3), dtype=np.uint8)
    for x in range(160):
        arr[:, x, :] = int(x * 255 / 160)
    return Image.fromarray(arr)


def _upload(im: Image.Image, name: str) -> UploadFile:
    b = io.BytesIO()
    im.save(b, format="PNG")
    return UploadFile(filename=name, file=io.BytesIO(b.getvalue()))


def _kw(file, rects, **over):
    kw = dict(
        file=file, rects=json.dumps(rects), source_url=None, image_index=0,
        watermark_type="auto", template_id=None, strength=2, enhance=False, face=False,
        authorized=True, prefer_engine="opencv", strict_quality=False,
        framework="smart", prompt="", strict_box=True, effect="inpaint", polygon="",
        feather=0,
    )
    kw.update(over)
    return kw


class TestFeatherAPI(unittest.TestCase):
    def test_feather_0_hard_writeback(self):
        """feather=0 时行为与旧版一致（框内硬写回、框外不变）。"""
        im = _grad_image()
        rect = [{"x": 40, "y": 30, "w": 60, "h": 50}]
        resp = asyncio.run(api_v2.process_fusion(**_kw(_upload(im, "a.png"), rect, feather=0)))
        self.assertEqual(resp.status_code, 200)
        out = np.asarray(Image.open(io.BytesIO(resp.body)).convert("RGB"))
        src = np.asarray(im)
        # 框外逐字节不变
        mask = np.zeros((120, 160), bool)
        mask[30:80, 40:100] = True
        self.assertTrue(np.array_equal(out[~mask], src[~mask]))

    def test_feather_6_edge_softened(self):
        """feather=6 时框内边缘渐变，框外仍逐字节不变。"""
        im = _grad_image()
        rect = [{"x": 40, "y": 30, "w": 60, "h": 50}]
        resp0 = asyncio.run(api_v2.process_fusion(**_kw(_upload(im, "a.png"), rect, feather=0)))
        resp6 = asyncio.run(api_v2.process_fusion(**_kw(_upload(im, "a.png"), rect, feather=6)))
        self.assertEqual(resp6.status_code, 200)
        out0 = np.asarray(Image.open(io.BytesIO(resp0.body)).convert("RGB")).astype(float)
        out6 = np.asarray(Image.open(io.BytesIO(resp6.body)).convert("RGB")).astype(float)
        src = np.asarray(im).astype(float)
        mask = np.zeros((120, 160), bool)
        mask[30:80, 40:100] = True
        # 框外两者都与原图一致
        self.assertTrue(np.array_equal(out6[~mask], src[~mask]))
        # 羽化版在框内边缘更接近原图（渐变回原图）
        edge = np.zeros((120, 160), bool)
        edge[30:80, 40:46] = True   # 框内左边缘 6px
        d0 = np.abs(out0[edge] - src[edge]).mean()
        d6 = np.abs(out6[edge] - src[edge]).mean()
        self.assertLess(d6, d0, f"羽化边缘未更接近原图: hard={d0:.2f} feather={d6:.2f}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
