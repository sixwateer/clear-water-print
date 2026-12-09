"""浅色淡水印（framework=faint）与触边 Coons 内缩取样回归测试。

背景：小红书/平台角标、AI 生成标识属于「浅灰半透明水印」，常与手写正文
笔画重叠。旧框架要么把笔画一起抹平（average 笔画 0%），要么几乎去不掉
（texture/text）。faint 先识别浅灰带，再按暗度分段计算软权重，最后只重建
浅灰像素；深色笔画核心逐字节不变。

配套移植：HTML 版构建期补丁中的「触边内缩取样」已同步到
engines/line_inpaint.py 的 _coons，非触边逐字节不变。

夹具全部为程序合成，不依赖任何用户私人图片或临时路径。
"""

import unittest

import cv2
import numpy as np
from PIL import Image, ImageDraw

from engines.opencv_engine import OpenCVEngine
from engines import line_inpaint
from api_v2 import FRAMEWORK_LABEL, resolve_framework


def make_faint_watermark_image(W=420, H=220):
    """白纸 + 深色手写笔画 + 浅灰半透明角标（部分与笔画重叠）。"""
    im = Image.new("RGB", (W, H), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # 深色手写笔画（模拟公式，灰度约 35）
    ink = (35, 35, 35)
    d.line([(30, 40), (160, 52), (250, 38)], fill=ink, width=4)
    d.line([(40, 90), (120, 105), (200, 88), (330, 100)], fill=ink, width=5)
    d.line([(60, 150), (110, 165), (190, 148), (300, 160)], fill=ink, width=4)
    for x, y in ((70, 55), (135, 70), (215, 60), (275, 120), (95, 135)):
        d.ellipse([x - 3, y - 3, x + 3, y + 3], fill=ink)
    # 浅灰半透明角标：圆角矩形描边 + 两行短条（灰度约 238，暗度 d≈17）
    faint = (238, 238, 238)
    d.rounded_rectangle([250, 120, 400, 175], radius=12, outline=faint, width=3)
    d.line([(268, 138), (330, 138)], fill=faint, width=5)
    d.line([(268, 152), (380, 152)], fill=faint, width=4)
    # 底部一行平台淡字，故意压在手写笔画附近
    for i in range(7):
        x = 60 + i * 34
        d.line([(x, 190), (x + 20, 190)], fill=faint, width=4)
    return im


RECT = [{"x": 240, "y": 110, "w": 170, "h": 100}]


def _gray(img):
    return cv2.cvtColor(np.asarray(img.convert("RGB")), cv2.COLOR_RGB2GRAY)


class TestFaintDetection(unittest.TestCase):
    def setUp(self):
        self.im = make_faint_watermark_image()
        self.eng = OpenCVEngine()

    def test_detects_faint_watermark_with_diagnostics(self):
        det = self.eng.detect_faint_watermark(self.im, RECT[0])
        self.assertTrue(det["has_faint"], det)
        self.assertEqual(det["suggest_framework"], "faint")
        self.assertEqual(det["darkness_range"], [3, 55])
        self.assertGreater(det["faint_ratio"], 0.01)
        self.assertGreater(det["stroke_ratio"], 0.0)
        # 水印与笔画重叠是可识别的能力边界
        self.assertGreater(det["overlap_ratio"], 0.0, det)

    def test_clean_paper_is_not_false_positive(self):
        clean = Image.new("RGB", (420, 220), (255, 255, 255))
        det = self.eng.detect_faint_watermark(clean, RECT[0])
        self.assertFalse(det["has_faint"], det)

    def test_empty_rect_is_safe(self):
        det = self.eng.detect_faint_watermark(self.im, {"x": 0, "y": 0, "w": 0, "h": 0})
        self.assertFalse(det["has_faint"])
        self.assertEqual(det["darkness_range"], [3, 55])


class TestFaintRemoval(unittest.TestCase):
    def setUp(self):
        self.im = make_faint_watermark_image()
        self.eng = OpenCVEngine()
        self.src = np.asarray(self.im.convert("RGB")).copy()
        self.g0 = _gray(self.im)
        self.strong = self.g0 < 150
        self.box = np.zeros(self.g0.shape, bool)
        r = RECT[0]
        self.box[r["y"]:r["y"] + r["h"], r["x"]:r["x"] + r["w"]] = True
        # 浅灰水印像素：暗度 6~38 且非笔画
        dd = 255.0 - self.g0.astype(np.float32)
        self.wm0 = (dd >= 6) & (dd <= 38) & (~self.strong) & self.box

    def test_removes_faint_watermark(self):
        r = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="faint")
        g = _gray(r.image)
        dd = 255.0 - g.astype(np.float32)
        wm_after = (dd >= 6) & (dd <= 38) & (~self.strong) & self.box
        before, after = int(self.wm0.sum()), int(wm_after.sum())
        self.assertGreater(before, 200, "合成夹具应含足量浅灰水印")
        self.assertLess(after, before * 0.4, "浅灰水印应去除大部分: %d -> %d" % (before, after))

    def test_stroke_core_is_byte_identical(self):
        r = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="faint")
        out = np.asarray(r.image.convert("RGB"))
        # 笔画核心逐字节不变（全图，不只框内）
        self.assertTrue(np.array_equal(out[self.strong], self.src[self.strong]))
        self.assertTrue(r.meta["faint"]["stroke_core_preserved"])

    def test_outside_rect_is_byte_identical(self):
        r = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="faint")
        out = np.asarray(r.image.convert("RGB"))
        self.assertTrue(np.array_equal(out[~self.box], self.src[~self.box]))
        self.assertEqual(r.meta["faint"]["residual_estimate"] >= 0, True)

    def test_meta_reports_algorithm_params(self):
        r = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="faint")
        self.assertEqual(r.meta["framework"], "faint")
        self.assertEqual(r.meta["actual_method"], "faint")
        self.assertEqual(r.meta["faint"]["darkness_range"], [3, 55])
        self.assertEqual(r.meta["faint"]["taper"], {"soft_from": 35, "hard_stop": 55})
        self.assertIn("faint_detection", r.meta)
        self.assertGreater(r.meta["faint"]["masked_pixels"], 0)

    def test_none_framework_keeps_legacy_behavior(self):
        """framework=None 不得触发 faint，保持旧 auto 路径。"""
        r = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework=None)
        self.assertNotIn("faint", r.meta)
        self.assertNotIn("faint_detection", r.meta)

    def test_faint_beats_other_frameworks_on_stroke_retention(self):
        """faint 是唯一兼顾去水印与保笔画的框架。

        注意：引擎只把修复结果写回 rect 内，所以笔画对比必须限定在框内。
        """
        inner = self.strong & self.box
        avg = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="average")
        avg_out = np.asarray(avg.image.convert("RGB"))
        # average 把框内笔画一并抹平，明显提亮
        self.assertGreater(float(avg_out[inner].mean()),
                           float(self.src[inner].mean()) + 100,
                           "average 应抹平框内笔画（对照组）")
        faint = self.eng.inpaint(self.im, RECT, strength=2, enhance=False, framework="faint")
        faint_out = np.asarray(faint.image.convert("RGB"))
        # faint 下笔画核心逐字节不变
        self.assertTrue(np.array_equal(faint_out[inner], self.src[inner]))


