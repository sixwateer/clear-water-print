"""安全加固回归测试（skill 五维度审查发现项的验证）。

覆盖：
1. 模板尺寸上限（防内存 DoS）
2. 源头解析资源 URL 校验（防 SSRF：私网/localhost/非 http(s)）
3. batch/pdf 全部失败时 zip 返回 422（而非空包）
"""
import asyncio
import io
import json
import unittest
from unittest import mock
from unittest.mock import patch

from fastapi import UploadFile
from PIL import Image

import api_v2
from engines import source_engine
from engines.source_engine import SourceEngine
from pipeline.context import ProcessContext
from pipeline.exceptions import ParseFailedError


class TestTemplateSizeLimit(unittest.TestCase):
    def test_oversized_template_rejected(self):
        resp = api_v2.add_template(
            template_id="huge", label="超大", width=20000, height=20000,
            foreground="255,255,255", alpha=1.0, anchor="bottom_right",
            margin_x=10, margin_y=10,
        )
        self.assertEqual(resp.status_code, 400)
        self.assertIn("过大", json.loads(resp.body)["error"])

    def test_normal_template_still_accepted(self):
        resp = api_v2.add_template(
            template_id="normal_test", label="正常", width=100, height=30,
            foreground="255,255,255", alpha=1.0, anchor="bottom_right",
            margin_x=10, margin_y=10,
        )
        self.assertIsInstance(resp, dict)
        self.assertTrue(resp.get("ok"))


class TestTemplateRegistryLimit(unittest.TestCase):
    def test_registry_count_limit(self):
        from engines.reverse_alpha import TemplateRegistry, WatermarkTemplate
        import numpy as np
        reg = TemplateRegistry()
        ok_count = 0
        for i in range(reg.MAX_TEMPLATES + 3):
            t = WatermarkTemplate(id=f"t{i}", label="x", alpha=np.zeros((4, 4), dtype=np.float32),
                                  foreground=(255, 255, 255))
            if reg.register(t):
                ok_count += 1
        self.assertEqual(ok_count, reg.MAX_TEMPLATES)
        self.assertTrue(reg.register(
            WatermarkTemplate(id="t0", label="updated", alpha=np.zeros((4, 4), dtype=np.float32),
                              foreground=(255, 255, 255))),
            "更新已有 id 不受上限限制")


class TestResourceUrlValidation(unittest.TestCase):
    def test_rejects_private_and_local(self):
        for bad in [
            "http://127.0.0.1/x.jpg",
            "http://localhost/x.jpg",
            "http://localhost./x.jpg",        # 尾点 FQDN 绕过
            "http://LOCALHOST./x.jpg",        # 大小写+尾点
            "http://localhost%2e/x.jpg",      # URL 编码点绕过
            "http://2130706433/x.jpg",        # 十进制 IP
            "http://0177.0.0.1/x.jpg",        # 八进制 IP
            "http://0x7f000001/x.jpg",        # 十六进制 IP
            "http://192.168.1.1/x.jpg",
            "http://169.254.169.254/latest/meta-data/",
            "file:///etc/passwd",
            "ftp://cdn.example.com/x.jpg",
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(ParseFailedError) as cm:
                    source_engine.validate_resource_url(bad)
                self.assertEqual(cm.exception.details.get("kind"), "invalid_resource_url")

    def test_allows_public_cdn(self):
        for good in [
            "https://ci.xiaohongshu.com/notes_pre_post/abc.jpg",
            "https://cdn.example.com/a.jpg",
            "http://img.example.cn/pic.png",
        ]:
            with self.subTest(good=good):
                source_engine.validate_resource_url(good)  # 不抛异常即通过

    def test_redirect_to_private_rejected(self):
        """302 跳内网必须在跟随前被拦截（红队实测绕过修复）。"""
        payload = {"code": 200, "data": {"images": [{"url": "https://cdn.example.com/x.jpg"}]}}
        parse_resp = mock.Mock(status_code=200)
        parse_resp.json.return_value = payload
        redirect_resp = mock.Mock(status_code=302, headers={"Location": "http://127.0.0.1/secret"})
        with patch("engines.source_engine.requests.get",
                   side_effect=[parse_resp, redirect_resp]) as fake:
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine("http://parse.test").execute(
                    ProcessContext(source_url="https://www.xiaohongshu.com/explore/abc",
                                   authorized=True))
            self.assertEqual(cm.exception.details.get("kind"), "invalid_resource_url")
            self.assertEqual(fake.call_count, 2, "解析服务1次+图片下载1次；跳转内网不应再发第3次")

    def test_execute_rejects_ssrf_payload_before_download(self):
        payload = {"code": 200, "data": {"images": [{"url": "http://169.254.169.254/x"}]}}
        with patch("engines.source_engine.requests.get") as fake:
            fake.return_value = mock.Mock(status_code=200, json=lambda: payload)
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine("http://parse.test").execute(
                    ProcessContext(source_url="https://www.xiaohongshu.com/explore/abc",
                                   authorized=True))
            self.assertEqual(cm.exception.details.get("kind"), "invalid_resource_url")
            # 只调用了解析服务一次，没有对内网地址发起图片下载
            self.assertEqual(fake.call_count, 1)


class TestPdfBatchAllFailed(unittest.TestCase):
    def test_zip_all_failed_returns_422(self):
        # 每页都定位失败 → 无成功页 → zip 应 422
        with mock.patch.object(api_v2.pdf_watermark, "auto_locate", return_value=None):
            pdf = _make_tiny_pdf()
            resp = asyncio.run(api_v2.batch_pdf(
                file=UploadFile(filename="x.pdf", file=io.BytesIO(pdf)),
                rects="", framework="faint", prompt="", strength=2,
                enhance=False, face=False, authorized=True, prefer_engine="auto",
                strict_quality=False, strict_box=True, dpi=150, format="zip", verify=False,
            ))
        self.assertEqual(resp.status_code, 422)


def _make_tiny_pdf() -> bytes:
    import pymupdf
    doc = pymupdf.open()
    try:
        p = doc.new_page(width=100, height=80)
        buf = io.BytesIO()
        Image.new("RGB", (200, 160), (255, 255, 255)).save(buf, format="PNG")
        p.insert_image(p.rect, stream=buf.getvalue())
        return doc.tobytes(garbage=4, deflate=True)
    finally:
        doc.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
