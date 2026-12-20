"""批量图片处理 API 测试（unittest，直接 python 运行，不启动 HTTP 服务）。

覆盖：
1. 多图批量成功（JSON 逐图结果 + ZIP 结构 01.png/02.png...）
2. 逐图错误隔离（坏图失败，其他图仍成功）
3. 未授权整批拒绝（422，结构与单图一致）
4. 与单图 /process 的结果一致性（同图同框同 framework，输出逐字节比对）
5. 批量不阻塞事件循环（两个批量请求用线程池并发）
6. rects 三种格式（按文件名 / 按顺序分组 / 单一框组）+ batch/detect

直接调用端点函数并显式传完所有参数，避免拿到 FastAPI 的 Form 哨兵对象。
"""
import asyncio
import base64
import io
import json
import time
import unittest
from unittest import mock

from fastapi import UploadFile
from PIL import Image, ImageDraw

import api_v2
from pipeline.context import ProcessResult


def _upload(image: Image.Image, name: str = "test.png") -> UploadFile:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return UploadFile(filename=name, file=io.BytesIO(buf.getvalue()))


def _upload_bad(name: str = "bad.png") -> UploadFile:
    """非法图片：字节不是任何可识别的图像格式。"""
    return UploadFile(filename=name, file=io.BytesIO(b"not-an-image\x00\x01\x02"))


def _synthetic(color: tuple, with_mark: bool = True) -> Image.Image:
    im = Image.new("RGB", (80, 60), color)
    if with_mark:
        d = ImageDraw.Draw(im)
        d.rectangle([10, 10, 40, 30], fill=(250, 250, 250))
    return im


RECTS = [{"x": 10, "y": 10, "w": 30, "h": 20}]


def _batch_kwargs(files, rects, **overrides) -> dict:
    """显式传完 batch_process 的所有参数。"""
    kw = dict(
        files=files, rects=rects, framework="smart", prompt="", strength=2,
        enhance=False, face=False, authorized=True, prefer_engine="opencv",
        strict_quality=False, strict_box=True, effect="inpaint", polygon="",
        format="json", include_image=False,
    )
    kw.update(overrides)
    return kw


def _single_kwargs(file, rects, **overrides) -> dict:
    """显式传完 process_fusion 的所有参数（与 batch 内部调用保持一致）。"""
    kw = dict(
        file=file, rects=rects, source_url=None, watermark_type="auto",
        template_id=None, strength=2, enhance=False, face=False, authorized=True,
        prefer_engine="opencv", strict_quality=False, framework="smart", prompt="",
        strict_box=True, effect="inpaint", polygon="",
    )
    kw.update(overrides)
    return kw


class TestBatchProcessSuccess(unittest.TestCase):
    def test_multi_image_json_results(self):
        files = [
            _upload(_synthetic((30, 60, 90)), "a.png"),
            _upload(_synthetic((90, 60, 30)), "b.png"),
            _upload(_synthetic((60, 30, 90)), "c.png"),
        ]
        rects = json.dumps({f.filename: RECTS for f in files})
        data = asyncio.run(api_v2.batch_process(
            **_batch_kwargs(files, rects, include_image=True)))

        self.assertTrue(data["ok"])
        self.assertEqual((data["count"], data["succeeded"], data["failed"]), (3, 3, 0))
        self.assertEqual([r["filename"] for r in data["results"]],
                         ["a.png", "b.png", "c.png"])
        for i, item in enumerate(data["results"]):
            self.assertEqual(item["index"], i)
            self.assertEqual(item["status"], "succeeded")
            self.assertEqual(item["engine_used"], "opencv")
            self.assertIsNone(item["error"])
            self.assertEqual(item["meta"]["framework"], "smart")
            self.assertEqual(item["meta"]["effect"], "inpaint")
            self.assertEqual(item["meta"]["strict_box"], "true")
            # base64 图片可解码为合法 PNG
            out = Image.open(io.BytesIO(base64.b64decode(item["image_base64"])))
            self.assertEqual(out.size, (80, 60))

    def test_zip_structure(self):
        files = [
            _upload(_synthetic((30, 60, 90)), "a.png"),
            _upload(_synthetic((90, 60, 30)), "b.png"),
        ]
        resp = asyncio.run(api_v2.batch_process(
            **_batch_kwargs(files, json.dumps(RECTS), format="zip")))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.media_type, "application/zip")
        self.assertEqual(resp.headers["X-Batch-Succeeded"], "2")
        self.assertEqual(resp.headers["X-Batch-Failed"], "0")
        import zipfile
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertEqual(zf.namelist(), ["01.png", "02.png"])
            for name in zf.namelist():
                img = Image.open(io.BytesIO(zf.read(name)))
                self.assertEqual(img.size, (80, 60))

    def test_rects_three_formats(self):
        imgs = [(_synthetic((30, 60, 90)), "a.png"),
                (_synthetic((90, 60, 30)), "b.png")]
        # 1) 按文件名：只给 a.png 框，b.png 用空框
        files = [_upload(im, n) for im, n in imgs]
        r = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            files, json.dumps({"a.png": RECTS}))))
        self.assertEqual((r["succeeded"], r["failed"]), (2, 0))
        # 2) 按顺序分组
        files = [_upload(im, n) for im, n in imgs]
        r = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            files, json.dumps([RECTS, RECTS]))))
        self.assertEqual((r["succeeded"], r["failed"]), (2, 0))
        # 3) 单一框组应用到所有图片
        files = [_upload(im, n) for im, n in imgs]
        r = asyncio.run(api_v2.batch_process(**_batch_kwargs(files, json.dumps(RECTS))))
        self.assertEqual((r["succeeded"], r["failed"]), (2, 0))


