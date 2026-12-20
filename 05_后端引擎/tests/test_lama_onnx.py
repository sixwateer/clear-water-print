"""LaMA ONNX 后端引擎测试（模型存在时跑真实推理，否则跳过）。"""

import io
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from engines.lama_onnx_engine import LamaOnnxEngine, _MODEL_FILE


class TestLamaOnnxMask(unittest.TestCase):
    """mask 逻辑单测（不依赖模型）。"""

    def setUp(self):
        self.eng = LamaOnnxEngine()

    def test_local_contrast_marks_watermark_not_paper(self):
        # 米黄纸面 225 + 浅灰水印 210
        a = np.full((100, 100, 3), 225, dtype=np.uint8)
        a[40:60, 20:80] = 210
        mask = self.eng._build_mask(a, [{"x": 10, "y": 30, "w": 80, "h": 40}], "local-contrast")
        self.assertTrue(mask[50, 50], "水印核心应被标记")
        self.assertFalse(mask[10, 10], "纸面不应被标记")

    def test_mask_limited_to_rects(self):
        a = np.full((100, 100, 3), 225, dtype=np.uint8)
        a[40:60, 20:80] = 210
        mask = self.eng._build_mask(a, [{"x": 10, "y": 30, "w": 80, "h": 40}], "local-contrast")
        # 框外必须全 False
        self.assertFalse(mask[:30].any())
        self.assertFalse(mask[70:].any())
        self.assertFalse(mask[:, :10].any())
        self.assertFalse(mask[:, 90:].any())

    def test_stroke_mode(self):
        a = np.full((100, 100, 3), 100, dtype=np.uint8)
        a[40:60, 20:80] = 200  # 亮笔画
        mask = self.eng._build_mask(a, [{"x": 10, "y": 30, "w": 80, "h": 40}], "stroke")
        self.assertTrue(mask[50, 50])


@unittest.skipUnless(_MODEL_FILE.exists(), "LaMA ONNX 模型未下载")
class TestLamaOnnxInference(unittest.TestCase):
    """真实推理测试。"""

    def test_available_and_inpaint(self):
        eng = LamaOnnxEngine()
        self.assertTrue(eng.available, eng.error)
        # 合成浅水印图
        a = np.full((128, 128, 3), 225, dtype=np.uint8)
        a[60:80, 30:100] = 210
        img = Image.fromarray(a)
        result = eng.inpaint(img, [{"x": 20, "y": 50, "w": 90, "h": 40}], mask_mode="local-contrast")
        self.assertEqual(result.engine, "lama_onnx")
        self.assertEqual(result.image.size, (128, 128))
        # 框外逐字节不变
        out = np.asarray(result.image)
        self.assertTrue(np.array_equal(a[:50], out[:50]), "框外上方应不变")


if __name__ == "__main__":
    unittest.main()
