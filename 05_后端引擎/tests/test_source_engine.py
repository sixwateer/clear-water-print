"""引擎A 源头解析（parse-video-py 契约对齐）单元测试。

全部用 unittest.mock 模拟 requests，不联网、不依赖真实解析服务。
覆盖：真实格式成功 / code!=200 失败 / 图集选第 N 张 / 旧格式兼容 / Basic Auth /
视频后备 / requests 缺失降级 / 错误分类 / 惰性 available / 小红书高清地址标准化。

运行：``py -3 -m unittest tests.test_source_engine``（仓库根目录为 05_后端引擎）。
"""

import base64
import os
import unittest
from io import BytesIO
from unittest.mock import Mock, patch

from PIL import Image

from engines import source_engine
from engines.source_engine import SourceEngine, _upgrade_xhs_hd_url
from pipeline.context import ProcessContext
from pipeline.exceptions import ParseFailedError

SERVICE = "http://parse.test"


def _png_bytes(color=(120, 180, 220), size=(12, 8)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def _json_resp(payload: dict, status: int = 200) -> Mock:
    r = Mock()
    r.status_code = status
    r.json.return_value = payload
    return r


def _img_resp(color=(10, 20, 30), status: int = 200) -> Mock:
    r = Mock()
    r.status_code = status
    r.content = _png_bytes(color)
    return r


def _payload(images=None, *, video_url=None, cover_url=None, title="我的笔记",
             author=None, code=200, msg="解析成功", **extra) -> dict:
    data = {"title": title, "author": author if author is not None else {"name": "作者"}}
    if images is not None:
        data["images"] = images
    if video_url:
        data["video_url"] = video_url
    if cover_url:
        data["cover_url"] = cover_url
    data.update(extra)
    return {"code": code, "msg": msg, "data": data}


class TestSourceEngineContract(unittest.TestCase):
    """真实 parse-video-py 契约与宽松兼容。"""

    def test_real_format_success(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(images=[{"url": "https://cdn/0.jpg"}, {"url": "https://cdn/1.jpg"}])),
            _img_resp(),
        ]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(
                source_url="https://www.xiaohongshu.com/explore/abc", authorized=True,
            ))
        self.assertTrue(out.lossless)
        self.assertEqual(out.image.size, (12, 8))
        # 真实端点：GET /video/share/url/parse?url=...
        call = fake.get.call_args_list[0]
        self.assertEqual(call.args[0], f"{SERVICE}/video/share/url/parse")
        self.assertEqual(call.kwargs["params"], {"url": "https://www.xiaohongshu.com/explore/abc"})
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/0.jpg")
        for key in ("title", "author", "selected_index", "total_images", "source_platform"):
            self.assertIn(key, out.meta)
        self.assertEqual(out.meta["selected_index"], 0)
        self.assertEqual(out.meta["total_images"], 2)
        self.assertEqual(out.meta["source_platform"], "xiaohongshu")
        self.assertIn("自有", out.meta["note"])

    def test_code_500_failure_even_with_http_200(self):
        fake = Mock()
        fake.get.return_value = _json_resp(_payload(code=500, msg="解析失败"))
        with patch.object(source_engine, "requests", fake):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(cm.exception.details["kind"], "parse_failed")
        self.assertIn("code=500", str(cm.exception))
        self.assertEqual(fake.get.call_count, 1)  # 没有去下载图片

    def test_http_status_not_200_is_service_error(self):
        fake = Mock()
        fake.get.return_value = _json_resp({}, status=503)
        with patch.object(source_engine, "requests", fake):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(cm.exception.details["kind"], "service_unreachable")

    def test_gallery_select_second_image(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(images=[{"url": "https://cdn/0.jpg"}, {"url": "https://cdn/1.jpg"}])),
            _img_resp(color=(200, 10, 10)),
        ]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(
                source_url="https://x/p", image_index=1, authorized=True,
            ))
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/1.jpg")
        self.assertEqual(out.meta["selected_index"], 1)
        self.assertEqual(out.image.getpixel((0, 0)), (200, 10, 10))

    def test_gallery_index_out_of_range_clamped(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(images=[{"url": "https://cdn/0.jpg"}])),
            _img_resp(),
        ]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(
                source_url="https://x/p", image_index=99, authorized=True,
            ))
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/0.jpg")
        self.assertTrue(out.meta.get("index_clamped"))

    def test_legacy_direct_image_url(self):
        fake = Mock()
        fake.get.side_effect = [_json_resp({"image_url": "https://cdn/legacy.jpg"}), _img_resp()]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/legacy.jpg")

    def test_legacy_no_watermark_url_in_naked_data(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp({"data": {"no_watermark_url": "https://cdn/old.jpg", "title": "旧格式"}}),
            _img_resp(),
        ]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/old.jpg")
        self.assertEqual(out.meta["title"], "旧格式")