class TestBatchIsolation(unittest.TestCase):
    def test_bad_image_does_not_break_batch(self):
        files = [
            _upload(_synthetic((30, 60, 90)), "ok1.png"),
            _upload_bad("bad.png"),
            _upload(_synthetic((90, 60, 30)), "ok2.png"),
        ]
        data = asyncio.run(api_v2.batch_process(
            **_batch_kwargs(files, json.dumps(RECTS), include_image=True)))
        self.assertEqual(data["count"], 3)
        self.assertEqual([r["status"] for r in data["results"]],
                         ["succeeded", "failed", "succeeded"])
        self.assertEqual(data["succeeded"], 2)
        self.assertEqual(data["failed"], 1)
        self.assertIn("图片解析失败", data["results"][1]["error"])
        self.assertIn("image_base64", data["results"][0])
        self.assertIn("image_base64", data["results"][2])

    def test_zip_skips_failed_image(self):
        files = [_upload_bad("bad.png"), _upload(_synthetic((30, 60, 90)), "ok.png")]
        resp = asyncio.run(api_v2.batch_process(
            **_batch_kwargs(files, json.dumps(RECTS), format="zip")))
        import zipfile
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            # 失败图被跳过，成功图从 01 开始编号
            self.assertEqual(zf.namelist(), ["01.png"])
        self.assertEqual(resp.headers["X-Batch-Failed"], "1")


class TestBatchAuthorization(unittest.TestCase):
    def test_unauthorized_rejected(self):
        files = [_upload(_synthetic((30, 60, 90)), "a.png")]
        resp = asyncio.run(api_v2.batch_process(
            **_batch_kwargs(files, json.dumps(RECTS), authorized=False)))
        self.assertEqual(resp.status_code, 422)
        body = json.loads(resp.body)
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "unauthorized")
        self.assertEqual(body["error"]["type"], "UnauthorizedError")
        self.assertIn("未确认授权", body["error"]["message"])


class TestBatchSingleConsistency(unittest.TestCase):
    def test_output_byte_identical_to_single(self):
        """同图同框同 framework：批量输出与单图 /process 逐字节一致。"""
        image = _synthetic((30, 60, 90))
        single = asyncio.run(api_v2.process_fusion(
            **_single_kwargs(_upload(image, "same.png"), json.dumps(RECTS))))
        self.assertEqual(single.status_code, 200, single.body[:200])

        data = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            [_upload(image, "same.png")], json.dumps({"same.png": RECTS}),
            include_image=True)))
        self.assertEqual(data["results"][0]["status"], "succeeded")
        batch_bytes = base64.b64decode(data["results"][0]["image_base64"])
        # 逐字节比对（不是像素近似）
        self.assertEqual(batch_bytes, single.body)

    def test_consistency_via_zip(self):
        image = _synthetic((90, 60, 30))
        single = asyncio.run(api_v2.process_fusion(
            **_single_kwargs(_upload(image, "x.png"), json.dumps(RECTS))))
        import zipfile
        resp = asyncio.run(api_v2.batch_process(
            **_batch_kwargs([_upload(image, "x.png")], json.dumps(RECTS), format="zip")))
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            self.assertEqual(zf.read("01.png"), single.body)


