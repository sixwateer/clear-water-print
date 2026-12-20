"""PDF 多页批量修复端点测试（POST /api/v2/batch/pdf）。

用 PyMuPDF 生成合成 PDF（每页一张白底 + 右下角浅灰水印的图），覆盖：
- 多页修复成功、合成 PDF 页数 / ZIP 条目数
- 逐页错误隔离（某页修复失败，其余页照常进结果）
- 未授权 422
- 自动定位 vs 手动框（归一化 / 绝对）两种模式
- 与单图 /process 逐字节一致

若当前环境未安装 PyMuPDF，整类 skip（不会假装通过）。
安装：pip install 'pymupdf>=1.24'
"""
import asyncio
import io
import json
import unittest
import zipfile
from unittest import mock

from fastapi import UploadFile
from PIL import Image, ImageDraw

import api_v2
from engines import pdf_watermark

try:
    import pymupdf as fitz  # PyMuPDF 1.24+ 推荐名
    HAS_PYMUPDF = True
except ImportError:
    try:
        import fitz  # 旧版兼容
        HAS_PYMUPDF = True
    except ImportError:
        fitz = None
        HAS_PYMUPDF = False

SKIP_REASON = "未安装 PyMuPDF，跳过 PDF 批量测试（pip install 'pymupdf>=1.24'）"

# PDF 页尺寸（point）；水印框在页面右下角，灰值 205 落在 faint 的 d∈[3,55]
PAGE_W, PAGE_H = 120, 80
WM_PT = {"x": 70, "y": 60, "w": 40, "h": 12}
NORMALIZED_RECT = {
    "x": WM_PT["x"] / PAGE_W, "y": WM_PT["y"] / PAGE_H,
    "w": WM_PT["w"] / PAGE_W, "h": WM_PT["h"] / PAGE_H,
}


def _page_image(with_mark: bool = True, gray: int = 205) -> Image.Image:
    im = Image.new("RGB", (PAGE_W * 2, PAGE_H * 2), (255, 255, 255))
    if with_mark:
        x, y, w, h = (WM_PT["x"] * 2, WM_PT["y"] * 2, WM_PT["w"] * 2, WM_PT["h"] * 2)
        ImageDraw.Draw(im).rectangle([x, y, x + w, y + h], fill=(gray, gray, gray))
    return im


def _make_pdf(count: int = 3, marks: tuple[bool, ...] | None = None) -> bytes:
    """生成 count 页合成 PDF；marks 指定哪些页有右下角浅灰水印。"""
    doc = fitz.open()
    try:
        for i in range(count):
            page = doc.new_page(width=PAGE_W, height=PAGE_H)
            im = _page_image(with_mark=(marks[i] if marks else True))
            buf = io.BytesIO()
            im.save(buf, format="PNG")
            page.insert_image(page.rect, stream=buf.getvalue())
        return doc.tobytes(garbage=4, deflate=True)
    finally:
        doc.close()


def _upload_pdf(pdf_bytes: bytes, name: str = "doc.pdf") -> UploadFile:
    return UploadFile(filename=name, file=io.BytesIO(pdf_bytes))


def _pdf_kwargs(pdf_bytes: bytes, **overrides) -> dict:
    kw = dict(
        file=_upload_pdf(pdf_bytes), rects="", framework="faint", prompt="",
        strength=2, enhance=False, face=False, authorized=True,
        prefer_engine="opencv", strict_quality=False, strict_box=True,
        dpi=150, format="pdf",
    )
    kw.update(overrides)
    return kw


def _single_kwargs(image: Image.Image, rect: dict, **overrides) -> dict:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    kw = dict(
        file=UploadFile(filename="page.png", file=io.BytesIO(buf.getvalue())),
        rects=json.dumps([rect]), source_url=None, watermark_type="auto",
        template_id=None, strength=2, enhance=False, face=False, authorized=True,
        prefer_engine="opencv", strict_quality=False, framework="faint", prompt="",
        strict_box=True, effect="inpaint", polygon="",
    )
    kw.update(overrides)
    return kw