class TestSourceEngineAuthAndFallback(unittest.TestCase):
    """Basic Auth 与视频后备。"""

    def test_basic_auth_header_only_on_parse_call(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(images=[{"url": "https://cdn/0.jpg"}])),
            _img_resp(),
        ]
        env = {"PARSE_VIDEO_USERNAME": "u", "PARSE_VIDEO_PASSWORD": "p"}
        with patch.dict(os.environ, env), patch.object(source_engine, "requests", fake):
            SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        expected = "Basic " + base64.b64encode(b"u:p").decode("ascii")
        self.assertEqual(fake.get.call_args_list[0].kwargs["headers"]["Authorization"], expected)
        self.assertNotIn("headers", fake.get.call_args_list[1].kwargs)  # CDN 请求不带凭据

    def test_video_url_fallback_uses_cover(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(video_url="https://cdn/v.mp4", cover_url="https://cdn/cover.jpg")),
            _img_resp(),
        ]
        with patch.object(source_engine, "requests", fake):
            out = SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/v", authorized=True))
        self.assertEqual(fake.get.call_args_list[1].args[0], "https://cdn/cover.jpg")
        self.assertEqual(out.meta["resource_kind"], "video")
        self.assertEqual(out.meta["total_images"], 0)

    def test_video_selected_when_no_cover(self):
        """无图集时 _select_resource 选 video_url 作为后备。"""
        r = SourceEngine._select_resource([], "https://cdn/v.mp4", None, 0)
        self.assertEqual((r.url, r.kind), ("https://cdn/v.mp4", "video"))


class TestSourceEngineErrorsAndDegrade(unittest.TestCase):
    """错误分类与优雅降级。"""

    def test_service_unreachable(self):
        fake = Mock()
        fake.get.side_effect = ConnectionError("refused")
        with patch.object(source_engine, "requests", fake):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(cm.exception.details["kind"], "service_unreachable")
        self.assertIn("uvicorn", cm.exception.details["hint"])

    def test_no_image_url(self):
        fake = Mock()
        fake.get.return_value = _json_resp(_payload())
        with patch.object(source_engine, "requests", fake):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(cm.exception.details["kind"], "no_image_url")
        self.assertIn("自有", cm.exception.details["hint"])

    def test_image_download_failed(self):
        fake = Mock()
        fake.get.side_effect = [
            _json_resp(_payload(images=[{"url": "https://cdn/gone.jpg"}])),
            _img_resp(status=404),
        ]
        with patch.object(source_engine, "requests", fake):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertEqual(cm.exception.details["kind"], "image_download_failed")

    def test_requests_missing_degrades(self):
        with patch.object(source_engine, "requests", None):
            eng = SourceEngine(SERVICE)
            self.assertFalse(eng.available)
            with self.assertRaises(ParseFailedError) as cm:
                eng.execute(ProcessContext(source_url="https://x/p", authorized=True))
        self.assertIn("pip install requests", cm.exception.details["hint"])

    def test_available_is_lazy_without_network(self):
        fake = Mock()
        fake.get.side_effect = AssertionError("available 不应触发网络请求")
        with patch.object(source_engine, "requests", fake):
            self.assertTrue(SourceEngine(SERVICE).available)
        fake.get.assert_not_called()

    def test_context_image_index_backward_compatible(self):
        self.assertEqual(ProcessContext().image_index, 0)
        self.assertEqual(ProcessContext(image_index=3).image_index, 3)


class TestXhsHdUrl(unittest.TestCase):
    """小红书图集高清地址标准化（参考 parser/redbook.py）。"""

    def test_upgrade_raw_url(self):
        raw = "https://sns-webpic-qc.xhscdn.com/202501/abc/1234567890abcdef12345678!nd_dft_wgth_1080"
        out = _upgrade_xhs_hd_url(raw)
        self.assertTrue(out.startswith("https://ci.xiaohongshu.com/notes_pre_post/"))
        self.assertIn("1234567890abcdef12345678", out)
        self.assertTrue(out.endswith("?imageView2/format/jpg"))

    def test_spectrum_keyword_kept(self):
        raw = "https://sns-webpic-qc.xhscdn.com/spectrum/abcdef1234567890abcdef12"
        self.assertIn("/notes_pre_post/spectrum/", _upgrade_xhs_hd_url(raw))

    def test_already_hd_or_non_xhs_unchanged(self):
        hd = "https://ci.xiaohongshu.com/notes_pre_post/abcdef1234567890?imageView2/format/jpg"
        self.assertEqual(_upgrade_xhs_hd_url(hd), hd)
        self.assertEqual(_upgrade_xhs_hd_url("https://cdn.example/a.jpg"), "https://cdn.example/a.jpg")


