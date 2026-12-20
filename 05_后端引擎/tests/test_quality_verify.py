"""批量效果验证模块测试（问题 C）。"""
import io
import unittest

from PIL import Image, ImageDraw

from pipeline.quality_verify import verify_repair


def _png(im: Image.Image) -> bytes:
    b = io.BytesIO()
    im.save(b, format="PNG")
    return b.getvalue()


class TestQualityVerify(unittest.TestCase):
    def test_pass_when_in_box_changed_outside_unchanged(self):
        src = Image.new("RGB", (100, 80), (250, 250, 250))
        out = src.copy()
        d = ImageDraw.Draw(out)
        d.rectangle([12, 12, 38, 28], fill=(255, 255, 255),
                    outline=(255, 255, 255))  # 框内拉白（留边界余量，显式无描边）
        q = verify_repair(_png(src), _png(out), [{"x": 10, "y": 10, "w": 30, "h": 20}])
        self.assertTrue(q["ok"])
        self.assertEqual(q["verdict"], "pass")
        self.assertGreater(q["changed_in_box"], 0)
        self.assertEqual(q["changed_outside_box"], 0)
        self.assertTrue(q["stroke_preserved"])

    def test_no_change_verdict(self):
        src = Image.new("RGB", (60, 60), (200, 200, 200))
        q = verify_repair(_png(src), _png(src.copy()), [{"x": 5, "y": 5, "w": 20, "h": 20}])
        self.assertEqual(q["verdict"], "no_change")
        self.assertEqual(q["changed_in_box"], 0)

    def test_strict_box_violated(self):
        src = Image.new("RGB", (60, 60), (200, 200, 200))
        out = src.copy()
        ImageDraw.Draw(out).rectangle([45, 45, 55, 55], fill=(0, 0, 0))  # 框外改动
        q = verify_repair(_png(src), _png(out), [{"x": 5, "y": 5, "w": 20, "h": 20}])
        self.assertEqual(q["verdict"], "strict_box_violated")
        self.assertGreater(q["changed_outside_box"], 0)

    def test_stroke_damaged(self):
        src = Image.new("RGB", (60, 60), (250, 250, 250))
        ImageDraw.Draw(src).rectangle([10, 10, 30, 30], fill=(20, 20, 20))  # 深墨
        out = src.copy()  # 背景不变
        ImageDraw.Draw(out).rectangle([10, 10, 30, 30], fill=(250, 250, 250))  # 深墨被抹白
        q = verify_repair(_png(src), _png(out), [{"x": 5, "y": 5, "w": 40, "h": 40}])
        self.assertFalse(q["stroke_preserved"])
        self.assertEqual(q["verdict"], "stroke_damaged")

    def test_size_mismatch(self):
        a = Image.new("RGB", (60, 60), (200, 200, 200))
        b = Image.new("RGB", (80, 60), (200, 200, 200))
        q = verify_repair(_png(a), _png(b), [{"x": 5, "y": 5, "w": 20, "h": 20}])
        self.assertFalse(q["size_match"])
        self.assertFalse(q["ok"])
        self.assertIn("error", q)

    def test_bad_bytes(self):
        q = verify_repair(b"not-an-image", b"also-bad", [{"x": 0, "y": 0, "w": 10, "h": 10}])
        self.assertFalse(q["ok"])
        self.assertIn("error", q)

    def test_no_rects(self):
        a = Image.new("RGB", (60, 60), (200, 200, 200))
        q = verify_repair(_png(a), _png(a.copy()), [])
        self.assertFalse(q["ok"])
        self.assertIn("error", q)


if __name__ == "__main__":
    unittest.main(verbosity=2)