class TestBatchDetect(unittest.TestCase):
    def test_batch_detect_results(self):
        files = [
            _upload(_synthetic((30, 60, 90)), "a.png"),
            _upload_bad("bad.png"),
        ]
        data = asyncio.run(api_v2.batch_detect(files=files, rects=json.dumps(RECTS)))
        self.assertEqual(data["count"], 2)
        self.assertEqual(data["results"][0]["status"], "succeeded")
        for key in ("faint_ratio", "stroke_ratio", "overlap_ratio", "suggest_framework"):
            self.assertIn(key, data["results"][0])
        self.assertEqual(data["results"][1]["status"], "failed")


class TestBatchEventLoopNotBlocked(unittest.TestCase):
    def test_two_batch_requests_run_concurrently(self):
        def slow_pipeline(ctx, strict_quality):
            time.sleep(0.3)
            return ProcessResult(
                task_id=ctx.task_id, status="succeeded", engine_used="fake-slow",
                lossless=False, elapsed_ms=300, trace=[],
                image=Image.new("RGB", ctx.image.size, (10, 20, 30)), meta={},
            )

        kw_a = _batch_kwargs([_upload(_synthetic((30, 60, 90)), "a.png")],
                             json.dumps(RECTS))
        kw_b = _batch_kwargs([_upload(_synthetic((90, 60, 30)), "b.png")],
                             json.dumps(RECTS))

        async def both():
            return await asyncio.gather(
                api_v2.batch_process(**kw_a),
                api_v2.batch_process(**kw_b),
            )

        with mock.patch.object(api_v2, "_run_pipeline", side_effect=slow_pipeline):
            t0 = time.perf_counter()
            results = asyncio.run(both())
            elapsed = time.perf_counter() - t0
        for r in results:
            self.assertEqual(r["succeeded"], 1)
        # 串行至少 0.6s；线程池并发应接近 0.3s。
        self.assertLess(elapsed, 0.55, f"事件循环被阻塞，耗时 {elapsed:.3f}s")


class TestBatchEnginesDoc(unittest.TestCase):
    def test_engines_lists_batch_endpoints(self):
        info = api_v2.get_engines()
        paths = {e["path"] for e in info["batch_endpoints"]}
        self.assertEqual(paths, {"/api/v2/batch/process", "/api/v2/batch/detect"})


class TestBatchVerify(unittest.TestCase):
    """问题 C/D/E：verify=1 时输出质量指标、manifest、可追踪错误。"""

    def test_verify_json_reports_quality(self):
        image = _synthetic((30, 60, 90))
        data = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            [_upload(image, "a.png")], json.dumps(RECTS), verify=True)))
        item = data["results"][0]
        self.assertIn("quality", item)
        q = item["quality"]
        self.assertTrue(q["ok"])
        self.assertTrue(q["size_match"])
        self.assertIn(q["verdict"], ("pass", "no_change"))

    def test_verify_zip_has_manifest(self):
        import zipfile
        files = [_upload(_synthetic((30, 60, 90)), "a.png"),
                 _upload(_synthetic((90, 60, 30)), "b.png")]
        resp = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            files, json.dumps(RECTS), format="zip", verify=True)))
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            names = zf.namelist()
            self.assertIn("manifest.json", names)
            mf = json.loads(zf.read("manifest.json"))
            self.assertEqual(mf["count"], 2)
            self.assertEqual(mf["succeeded"], 2)
            self.assertEqual([i["filename"] for i in mf["items"]], ["a.png", "b.png"])

    def test_verify_manifest_tracks_failed_item(self):
        import zipfile
        files = [_upload_bad("bad.png"), _upload(_synthetic((30, 60, 90)), "ok.png")]
        resp = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            files, json.dumps(RECTS), format="zip", verify=True)))
        with zipfile.ZipFile(io.BytesIO(resp.body)) as zf:
            mf = json.loads(zf.read("manifest.json"))
        failed = [i for i in mf["items"] if i["status"] == "failed"]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0]["filename"], "bad.png")
        self.assertIn("error", failed[0])

    def test_error_has_traceable_stage_and_retryable(self):
        data = asyncio.run(api_v2.batch_process(**_batch_kwargs(
            [_upload_bad("bad.png")], json.dumps(RECTS))))
        item = data["results"][0]
        self.assertEqual(item["status"], "failed")
        self.assertIn("error_stage", item)
        self.assertIn("retryable", item)
        self.assertIsInstance(item["retryable"], bool)


if __name__ == "__main__":
    unittest.main(verbosity=2)