class TestApiRegistration(unittest.TestCase):
    def test_label_and_prompt_routing(self):
        self.assertIn("faint", FRAMEWORK_LABEL)
        fw, info = resolve_framework("prompt", "去掉右下角的 AI 标识，浅色淡水印")
        self.assertEqual(fw, "faint", info)
        self.assertEqual(resolve_framework("faint", "")[0], "faint")

    def test_form_description_lists_faint(self):
        import inspect
        import api_v2
        src = inspect.getsource(api_v2)
        self.assertIn("faint", src)


class TestEdgeCoons(unittest.TestCase):
    """_coons 触边内缩取样：非触边逐字节不变，触边不被污染边界拖黑。"""

    def _region(self, w=24, h=18, clean=200.0, dirty=0.0):
        arr = np.full((h * w * 3), clean, dtype=np.float32)
        # 最外一圈设为脏值，模拟 ROI 边界落在修复区内
        for j in range(h):
            for i in range(w):
                if i in (0, w - 1) or j in (0, h - 1):
                    arr[(j * w + i) * 3:(j * w + i) * 3 + 3] = dirty
        return arr

    def test_non_edge_is_byte_identical(self):
        reg = self._region()
        plain = line_inpaint._coons(reg, 24, 18)
        edge_off = line_inpaint._coons(
            reg, 24, 18,
            {"x1": 10, "y1": 10, "x2": 40, "y2": 40, "W": 100, "H": 100, "exp": 4})
        self.assertTrue(np.array_equal(plain, edge_off))

    def test_touching_edges_uses_inward_clean_boundary(self):
        reg = self._region()
        plain = line_inpaint._coons(reg, 24, 18)
        inset = line_inpaint._coons(
            reg, 24, 18,
            {"x1": 0, "y1": 0, "x2": 24, "y2": 18, "W": 24, "H": 18, "exp": 4})
        # 内缩后取样落在干净区（200），输出应显著高于被脏边界污染的旧结果。
        # 四条取样边的端点仍位于 ROI 最外列，会有少量残留，因此用相对提升 +
        # 中心区域接近干净值共同判定，而不是要求整体等于 200。
        self.assertGreater(float(inset.mean()), float(plain.mean()) + 100,
                           "触边应内缩取样: inset=%.1f plain=%.1f" %
                           (inset.mean(), plain.mean()))
        center = inset.reshape(18, 24, 3)[6:12, 8:16]
        self.assertGreater(float(center.mean()), 190.0,
                           "内缩后中心区域应接近干净值: %.1f" % center.mean())

    def test_only_one_side_touching(self):
        reg = self._region()
        left = line_inpaint._coons(
            reg, 24, 18,
            {"x1": 0, "y1": 5, "x2": 20, "y2": 18, "W": 100, "H": 100, "exp": 3})
        plain = line_inpaint._coons(reg, 24, 18)
        self.assertGreater(float(left.mean()), float(plain.mean()))

    def test_no_edge_argument_preserves_old_api(self):
        reg = self._region()
        out = line_inpaint._coons(reg, 24, 18)
        self.assertEqual(out.shape, reg.shape)
        self.assertEqual(out.dtype, reg.dtype)


if __name__ == "__main__":
    unittest.main()
