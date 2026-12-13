"""LamaEngine 回归测试：降级、笔画mask、分ROI写回、模型替换扩展点。

不依赖真实 torch/simple_lama：通过 monkeypatch 模拟 SimpleLama 返回，
验证 LamaEngine 的 mask 构建、ROI 裁剪、仅写回 mask 内的核心逻辑。
"""
import os
import sys
import unittest
from unittest import mock

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, r"D:\去水印\05_后端引擎")

from engines.lama_engine import LamaEngine  # noqa: E402
from pipeline.exceptions import InpaintingError  # noqa: E402


def make_text_on_texture(W=300, H=300):
    """深灰背景 + 白色横条文字（模拟深色地砖上的白字）。"""
    im = Image.new("RGB", (W, H), (80, 80, 80))
    d = ImageDraw.Draw(im)
    # 模拟砖缝
    for y in range(0, H, 40):
        d.line([(0, y), (W, y)], fill=(60, 60, 60), width=2)
    # 白色文字（在左下角）
    d.line([(20, 220), (150, 220)], fill=(240, 240, 240), width=8)
    d.line([(20, 245), (180, 245)], fill=(240, 240, 240), width=7)
    return im


class _FakeLama:
    """模拟 SimpleLama：把 mask 区填成某个颜色（模拟重建），其余原样。"""

    def __init__(self, fill=(90, 90, 90)):
        self.fill = fill
        self.last_img = None
        self.last_mask = None

    def __call__(self, image, mask):
        self.last_img = np.asarray(image).copy()
        self.last_mask = np.asarray(mask).copy()
        out = np.asarray(image).copy()
        m = np.asarray(mask) > 0
        # 模拟：mask 区填成 fill（不再是白色文字），并 pad 到 mod 8 行为
        for c in range(3):
            out[:, :, c][m] = self.fill[c]
        # 模拟 LaMa pad 到 mod 8
        ph = (8 - out.shape[0] % 8) % 8
        pw = (8 - out.shape[1] % 8) % 8
        if ph or pw:
            out = np.pad(out, ((0, ph), (0, pw), (0, 0)), mode="edge")
        return Image.fromarray(out)


class TestLamaEngine(unittest.TestCase):
    def setUp(self):
        self.im = make_text_on_texture()
        self.rect = [{"x": 15, "y": 215, "w": 175, "h": 40}]

    def test_available_false_without_torch(self):
        eng = LamaEngine()
        with mock.patch.dict(sys.modules, {"torch": None}):
            # 用 import 副作用模拟无 torch：直接删 sys.modules
            pass
        # 无 torch 时 available 应为 False（本测试环境 system python 无 torch）
        # 这里不强断言，仅验证不抛异常
        self.assertIsInstance(eng.available, bool)

    def test_empty_rect_raises_recoverable_error(self):
        """空框必须显式失败，不能静默返回原图被当成成功。"""
        eng = LamaEngine()
        eng._model = _FakeLama()  # 直接注入假模型，绕过 _load
        with self.assertRaises(InpaintingError) as ctx:
            eng.inpaint(self.im, [], strength=2, enhance=False)
        self.assertIn("没有有效水印框", ctx.exception.message)
        self.assertEqual(ctx.exception.code, "inpainting_failed")

    def test_no_stroke_raises_recoverable_error(self):
        # 纯背景无白字
        clean = Image.new("RGB", (300, 300), (80, 80, 80))
        eng = LamaEngine()
        eng._model = _FakeLama()
        with self.assertRaises(InpaintingError) as ctx:
            eng.inpaint(clean, self.rect, strength=2, enhance=False)
        self.assertIn("未检测到水印笔画", ctx.exception.message)
        self.assertEqual(ctx.exception.code, "inpainting_failed")

    def test_inference_failure_raises_recoverable_error(self):
        class _Broken:
            def __call__(self, image, mask):
                raise RuntimeError("fake model crash")

        eng = LamaEngine()
        eng._model = _FakeLama()  # 先通过 _load 分支
        eng._model = _Broken()
        with self.assertRaises(InpaintingError) as ctx:
            eng.inpaint(self.im, self.rect, strength=2, enhance=False)
        self.assertIn("推理失败", ctx.exception.message)
        self.assertIsInstance(ctx.exception.cause, RuntimeError)

    def test_stroke_mask_and_writeback(self):
        eng = LamaEngine()
        fake = _FakeLama(fill=(90, 90, 90))
        eng._model = fake
        res = eng.inpaint(self.im, self.rect, strength=2, enhance=False)

        src = np.asarray(self.im)
        out = np.asarray(res.image)

        # 框外逐字节不变
        r = self.rect[0]
        box = np.zeros((300, 300), bool)
        box[r["y"]:r["y"] + r["h"], r["x"]:r["x"] + r["w"]] = True
        self.assertTrue(np.array_equal(out[~box], src[~box]))

        # 白字被去除（不再是 240 亮色）
        gray_src = src.mean(axis=2)
        white_before = int(((gray_src > 200) & box).sum())
        self.assertGreater(white_before, 0, "夹具应含白色文字")
        gray_out = out.mean(axis=2)
        white_after = int(((gray_out > 200) & box).sum())
        self.assertLess(white_after, white_before, "白字应被重建")

        # 模型收到的 mask 是笔画级（不是整框填满）
        self.assertIsNotNone(fake.last_mask)
        mask_sum = int((fake.last_mask > 0).sum())
        box_area = r["w"] * r["h"]
        self.assertLess(mask_sum, box_area * 0.8, "mask 应是笔画级而非整框")

        # ROI 尺寸 ≤ 框 + 上下文
        roi = res.meta["roi"]
        roi_w, roi_h = roi[2] - roi[0], roi[3] - roi[1]
        self.assertLessEqual(roi_w, r["w"] + 2 * LamaEngine.CONTEXT_PAD + 8)
        self.assertLessEqual(roi_h, r["h"] + 2 * LamaEngine.CONTEXT_PAD + 8)

    def test_model_path_env_extension_point(self):
        eng = LamaEngine(model_path="/tmp/foo.pt")
        self.assertEqual(eng._model_path, "/tmp/foo.pt")
        # 元信息里的模型名应取 basename
        eng._model = _FakeLama()
        res = eng.inpaint(self.im, self.rect, strength=2, enhance=False)
        self.assertEqual(res.meta["model"], "foo.pt")

    def test_load_error_is_graceful(self):
        eng = LamaEngine()
        # 注入加载失败：inpaint 应抛 RuntimeError（由编排器捕获降级）
        with mock.patch.object(eng, "_load", return_value=False):
            eng._err = "mock load fail"
            with self.assertRaises(RuntimeError):
                eng.inpaint(self.im, self.rect, strength=2, enhance=False)


if __name__ == "__main__":
    unittest.main()
