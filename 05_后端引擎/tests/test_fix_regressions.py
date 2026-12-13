"""本次真 bug 修复的回归测试：
1. B2：effect=contour 未授权必须被拒绝（API 端点级）。
2. B3：YOLO 检出多框时，strict_box 仍只写回用户原始框。
3. B5：framework=texture 多框处理结果与框顺序无关。
"""
import asyncio
import io
import json
import time
import unittest
from unittest import mock

import numpy as np
from fastapi import UploadFile
from PIL import Image, ImageDraw

import api_v2
import server as server_module
from engines.ai_pipeline import AIPipelineEngine, StepResult
from engines.base import EngineResult
from engines.opencv_engine import OpenCVEngine
from pipeline.context import ProcessContext
from pipeline.orchestrator import Orchestrator, OrchestratorConfig
from pipeline.states import EngineKind

USER_BOX = {"x": 10, "y": 10, "w": 30, "h": 20}
EXTRA_BOX = {"x": 50, "y": 10, "w": 20, "h": 20}


def _upload(image: Image.Image) -> UploadFile:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return UploadFile(filename="test.png", file=io.BytesIO(buf.getvalue()))


def _process_kwargs(*, authorized: bool, effect: str = "inpaint",
                    polygon: str = "", rects: str = "") -> dict:
    """显式传完所有 Form 参数，避免直接调用端点时拿到 Form(...) 哨兵对象。"""
    return dict(
        file=None, rects=rects, source_url=None, watermark_type="auto",
        template_id=None, strength=2, enhance=True, face=False,
        authorized=authorized, prefer_engine="auto", strict_quality=False,
        framework="smart", prompt="", strict_box=True, effect=effect,
        polygon=polygon,
    )


class TestUnauthorizedContour(unittest.TestCase):
    def test_contour_rejects_unauthorized(self):
        img = Image.new("RGB", (80, 60), (200, 200, 200))
        kwargs = _process_kwargs(
            authorized=False,
            effect="contour",
            polygon="[[[10,10],[60,10],[60,50],[10,50],[10,10]]]",
        )
        kwargs["file"] = _upload(img)
        resp = asyncio.run(api_v2.process_fusion(**kwargs))
        self.assertEqual(resp.status_code, 422)
        body = json.loads(resp.body)
        self.assertEqual(body["status"], "failed")
        self.assertEqual(body["error"]["code"], "unauthorized")
        self.assertEqual(body["error"]["type"], "UnauthorizedError")
        self.assertIn("未确认授权", body["error"]["message"])


class _MultiBoxDetection:
    name = "fake-multi-box"

    def __init__(self):
        self.ctx = None

    def available(self) -> bool:
        return True

    def run(self, ctx: ProcessContext) -> list[dict]:
        self.ctx = ctx
        return [dict(USER_BOX), dict(EXTRA_BOX)]


class _AllRedInpainting:
    name = "fake-inpaint"

    def available(self) -> bool:
        return True

    def run(self, ctx: ProcessContext, rects: list[dict]) -> StepResult:
        return StepResult(Image.new("RGB", ctx.image.size, (255, 0, 0)),
                          False, {"impl": "fake-all-red"})


class _PassthroughRestoration:
    name = "fake-restore"

    def available(self) -> bool:
        return True

    def run(self, ctx: ProcessContext) -> StepResult:
        return StepResult(ctx.result_image, False, {"impl": "fake-passthrough"})


class TestStrictBoxWithDetectedRects(unittest.TestCase):
    def test_writeback_limited_to_user_rect(self):
        src = Image.new("RGB", (80, 60), (30, 60, 90))
        detect = _MultiBoxDetection()
        engine = AIPipelineEngine(
            detection=detect,
            inpainting=_AllRedInpainting(),
            restoration=_PassthroughRestoration(),
            allow_fallback=False,
        )
        orch = Orchestrator({EngineKind.AI: engine}, OrchestratorConfig())
        kwargs = _process_kwargs(
            authorized=True,
            rects=json.dumps([USER_BOX]),
        )
        kwargs["file"] = _upload(src)
        with mock.patch.object(api_v2, "build_orchestrator", return_value=orch):
            resp = asyncio.run(api_v2.process_fusion(**kwargs))

        self.assertEqual(resp.status_code, 200, resp.body[:200])
        out = np.asarray(Image.open(io.BytesIO(resp.body)).convert("RGB"))
        arr_src = np.asarray(src)
        mask = np.zeros((60, 80), dtype=bool)
        mask[10:30, 10:40] = True

        # 用户框外逐字节不变；检测框（EXTRA_BOX）不能被写回。
        np.testing.assert_array_equal(out[~mask], arr_src[~mask])
        np.testing.assert_array_equal(out[10:30, 50:70], arr_src[10:30, 50:70])
        self.assertTrue(np.all(out[10:30, 10:40] == (255, 0, 0)))

        # AI 步骤只在诊断字段记录检测框，不得改写用户框。
        self.assertEqual(detect.ctx.rects[0], USER_BOX)
        self.assertEqual(detect.ctx.detected_rects, [USER_BOX, EXTRA_BOX])