@unittest.skipUnless(HAS_PYMUPDF, SKIP_REASON)
class TestPdfBatch(unittest.TestCase):
    def test_multipage_pdf_success_and_headers(self):
        resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(_make_pdf(3),
                                            rects=json.dumps([NORMALIZED_RECT]))))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.media_type, "application/pdf")
        self.assertEqual(resp.headers["X-Pdf-Pages"], "3")
        self.assertEqual(resp.headers["X-Succeeded"], "3")
        self.assertEqual(resp.headers["X-Failed"], "0")
        self.assertEqual(json.loads(resp.headers["X-Pdf-Errors"]), [])
        with fitz.open(stream=resp.body, filetype="pdf") as doc:
            self.assertEqual(doc.page_count, 3)
            for page in doc:
                self.assertGreater(page.rect.width, 0)

    def test_zip_entry_count(self):
        resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(
            _make_pdf(3), rects=json.dumps([NORMALIZED_RECT]), format="zip")))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.media_type, "application/zip")
        self.assertEqual(resp.headers["X-Succeeded"], "3")
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertEqual(zf.namelist(), ["01.png", "02.png", "03.png"])
            for name in zf.namelist():
                self.assertEqual(Image.open(io.BytesIO(zf.read(name))).size, (250, 167))

    def test_page_error_isolation(self):
        original = api_v2.process_fusion

        async def fail_second(file, rects, **kw):
            if (file.filename or "").endswith("page_2.png"):
                return api_v2.JSONResponse(
                    {"error": {"code": "fake_page_error", "message": "boom"}},
                    status_code=422,
                )
            return await original(file=file, rects=rects, **kw)

        pdf = _make_pdf(3)
        with mock.patch.object(api_v2, "process_fusion", side_effect=fail_second):
            resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(
                pdf, rects=json.dumps([NORMALIZED_RECT]))))
        self.assertEqual(resp.headers["X-Succeeded"], "2")
        self.assertEqual(resp.headers["X-Failed"], "1")
        errors = json.loads(resp.headers["X-Pdf-Errors"])
        self.assertEqual([e["page"] for e in errors], [2])
        self.assertEqual(errors[0]["error"]["code"], "fake_page_error")
        with fitz.open(stream=resp.body, filetype="pdf") as doc:
            self.assertEqual(doc.page_count, 2)  # 失败页跳过

    def test_unauthorized_rejected(self):
        resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(
            _make_pdf(2), authorized=False)))
        self.assertEqual(resp.status_code, 422)
        body = json.loads(resp.body)
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "unauthorized")

    def test_auto_locate_mode(self):
        """不传 rects：每页自动定位右下角浅灰水印，并把定位框送进单图流水线。"""
        seen: list[dict] = []
        original = api_v2.process_fusion

        async def capture(file, rects, **kw):
            seen.append(json.loads(rects)[0])
            return await original(file=file, rects=rects, **kw)

        with mock.patch.object(api_v2, "process_fusion", side_effect=capture):
            resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(_make_pdf(2))))
        self.assertEqual(resp.headers["X-Succeeded"], "2")
        self.assertEqual(len(seen), 2)
        for rect in seen:
            # 自动定位框必须落在右下角区域
            self.assertGreaterEqual(rect["x"], 250 * 0.5)
            self.assertGreaterEqual(rect["y"], 167 * 0.7)
            self.assertGreater(rect["w"], 0)
            self.assertGreater(rect["h"], 0)
        # 与直接调用定位辅助一致
        image, _ = pdf_watermark.render_pdf_pages(_make_pdf(1), 150)[0]
        self.assertIsNotNone(pdf_watermark.auto_locate(image))

    def test_manual_box_modes(self):
        """手动框：归一化按页缩放；绝对坐标原样应用。"""
        seen: list[dict] = []
        original = api_v2.process_fusion

        async def capture(file, rects, **kw):
            seen.append(json.loads(rects)[0])
            return await original(file=file, rects=rects, **kw)

        pdf = _make_pdf(2)
        with mock.patch.object(api_v2, "process_fusion", side_effect=capture):
            asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(
                pdf, rects=json.dumps([NORMALIZED_RECT]))))
        self.assertEqual(len(seen), 2)
        for rect in seen:
            self.assertAlmostEqual(rect["x"], NORMALIZED_RECT["x"] * 250, delta=1)
            self.assertAlmostEqual(rect["y"], NORMALIZED_RECT["y"] * 167, delta=1)

        seen.clear()
        absolute = {"x": 10, "y": 10, "w": 30, "h": 20}
        with mock.patch.object(api_v2, "process_fusion", side_effect=capture):
            asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(pdf, rects=json.dumps([absolute]))))
        self.assertEqual(seen, [absolute, absolute])

    def test_byte_identical_to_single(self):
        """同页同框同 framework：PDF 批处理的 ZIP 条目与单图 /process 逐字节一致。"""
        pdf = _make_pdf(1)
        image, _ = pdf_watermark.render_pdf_pages(pdf, 150)[0]
        rect = pdf_watermark.scale_rect(NORMALIZED_RECT, image)
        single = asyncio.run(api_v2.process_fusion(**_single_kwargs(image, rect)))
        self.assertEqual(single.status_code, 200, single.body[:200])

        resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(
            pdf, rects=json.dumps([NORMALIZED_RECT]), format="zip")))
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertEqual(zf.read("01.png"), single.body)

    def test_invalid_format_and_dpi(self):
        pdf = _make_pdf(1)
        bad_format = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(pdf, format="json")))
        self.assertEqual(bad_format.status_code, 400)
        bad_dpi = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(pdf, dpi=10)))
        self.assertEqual(bad_dpi.status_code, 400)

    def test_missing_pymupdf_graceful_error(self):
        """PyMuPDF 不可用时返回可操作的 422，而不是 500。"""
        def boom():
            raise RuntimeError("PDF 批量修复需要 PyMuPDF，请先安装：pip install 'pymupdf>=1.24'")

        with mock.patch.object(pdf_watermark, "_load_fitz", side_effect=boom):
            resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(_make_pdf(1))))
        self.assertEqual(resp.status_code, 422)
        self.assertIn("pymupdf", json.loads(resp.body)["error"])