class TestSourceUrlValidation(unittest.TestCase):
    """问题 A/B 修复：请求前链接校验 + 平台识别 + 可追踪错误。"""

    def test_validate_accepts_https_and_detects_platform(self):
        ref = source_engine.validate_source_url("https://www.xiaohongshu.com/explore/abc?x=1")
        self.assertEqual(ref.platform, "xiaohongshu")
        self.assertEqual(ref.host, "www.xiaohongshu.com")
        self.assertIn("xiaohongshu", ref.url)

    def test_validate_short_link_platform(self):
        self.assertEqual(source_engine.validate_source_url("https://xhslink.com/a/xyz").platform,
                         "xiaohongshu")
        self.assertEqual(source_engine.validate_source_url("https://v.douyin.com/abc").platform,
                         "douyin")
        self.assertEqual(source_engine.validate_source_url("https://b23.tv/abc").platform,
                         "bilibili")

    def test_validate_allows_minimal_https(self):
        # 测试与自建服务常用极简 host，仍属合法 http(s)，不得拦截
        ref = source_engine.validate_source_url("https://x/p")
        self.assertEqual(ref.platform, "unknown")
        self.assertEqual(ref.host, "x")

    def test_invalid_inputs_rejected_with_traceable_error(self):
        bad_cases = [
            "   ", "not-a-url", "javascript:alert(1)",
            "file:///etc/passwd", "data:text/html,x", "x" * 3000,
        ]
        for bad in bad_cases:
            with self.subTest(bad=bad[:20]):
                with self.assertRaises(ParseFailedError) as cm:
                    source_engine.validate_source_url(bad)
                err = cm.exception
                self.assertEqual(err.details.get("kind"), "invalid_input")
                self.assertEqual(err.details.get("stage"), "validate")
                self.assertIs(err.details.get("retryable"), False)
                self.assertIn("hint", err.details)

    def test_execute_does_not_call_service_on_invalid_input(self):
        with patch("engines.source_engine.requests.get") as fake:
            with self.assertRaises(ParseFailedError):
                SourceEngine(SERVICE).execute(
                    ProcessContext(source_url="javascript:alert(1)", authorized=True))
            fake.assert_not_called(), "非法输入不应打到解析服务"

    def test_execute_error_details_include_platform_and_stage(self):
        with patch("engines.source_engine.requests.get",
                   side_effect=RuntimeError("connection refused")):
            with self.assertRaises(ParseFailedError) as cm:
                SourceEngine(SERVICE).execute(
                    ProcessContext(source_url="https://www.xiaohongshu.com/explore/abc",
                                   authorized=True))
        err = cm.exception
        self.assertEqual(err.details.get("stage"), "request")
        self.assertEqual(err.details.get("platform"), "xiaohongshu")
        self.assertIs(err.details.get("retryable"), True)

    def test_success_meta_has_source_host(self):
        with patch("engines.source_engine.requests.get",
                   side_effect=[_json_resp(_payload(images=[{"url": "https://cdn/0.jpg"}])),
                                _img_resp()]):
            out = SourceEngine(SERVICE).execute(
                ProcessContext(source_url="https://www.xiaohongshu.com/explore/abc",
                               authorized=True))
        self.assertEqual(out.meta["source_platform"], "xiaohongshu")
        self.assertEqual(out.meta["source_host"], "www.xiaohongshu.com")


def _run():
    print("=" * 56)
    print("引擎A 源头解析契约回归测试（mock，不联网）")
    print("=" * 56)
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for cls in (TestSourceEngineContract, TestSourceEngineAuthAndFallback,
                TestSourceEngineErrorsAndDegrade, TestXhsHdUrl, TestSourceUrlValidation):
        suite.addTests(loader.loadTestsFromTestCase(cls))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    total = result.testsRun
    ok = total - len(result.failures) - len(result.errors)
    print(f"结果: {ok}/{total} 通过")
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    _run()