class TestTextureMultiRectOrder(unittest.TestCase):
    RECT_A = {"x": 10, "y": 10, "w": 40, "h": 40}
    RECT_B = {"x": 90, "y": 10, "w": 40, "h": 40}

    def _image(self) -> Image.Image:
        im = Image.new("RGB", (160, 80), (120, 120, 120))
        d = ImageDraw.Draw(im)
        d.line([(12, 20), (48, 20)], fill=(20, 20, 20), width=3)
        d.line([(92, 20), (128, 20)], fill=(20, 20, 20), width=3)
        return im

    def _run(self, rects: list[dict]) -> np.ndarray:
        result = OpenCVEngine().inpaint(
            self._image(), rects, framework="texture", enhance=False
        )
        return np.asarray(result.image)

    def test_two_rect_order_independent(self):
        ab = self._run([self.RECT_A, self.RECT_B])
        ba = self._run([self.RECT_B, self.RECT_A])
        np.testing.assert_array_equal(ab, ba)

    def test_each_rect_matches_single_rect_result(self):
        single_a = self._run([self.RECT_A])
        single_b = self._run([self.RECT_B])
        both = self._run([self.RECT_A, self.RECT_B])
        for rect, single in ((self.RECT_A, single_a), (self.RECT_B, single_b)):
            x1, y1 = rect["x"], rect["y"]
            sl = (slice(y1, y1 + rect["h"]), slice(x1, x1 + rect["w"]))
            np.testing.assert_array_equal(both[sl], single[sl])


class _SlowInpainting:
    """模拟耗时推理：必须发生在线程池中，两个请求才能重叠。"""

    name = "fake-slow-inpaint"
    SLEEP = 0.3

    def available(self) -> bool:
        return True

    def run(self, ctx: ProcessContext, rects: list[dict]) -> StepResult:
        time.sleep(self.SLEEP)
        return StepResult(Image.new("RGB", ctx.image.size, (255, 0, 0)),
                          False, {"impl": "fake-slow"})


class _SingleBoxDetection:
    name = "fake-single-box"

    def available(self) -> bool:
        return True

    def run(self, ctx: ProcessContext) -> list[dict]:
        return [dict(USER_BOX)]


def _slow_orchestrator() -> Orchestrator:
    engine = AIPipelineEngine(
        detection=_SingleBoxDetection(),
        inpainting=_SlowInpainting(),
        restoration=_PassthroughRestoration(),
        allow_fallback=False,
    )
    return Orchestrator({EngineKind.AI: engine}, OrchestratorConfig())


class TestEventLoopNotBlocked(unittest.TestCase):
    def test_two_slow_requests_run_concurrently(self):
        kwargs_a = _process_kwargs(authorized=True, rects=json.dumps([USER_BOX]))
        kwargs_a["file"] = _upload(Image.new("RGB", (80, 60), (30, 60, 90)))
        kwargs_b = _process_kwargs(authorized=True, rects=json.dumps([USER_BOX]))
        kwargs_b["file"] = _upload(Image.new("RGB", (80, 60), (90, 60, 30)))

        async def both():
            return await asyncio.gather(
                api_v2.process_fusion(**kwargs_a),
                api_v2.process_fusion(**kwargs_b),
            )

        with mock.patch.object(api_v2, "build_orchestrator",
                               side_effect=lambda config: _slow_orchestrator()):
            t0 = time.perf_counter()
            results = asyncio.run(both())
            elapsed = time.perf_counter() - t0

        self.assertEqual([r.status_code for r in results], [200, 200])
        # 串行至少 0.6s；线程池并发应接近单次 0.3s。
        self.assertLess(elapsed, 0.55, f"事件循环被阻塞，耗时 {elapsed:.3f}s")


class _FakeV1Engine:
    name = "fake-v1"
    label = "fake-v1"
    SLEEP = 0.2

    def inpaint(self, image, rects, strength, enhance, face):
        time.sleep(self.SLEEP)
        return EngineResult(
            image=Image.new("RGB", image.size, (10, 20, 30)),
            engine=self.name,
            elapsed_ms=self.SLEEP * 1000,
        )


class TestV1EndpointNotBlocked(unittest.TestCase):
    def test_two_slow_v1_requests_run_concurrently(self):
        fake = _FakeV1Engine()
        kwargs_a = dict(file=_upload(Image.new("RGB", (40, 30), (1, 2, 3))),
                        rects='[{"x":5,"y":5,"w":10,"h":10}]',
                        engine="fake-v1", strength=2, enhance=True, face=False)
        kwargs_b = dict(file=_upload(Image.new("RGB", (40, 30), (3, 2, 1))),
                        rects='[{"x":5,"y":5,"w":10,"h":10}]',
                        engine="fake-v1", strength=2, enhance=True, face=False)

        async def both():
            return await asyncio.gather(
                server_module.inpaint(**kwargs_a),
                server_module.inpaint(**kwargs_b),
            )

        with mock.patch.dict(server_module.ENGINES, {fake.name: fake}, clear=True), \
                mock.patch.object(server_module, "DEFAULT_ENGINE", fake.name):
            t0 = time.perf_counter()
            results = asyncio.run(both())
            elapsed = time.perf_counter() - t0

        self.assertEqual([r.status_code for r in results], [200, 200])
        self.assertLess(elapsed, 0.36, f"v1 事件循环被阻塞，耗时 {elapsed:.3f}s")


if __name__ == "__main__":
    unittest.main(verbosity=2)
