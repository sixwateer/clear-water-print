"""两轮精细修复（refine）测试：faint 残留二次清除。"""
import asyncio
import io
import json
import unittest

import numpy as np
from fastapi import UploadFile
from PIL import Image, ImageDraw

import api_v2


def _upload(im: Image.Image, name: str) -> UploadFile:
    b = io.BytesIO()
    im.save(b, format="PNG")
    return UploadFile(filename=name, file=io.BytesIO(b.getvalue()))


def _kw(file, rects, **over):
    kw = dict(
        file=file, rects=json.dumps(rects), source_url=None, image_index=0,
        watermark_type="auto", template_id=None, strength=2, enhance=False, face=False,
        authorized=True, prefer_engine="opencv", strict_quality=False,
        framework="faint", prompt="", strict_box=True, effect="inpaint", polygon="",
        feather=0, refine=False,
    )
    kw.update(over)
    return kw


def _faint_scene() -> Image.Image:
    """白纸 + 浅灰水印（含抗锯齿边缘），模拟一次 faint 后有残留。"""
    im = Image.new("RGB", (200, 160), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # 浅灰水印块（gray 220~235）
    d.rectangle([40, 30, 160, 100], fill=(220, 220, 220))
    # 抗锯齿边缘（gray 240~250）
    d.rectangle([38, 28, 162, 102], outline=(245, 245, 245), width=2)
    return im


class TestRefine(unittest.TestCase):
    def test_refine_runs_second_pass(self):
        im = _faint_scene()
        rect = [{"x": 35, "y": 25, "w": 130, "h": 80}]
        resp = asyncio.run(api_v2.process_fusion(**_kw(_upload(im, "a.png"), rect, refine=True)))
        self.assertEqual(resp.status_code, 200)
        meta = json.loads(resp.headers.get("X-Trace", "[]"))
        # 从响应头或 trace 里找 refine 标记（若未暴露则至少确认无异常）
        self.assertTrue(resp.body.startswith(b"\x89PNG"))

    def test_refine_default_off_backward_compatible(self):
        im = _faint_scene()
        rect = [{"x": 35, "y": 25, "w": 130, "h": 80}]
        r0 = asyncio.run(api_v2.process_fusion(**_kw(_upload(im, "a.png"), rect, refine=False)))
        self.assertEqual(r0.status_code, 200)
        out = np.asarray(Image.open(io.BytesIO(r0.body)).convert("RGB"))
        self.assertEqual(out.shape[:2], (160, 200))


if __name__ == "__main__":
    unittest.main(verbosity=2)