@unittest.skipUnless(HAS_PYMUPDF, SKIP_REASON)
class TestPdfBatchVerify(unittest.TestCase):
    """问题 C：verify=1 时 PDF 逐页质量指标（响应头 + ZIP manifest）。"""

    def test_verify_zip_manifest_and_quality_header(self):
        resp = asyncio.run(api_v2.batch_pdf(
            **_pdf_kwargs(_make_pdf(2), format="zip", verify=True)))
        self.assertIn("X-Pdf-Quality", resp.headers)
        quality = json.loads(resp.headers["X-Pdf-Quality"])
        self.assertEqual(len(quality), 2)
        for q in quality:
            self.assertIn("verdict", q)
            self.assertIn("changed_outside_box", q)
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertIn("manifest.json", zf.namelist())
            mf = json.loads(zf.read("manifest.json"))
            self.assertEqual(mf["pages"], 2)
            self.assertEqual(len(mf["items"]), 2)

    def test_verify_default_off_no_manifest(self):
        resp = asyncio.run(api_v2.batch_pdf(**_pdf_kwargs(_make_pdf(1), format="zip")))
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertNotIn("manifest.json", zf.namelist())
        self.assertNotIn("X-Pdf-Quality", resp.headers)


if __name__ == "__main__":
    unittest.main(verbosity=2)
