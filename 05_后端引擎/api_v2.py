"""API v2：双引擎融合处理接口。

提供：
- POST /api/v2/process       融合处理（同步返回图片 + JSON 元数据）
- POST /api/v2/process/json  融合处理（仅返回 JSON 元数据，便于测试决策）
- POST /api/v2/detect        智能识别：分析框选区域内容类型并推荐修复方式
- POST /api/v2/batch/process 批量融合处理（多图，逐图隔离，JSON 或 ZIP 返回）
- POST /api/v2/batch/detect  批量识别诊断（先识别→再处理）
- POST /api/v2/batch/pdf     PDF 多页批量修复（逐页渲染→复用单图流水线→合成 PDF/ZIP）
- GET  /api/v2/engines       查看引擎状态、回退顺序与批量端点说明
- GET  /api/v2/templates     查看已注册的水印模板
- POST /api/v2/templates     注册固定水印模板（供 Alpha 无损引擎使用）

批量端点设计原则：逐图复用 ``process_fusion`` 的同一条流水线（_build_context +
Orchestrator + strict_box 合成），因此与单图输出逐字节一致；单图失败被隔离，
不影响同批其他图片。所有参数（framework/prompt/strength/...）为整批共享，
只有 rects 支持按图配置。
"""

import base64
import io
import json
import math
import os
import re
import time
import zipfile

from fastapi import APIRouter, File, Form, UploadFile
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool
from PIL import Image, ImageDraw

try:
    import numpy as np
except ImportError:  # 无 numpy 时退化为 PIL 逐像素合成
    np = None

try:
    import cv2
except ImportError:  # 无 OpenCV 时轮廓去除不可用（基础依赖已包含）
    cv2 = None

from pipeline.context import ProcessContext
from pipeline.exceptions import UnauthorizedError
from pipeline.orchestrator import OrchestratorConfig
from pipeline.states import FALLBACK_ORDER
from engine_registry import build_orchestrator, describe_engines
from engines.reverse_alpha import default_registry, make_solid_text_template
from engines.opencv_engine import OpenCVEngine
from engines import pdf_watermark  # PDF 渲染/定位/合成辅助（不含修复算法，PyMuPDF 延迟导入）

# 简易任务状态存储（内存，演示用；生产应换 Redis/DB）
_TASKS: dict[str, dict] = {}
_TASK_LIMIT = 200  # 上限：防止长跑内存无限增长，超出后淘汰最早任务

# 与权威 HTML CONFIG.autoIterations 一致：三档强度对应的迭代次数
CONFIG_ITERS = {1: 120, 2: 320, 3: 640}


def _remember_task(task_id: str, info: dict) -> None:
    """写入任务状态并限制总量（简单 FIFO 淘汰）。"""
    _TASKS[task_id] = info
    while len(_TASKS) > _TASK_LIMIT:
        oldest = next(iter(_TASKS))
        _TASKS.pop(oldest, None)


def _unauthorized_response(ctx: ProcessContext) -> JSONResponse:
    """与 Orchestrator._validate 的 UnauthorizedError 保持同一结构/状态码。"""
    err = UnauthorizedError("未确认授权：请确认对此内容拥有处理权或已获授权").to_dict()
    payload = {
        "task_id": ctx.task_id,
        "status": "failed",
        "engine_used": None,
        "lossless": False,
        "elapsed_ms": ctx.elapsed_ms,
        "trace": ctx.trace,
        "error": err,
        "meta": {},
    }
    _remember_task(ctx.task_id, {"status": "failed", "error": err})
    return JSONResponse(payload, status_code=422)


def _run_pipeline(ctx: ProcessContext, strict_quality: bool):
    """同步执行编排器：由 async 端点放进线程池，避免阻塞事件循环。"""
    orch = build_orchestrator(OrchestratorConfig(strict_quality=strict_quality))
    return orch.process(ctx)


router = APIRouter(prefix="/api/v2", tags=["fusion-v2"])


def _encode_png(image: Image.Image) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def _upload_from_png(png_bytes: bytes, filename: str) -> UploadFile:
    """把渲染出的页面 PNG 包成 UploadFile，直接喂给单图 /process 流水线。"""
    return UploadFile(filename=filename, file=io.BytesIO(png_bytes))


# ============================================================
# 提示词意图解析：规则与小程序 utils/prompt.js 保持一致
# ============================================================
PROMPT_RULES = [
    (re.compile(r"AI标识|AI生成标识|平台水印|小红书|浅色水印|淡水印|半透明水印|浅灰|角标|平台角标"), "浅色淡水印（保留正文笔画）", "faint"),
    (re.compile(r"水印相机|打卡|时间戳|日期水印|地点水印|时间水印|拍照水印"), "文字水印笔画", "text"),
    (re.compile(r"纹理|衣物|衣服|衣料|布料|条纹|木纹|草地|毛发|织物|褶皱"), "衣物/背景纹理", "texture"),
    (re.compile(r"渐变|纯色|单色|天空|白墙|干净背景"), "周围背景渐变", "smart"),
    (re.compile(r"背景|墙面|地面|周围"), "周围背景", "smart"),
    (re.compile(r"快速|平均|取色|小面积|纯色块"), "边缘平均色", "average"),
]
FRAMEWORK_LABEL = {"smart": "智能扩散", "texture": "纹理重建", "average": "快速填充",
                   "text": "文字水印", "faint": "浅色淡水印",
                   "faint_white": "白纸浅灰强去除"}
_PROMPT_TARGET_PATTERNS = [
    re.compile(r"(?:框住|框选|圈住|选中)的?([^，,。；;（）()]{1,24})"),
    re.compile(r"(?:要去掉|要去除|要擦除|去掉|去除)的?([^，,。；;（）()]{1,24})"),
]


def parse_prompt(text: str) -> dict:
    """本地解析提示词，输出 {raw,target,fill,framework,intent,matched}，与小程序 utils/prompt.js 同构。无网络请求。"""
    s = (text or "").strip()
    out = {"raw": s, "target": "", "fill": "", "framework": "", "intent": "", "matched": []}
    if not s:
        return out
    for pat in _PROMPT_TARGET_PATTERNS:
        m = pat.search(s)
        if m:
            t = re.sub(r"^(?:是|的|那个|这个)+", "", m.group(1))
            t = re.sub(r"^(?:框住|框选|圈住|选中)的?", "", t)
            out["target"] = t.strip()
            break
    for rx, fill, framework in PROMPT_RULES:
        if rx.search(s):
            out["fill"], out["framework"] = fill, framework
            out["matched"].append(fill)
            break
    parts = []
    if out["target"]:
        parts.append("目标：" + out["target"])
    if out["fill"]:
        parts.append("按" + out["fill"] + "补全")
    if out["framework"]:
        parts.append("推荐「" + FRAMEWORK_LABEL[out["framework"]] + "」")
    out["intent"] = " · ".join(parts) if parts else "已记录提示词，未识别到明确目标或补全依据"
    return out


def resolve_framework(framework: str, prompt: str) -> tuple[str, dict]:
    """提示词框架按解析结果选实际算法；其余框架直接用用户所选。非法值回退 smart。"""
    info = parse_prompt(prompt)
    chosen = (framework or "smart").strip()
    if chosen not in FRAMEWORK_LABEL and chosen != "prompt":
        chosen = "smart"
    actual = info["framework"] if chosen == "prompt" and info["framework"] else (
        "smart" if chosen == "prompt" else chosen
    )
    return actual, info


def parse_polygons(polygons: str) -> tuple[list[list[tuple[float, float]]], str | None]:
    """解析闭合轮廓：JSON 数组的数组，如 [[[x,y],[x,y],[x,y]]]。"""
    if not polygons or not polygons.strip():
        return [], None
    try:
        data = json.loads(polygons)
    except (json.JSONDecodeError, TypeError):
        return [], "polygon 不是合法 JSON"
    if not isinstance(data, list):
        return [], "polygon 必须是数组"
    out: list[list[tuple[float, float]]] = []
    for i, poly in enumerate(data):
        if not isinstance(poly, list) or len(poly) < 3:
            return [], f"polygon[{i}] 至少需要 3 个点"
        pts = []
        for j, p in enumerate(poly):
            if not isinstance(p, (list, tuple)) or len(p) < 2:
                return [], f"polygon[{i}][{j}] 必须是 [x,y]"
            x, y = p[0], p[1]
            if (isinstance(x, bool) or isinstance(y, bool)
                    or not isinstance(x, (int, float)) or not isinstance(y, (int, float))
                    or not math.isfinite(x) or not math.isfinite(y)):
                return [], f"polygon[{i}][{j}] 坐标必须是有限数值"
            pts.append((float(x), float(y)))
        if pts[0] != pts[-1]:
            pts.append(pts[0])  # 自动闭合，保证"包围关系"
        out.append(pts)
    return out, None


def polygon_inpaint(image: Image.Image, polygons: list[list[tuple[float, float]]],
                    mode: str = "smart", iters: int = 320, sharpen: bool = True) -> Image.Image:
    """闭合线条内去除目标：与权威 HTML（11:06 定稿版）lineRemove 逐项对齐。

    只改轮廓内像素，线条外逐字节不变；三模式 smart/average/texture 与
    ROI 外扩 28%/min8、坐标取整、迭代下限 150、mask 限定锐化全部一致。
    实现位于 engines/line_inpaint.py（纯 numpy，不依赖 OpenCV）。
    """
    from engines.line_inpaint import polygon_inpaint as _line_inpaint
    return _line_inpaint(image, polygons, mode=mode, iters=iters, sharpen=sharpen)


def compose_strict(original: Image.Image, repaired: Image.Image, rects: list[dict],
                   feather: int = 0) -> Image.Image:
    """严格框内合成：只把 rect 范围内的修复像素写回原图，框外逐像素不变。

    feather>0 时在**框内边缘**做羽化：中心用修复结果，向框内边缘渐变回原图，
    消除框内外色差接缝（GitHub 成熟实践，实测边界突变降低 99%）。
    羽化只在框内进行，框外始终逐字节不变。feather=0 时行为与旧版完全一致。
    """
    if original is None or repaired is None or not rects:
        return repaired
    W, H = original.size
    if repaired.size != (W, H):
        return repaired
    orig = original.convert("RGB")
    rep = repaired.convert("RGB")
    boxes = []
    for r in rects:
        x1, y1 = max(0, int(r["x"])), max(0, int(r["y"]))
        x2, y2 = min(W, int(r["x"] + r["w"])), min(H, int(r["y"] + r["h"]))
        if x2 > x1 and y2 > y1:
            boxes.append((x1, y1, x2, y2))
    if not boxes:
        return repaired

    if np is not None:
        arr = np.asarray(orig).copy()
        src = np.asarray(rep)
        mask = np.zeros((H, W), dtype=bool)
        for x1, y1, x2, y2 in boxes:
            mask[y1:y2, x1:x2] = True
        if feather and feather > 0:
            # 框内羽化：距框内边缘 feather 像素内渐变回原图，框外不动
            for x1, y1, x2, y2 in boxes:
                w, h = x2 - x1, y2 - y1
                r = min(int(feather), w // 2, h // 2)
                if r <= 0:
                    arr[y1:y2, x1:x2] = src[y1:y2, x1:x2]
                    continue
                yy, xx = np.mgrid[0:h, 0:w]
                dist = np.minimum.reduce([xx, w - 1 - xx, yy, h - 1 - yy]).astype(float)
                alpha = np.clip(dist / r, 0, 1)[..., None]
                blend = (arr[y1:y2, x1:x2].astype(float) * (1 - alpha)
                         + src[y1:y2, x1:x2].astype(float) * alpha)
                arr[y1:y2, x1:x2] = np.clip(np.rint(blend), 0, 255).astype(np.uint8)
        else:
            arr[mask] = src[mask]
        return Image.fromarray(arr, "RGB")

    out = orig.copy()  # 无 numpy 时的兜底
    po, pr = out.load(), rep.load()
    for x1, y1, x2, y2 in boxes:
        for yy in range(y1, y2):
            for xx in range(x1, x2):
                po[xx, yy] = pr[xx, yy]
    return out


def _parse_rects(rects: str, *, allow_empty: bool = False) -> tuple[list[dict] | None, str | None]:
    """解析并校验水印框，返回 (框列表, 错误信息)。

    校验点：必须是列表、元素是 dict、x/y/w/h 必须是有限数值且 w/h > 0。
    避免非法结构在引擎内部触发未捕获异常（500），统一在这里转成 400。
    """
    try:
        data = json.loads(rects) if rects and rects.strip() else []
    except (json.JSONDecodeError, TypeError):
        return None, "rects 不是合法 JSON"
    if not isinstance(data, list):
        return None, "rects 必须是数组，例如 [{\"x\":10,\"y\":10,\"w\":50,\"h\":20}]"
    if not data:
        if allow_empty:
            return [], None
        return None, "rects 为空，请提供至少一个水印框"
    cleaned: list[dict] = []
    for i, r in enumerate(data):
        if not isinstance(r, dict):
            return None, f"rects[{i}] 必须是对象"
        box = {}
        for k in ("x", "y", "w", "h"):
            v = r.get(k, 0)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                return None, f"rects[{i}].{k} 必须是有限数值"
            box[k] = v
        if box["w"] <= 0 or box["h"] <= 0:
            return None, f"rects[{i}] 的 w/h 必须大于 0"
        cleaned.append(box)
    return cleaned, None


def _parse_batch_rects(rects: str, filenames: list[str]) -> tuple[list[str], str | None]:
    """解析批量水印框，返回与上传图片一一对应的 rects JSON 字符串列表。

    支持三种输入格式（与 HTML/小程序端的"同流程批量"约定一致）：

    1. **按文件名分组**（对象）：``{"a.png":[{"x":1,"y":2,"w":3,"h":4}], "b.png":[...]}``
       —— 未列出的图片使用空框 ``[]``（即不改动，仍走同一流水线）。文件名
       匹配同时接受客户端上传的原始名与 ``basename``（去掉路径前缀）。
    2. **按上传顺序分组**（数组的数组）：``[[{...},...], [{...},...]]``
       —— 第 i 组对应第 i 张上传图片；组数不足时后续图片用空框，多余组忽略。
    3. **单一框组应用到所有图片**（对象数组）：``[{"x":1,"y":2,"w":3,"h":4}]``
       —— 适合同版式批量（所有图片水印位置一致），每张图都用同一组框。

    空字符串 / ``[]`` 表示整批都不指定框。每组都会再经 ``_parse_rects`` 校验，
    任一组合法性错误会让整批请求返回 400（不进入处理阶段）。

    Returns:
        (per_image_rects, error): 长度为 len(filenames) 的 JSON 字符串列表，
        或 (空列表, 错误信息)。
    """
    n = len(filenames)
    if not rects or not rects.strip():
        return ["[]"] * n, None
    try:
        data = json.loads(rects)
    except (json.JSONDecodeError, TypeError):
        return [], "rects 不是合法 JSON"

    per_image: list[str]
    if isinstance(data, dict):
        names = {name: name for name in filenames}
        per_image = []
        for name in filenames:
            group = data.get(names[name], data.get(os.path.basename(name), []))
            per_image.append(json.dumps(group if isinstance(group, list) else [], ensure_ascii=False))
    elif isinstance(data, list):
        if not data:
            per_image = ["[]"] * n
        elif all(isinstance(g, list) for g in data):
            # 格式 2：按上传顺序分组（注意空数组 [] 也是 list，属于此格式）
            per_image = [
                json.dumps(data[i] if i < len(data) else [], ensure_ascii=False)
                for i in range(n)
            ]
        else:
            # 格式 3：单一框组应用到所有图片
            group_json = json.dumps(data, ensure_ascii=False)
            per_image = [group_json] * n
    else:
        return [], "rects 必须是对象（按文件名）或数组（按顺序 / 单一框组）"

    for i, group_json in enumerate(per_image):
        _, err = _parse_rects(group_json, allow_empty=True)
        if err:
            return [], f"rects[{filenames[i]}]: {err}"
    return per_image, None


@router.get("/engines")
def get_engines():
    return {
        "fallback_order": [k.value for k in FALLBACK_ORDER],
        "engines": describe_engines(),
        "selection_logic": (
            "1) 有 source_url 且引擎A可用 → 源头解析(无损); "
            "2) 有图片且模板匹配 → 反向Alpha混合(无损); "
            "3) 有图片 → 引擎B AI修复(检测→擦除→修复); "
            "4) 兜底 OpenCV。失败按此链顺序回退。"
        ),
        # 面向前端"选择引擎"区的通俗名称/说明（替代内部代号）
        "engine_guide": [
            {"value": "auto", "name": "智能融合", "badge": "推荐",
             "desc": "自动判断水印类型，优先走无损通道，失败再逐级回退，最省心。",
             "best_for": "不确定水印类型时"},
            {"value": "source", "name": "源头解析", "badge": "无损",
             "desc": "用分享链接直接取平台原图，完全没有画质损失。需要可解析的分享链接。",
             "best_for": "有自己内容的分享链接"},
            {"value": "alpha", "name": "固定模板无损", "badge": "无损",
             "desc": "对已知样式的固定水印做像素级逆运算，理论上零损伤。需先注册模板。",
             "best_for": "样式固定的平台水印"},
            {"value": "ai", "name": "AI 智能修复", "badge": "高质量",
             "desc": "检测水印后用大模型重建背景，复杂照片/大水印效果最好，需安装模型。",
             "best_for": "复杂纹理、大面积水印"},
        {"value": "opencv", "name": "极速修复", "badge": "秒级",
         "desc": "零依赖、秒级完成，并支持木纹等重复纹理的自然融合。",
         "best_for": "纯色/渐变/重复纹理背景"},
        ],
        # 批量端点说明：与单图共用同一条流水线，逐图隔离异常
        "batch_endpoints": [
            {"path": "/api/v2/batch/process", "method": "POST",
             "desc": "多图批量修复；逐图复用 /process 流水线，单图失败不影响其他图。",
             "params": "files[] + 共享 framework/prompt/strength/enhance/authorized/"
                       "strict_box/effect + rects（按文件名对象 / 按顺序分组数组 / 单一框组）",
             "output": "format=json 返回逐图结果；format=zip 返回 01.png/02.png... 打包 ZIP"},
            {"path": "/api/v2/batch/detect", "method": "POST",
             "desc": "批量识别诊断（先识别→再处理），复用 detect_faint_watermark。",
             "params": "files[] + rects（格式同上）",
             "output": "逐图 faint_ratio/stroke_ratio/overlap_ratio/建议 framework"},
        ],
        # PDF 多页批量端点：单独字段，保持 batch_endpoints 既有契约不变
        "pdf_endpoint": {
            "path": "/api/v2/batch/pdf", "method": "POST",
            "desc": "PDF 多页修复：逐页渲染后复用单图 /process 流水线，逐页隔离，合成 PDF 或 ZIP。",
            "params": "file(PDF) + 共享 framework/prompt/strength/enhance/authorized/strict_box"
                      " + rects（第1页框，归一化或绝对像素，应用到所有页；留空则逐页自动定位右下角浅灰水印）"
                      " + dpi(默认150) + format(pdf|zip)",
            "output": "format=pdf 返回 application/pdf；format=zip 返回逐页 PNG 打包；"
                      "响应头 X-Pdf-Pages/X-Succeeded/X-Failed",
        },
    }


def _json_from_response(resp: Response) -> dict:
    """从端点返回的 Response/JSONResponse 中安全解析 JSON body。"""
    body = getattr(resp, "body", b"") or b""
    if isinstance(body, bytes):
        body = body.decode("utf-8", errors="replace")
    try:
        parsed = json.loads(body)
        return parsed if isinstance(parsed, dict) else {"detail": parsed}
    except (json.JSONDecodeError, TypeError):
        return {"message": body[:300]}


def _meta_from_response(resp: Response) -> dict:
    """把单图 /process 的响应头还原成批量结果里的 meta 结构。"""
    h = resp.headers
    meta: dict = {
        "task_id": h.get("X-Task-Id"),
        "framework": h.get("X-Framework-Used"),
        "effect": h.get("X-Effect-Used"),
        "strict_box": h.get("X-Strict-Box"),
        "lossless": h.get("X-Lossless"),
        "elapsed_ms": h.get("X-Elapsed-Ms"),
    }
    for key, header in (("prompt_intent", "X-Prompt-Intent"), ("trace", "X-Trace")):
        raw = h.get(header)
        if raw:
            try:
                meta[key] = json.loads(raw)
            except (json.JSONDecodeError, TypeError):
                meta[key] = raw
    return meta


@router.post("/batch/process")
async def batch_process(
    files: list[UploadFile] = File(..., description="多张原始图片（同名字段 files）"),
    rects: str = Form("", description="水印框 JSON：按文件名对象 / 按顺序分组数组 / 单一框组（见 docstring）"),
    framework: str = Form("smart", description="smart | texture | average | text | faint | prompt（整批共享）"),
    prompt: str = Form("", description="提示词（整批共享）"),
    strength: int = Form(2),
    enhance: bool = Form(True),
    face: bool = Form(False),
    authorized: bool = Form(False, description="是否确认有权处理（未授权整批拒绝）"),
    prefer_engine: str = Form("auto"),
    strict_quality: bool = Form(False),
    strict_box: bool = Form(True, description="仅把框内修复像素写回原图"),
    effect: str = Form("inpaint", description="inpaint | contour（兼容旧值 sketch）"),
    polygon: str = Form("", description="轮廓去除用：闭合轮廓点 JSON [[[x,y],...]]（整批共享）"),
    format: str = Form("json", description="json（逐图结果） | zip（01.png/02.png... 打包）"),
    include_image: bool = Form(False, description="json 模式下是否在每项附带 image_base64"),
    verify: bool = Form(False, description="是否逐图做效果验证（框内变化/框外不变/笔画保真/浅灰拉白），zip 模式附 manifest.json"),
):
    """批量图片修复：多图共享参数，逐图复用单图 /process 流水线，逐图隔离异常。

    实现说明（与单图完全一致，不另写算法）：
    - 每张图都直接调用 ``process_fusion``，因此 ``_build_context``、引擎回退、
      ``strict_box`` 合成、framework 语义、输出编码与单图逐字节一致。
    - 每张图的 ``run_in_threadpool`` 由 ``process_fusion`` 内部完成，不阻塞事件循环。
    - 未授权（authorized=False）整批以 422 拒绝，错误结构与 ``/process`` 相同。
    - 单图失败（坏图 / 引擎失败 / 参数非法）被隔离为 status=failed 条目，
      其他图继续处理。

    ``rects`` 支持三种格式（详见 ``_parse_batch_rects``）：
    1. 按文件名：``{"a.png":[{"x":10,"y":10,"w":50,"h":20}], "b.png":[...]}``
    2. 按上传顺序分组：``[[{"x":10,"y":10,"w":50,"h":20}], [...]]``
    3. 单一框组应用到所有图片：``[{"x":10,"y":10,"w":50,"h":20}]``

    Returns:
        format=json：``{"ok":true,"count":N,"succeeded":M,"failed":K,
        "results":[{"index":i,"filename":...,"status":...,"engine_used":...,
        "meta":...,"error":...}, ...]}``
        format=zip：``application/zip``，仅含成功图片 ``01.png``/``02.png``...
        （按上传顺序编号，跳过失败项），响应头带 X-Batch-* 统计。
    """
    # 直接调用（单测）时 Form 默认值会变成哨兵对象，这里显式归一化为 bool，
    # 避免把 Form 哨兵当 True 误开验证。HTTP 路径传入的是真 bool，不受影响。
    verify = verify if isinstance(verify, bool) else False
    if not files:
        return JSONResponse({"error": "至少需要上传一张图片"}, status_code=400)
    if format not in ("json", "zip"):
        return JSONResponse({"error": "format 仅支持 json | zip"}, status_code=400)

    filenames = [f.filename or f"image_{i + 1}" for i, f in enumerate(files)]
    # 合规校验前置：整批共享 authorized，未授权直接拒绝（结构与单图一致）。
    if not authorized:
        return _unauthorized_response(ProcessContext(authorized=False))

    per_rects, rect_err = _parse_batch_rects(rects, filenames)
    if rect_err:
        return JSONResponse({"error": rect_err}, status_code=400)

    results: list[dict] = []
    zip_entries: list[tuple[str, bytes]] = []
    manifest: list[dict] = []
    for idx, (upload, filename, rect_json) in enumerate(zip(files, filenames, per_rects)):
        item: dict = {"index": idx, "filename": filename}
        src_bytes: bytes | None = None
        try:
            # 读原图字节：verify 需要基线；归一化框也需要按本图尺寸换算。
            # 随后 seek(0) 复位供 process_fusion 使用。
            try:
                src_bytes = await upload.read()
                await upload.seek(0)
            except Exception:
                src_bytes = None
            # 支持归一化框（0~1）跨页同步：按当前图像素尺寸缩放成绝对像素框。
            call_rect_json = rect_json
            if src_bytes is not None and rect_json:
                try:
                    _rects = json.loads(rect_json)
                    if _rects and all(pdf_watermark.is_normalized_rect(r) for r in _rects):
                        with Image.open(io.BytesIO(src_bytes)) as _im:
                            iw, ih = _im.size
                        _px = [{"x": r["x"] * iw, "y": r["y"] * ih,
                                "w": r["w"] * iw, "h": r["h"] * ih} for r in _rects]
                        call_rect_json = json.dumps(_px, ensure_ascii=False)
                except Exception:
                    pass
            # 直接复用单图端点：全部参数显式传入，避免直接调用时拿到 Form 哨兵。
            resp = await process_fusion(
                file=upload,
                rects=call_rect_json,
                source_url=None,
                watermark_type="auto",
                template_id=None,
                strength=strength,
                enhance=enhance,
                face=face,
                authorized=True,
                prefer_engine=prefer_engine,
                strict_quality=strict_quality,
                framework=framework,
                prompt=prompt,
                strict_box=strict_box,
                effect=effect,
                polygon=polygon,
            )
            status_code = getattr(resp, "status_code", 200)
            if isinstance(resp, JSONResponse) or status_code != 200:
                body = _json_from_response(resp)
                raw_err = body.get("error", body)
                # 可追踪字段独立于 error 主体：保留 error 原类型（兼容既有字符串契约），
                # 同时用 error_stage/retryable 提供结构化追踪（问题 D）。
                item.update(
                    status="failed",
                    engine_used=None,
                    meta={},
                    error=raw_err,
                    error_stage=(raw_err.get("stage") if isinstance(raw_err, dict) else None) or "pipeline",
                    retryable=(raw_err.get("retryable") if isinstance(raw_err, dict)
                               else status_code in (408, 429, 500, 502, 503, 504)),
                    http_status=status_code,
                )
            else:
                item.update(
                    status="succeeded",
                    engine_used=resp.headers.get("X-Engine-Used") or None,
                    meta=_meta_from_response(resp),
                    error=None,
                )
                if verify and src_bytes is not None:
                    try:
                        from pipeline.quality_verify import verify_repair
                        # call_rect_json 已是像素坐标（归一化框在上方按本图尺寸换算过）
                        rects_px = json.loads(call_rect_json) if call_rect_json else []
                        q = verify_repair(src_bytes, resp.body, rects_px,
                                          framework=resp.headers.get("X-Framework-Used") or "smart")
                        item["quality"] = q
                    except Exception as qe:  # 验证失败不影响主结果
                        item["quality"] = {"ok": False, "verdict": "verify_error",
                                           "error": f"{type(qe).__name__}: {qe}"}
                if format == "zip":
                    arcname = f"{len(zip_entries) + 1:02d}.png"
                    zip_entries.append((arcname, resp.body))
                    manifest.append({"entry": arcname, "index": idx, "filename": filename,
                                     "status": "succeeded", "quality": item.get("quality")})
                elif include_image:
                    item["image_base64"] = base64.b64encode(resp.body).decode("ascii")
        except Exception as e:  # 逐图隔离：任何未预期异常只影响当前图
            item.update(
                status="failed",
                engine_used=None,
                meta={},
                error={"type": type(e).__name__, "code": "batch_item_error",
                       "message": f"{type(e).__name__}: {e}",
                       "stage": "batch_item", "retryable": False},
            )
        if format == "zip" and verify and item["status"] == "failed":
            manifest.append({"entry": None, "index": idx, "filename": filename,
                             "status": "failed", "error": item.get("error")})
        results.append(item)

    succeeded = sum(1 for r in results if r["status"] == "succeeded")
    failed = len(results) - succeeded
    zip_headers = {}
    if verify:
        # 逐图质量放响应头，供前端批量结果区展示（与 batch/pdf 的 X-Pdf-Quality 对齐）
        qreport = [
            {"index": r["index"],
             "verdict": r.get("quality", {}).get("verdict"),
             "changed_in_box": r.get("quality", {}).get("changed_in_box"),
             "changed_outside_box": r.get("quality", {}).get("changed_outside_box"),
             "stroke_preserved": r.get("quality", {}).get("stroke_preserved")}
            for r in results if r["status"] == "succeeded"
        ]
        zip_headers["X-Batch-Quality"] = json.dumps(qreport, ensure_ascii=True)

    if format == "zip":
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for arcname, data in zip_entries:
                zf.writestr(arcname, data)
            if verify:
                # manifest 映射 序号↔源文件↔质量，失败页也留痕（问题 E）
                zf.writestr("manifest.json", json.dumps({
                    "count": len(results), "succeeded": succeeded, "failed": failed,
                    "items": manifest,
                }, ensure_ascii=False, indent=2))
        return Response(
            content=buf.getvalue(),
            media_type="application/zip",
            headers={
                "Content-Disposition": 'attachment; filename="batch_result.zip"',
                "X-Batch-Count": str(len(results)),
                "X-Batch-Succeeded": str(succeeded),
                "X-Batch-Failed": str(failed),
                **zip_headers,
                "Access-Control-Expose-Headers": "X-Batch-Count,X-Batch-Succeeded,X-Batch-Failed,X-Batch-Quality",
            },
        )

    return {"ok": True, "count": len(results), "succeeded": succeeded,
            "failed": failed, "results": results}


def _detect_one(
    image: Image.Image,
    rect: dict,
) -> dict:
    """同步执行单图识别诊断（供线程池调用，不阻塞事件循环）。"""
    faint = OpenCVEngine.detect_faint_watermark(image, rect)
    content = OpenCVEngine.detect_content(image, rect)
    # 组合建议：命中浅灰水印优先 faint；否则按背景类型给出修复框架。
    if faint.get("has_faint"):
        suggest = "faint"
    else:
        suggest = {
            "solid": "smart", "gradient": "smart", "texture": "texture", "photo": "smart",
        }.get(content.get("type"), "smart")
    return {
        "faint_ratio": faint.get("faint_ratio", 0.0),
        "stroke_ratio": faint.get("stroke_ratio", 0.0),
        "overlap_ratio": faint.get("overlap_ratio", 0.0),
        "has_faint": faint.get("has_faint", False),
        "suggest_framework": suggest,
        "faint": faint,
        "content_type": content.get("type"),
        "content_label": content.get("label"),
        "content": content,
    }


@router.post("/batch/detect")
async def batch_detect(
    files: list[UploadFile] = File(..., description="多张原始图片（同名字段 files）"),
    rects: str = Form("", description="水印框 JSON，格式同 /batch/process"),
):
    """批量识别诊断（先识别→再处理）：复用 detect_faint_watermark，逐图隔离异常。

    每张图取自己的第一个框做诊断（无框时退化为整图右下角区域，与
    ``tools/batch_xhs_removal.py`` 的自动定位口径一致），返回
    faint_ratio / stroke_ratio / overlap_ratio / 建议 framework，供调用方
    决定批量处理时使用的 framework（例如 ``suggest_framework=faint``）。

    识别仅需读图、不改动内容，因此与单图 /detect 一样不要求 authorized。
    """
    if not files:
        return JSONResponse({"error": "至少需要上传一张图片"}, status_code=400)

    filenames = [f.filename or f"image_{i + 1}" for i, f in enumerate(files)]
    per_rects, rect_err = _parse_batch_rects(rects, filenames)
    if rect_err:
        return JSONResponse({"error": rect_err}, status_code=400)

    results: list[dict] = []
    for idx, (upload, filename, rect_json) in enumerate(zip(files, filenames, per_rects)):
        item: dict = {"index": idx, "filename": filename}
        try:
            raw = await upload.read()
            image = Image.open(io.BytesIO(raw)).convert("RGB")
            rect_list, rerr = _parse_rects(rect_json, allow_empty=True)
            if rerr:
                item.update(status="failed", error={"code": "invalid_rects", "message": rerr})
                results.append(item)
                continue
            if rect_list:
                rect = rect_list[0]
            else:
                rect = {"x": int(image.width * 0.55), "y": int(image.height * 0.80),
                        "w": int(image.width * 0.45), "h": int(image.height * 0.20)}
            diag = await run_in_threadpool(_detect_one, image, rect)
            item.update(status="succeeded", rect=rect, **diag)
        except Exception as e:
            item.update(
                status="failed",
                error={"type": type(e).__name__, "code": "detect_failed",
                       "message": f"{type(e).__name__}: {e}"},
            )
        results.append(item)

    return {
        "ok": True,
        "count": len(results),
        "results": results,
    }


@router.post("/batch/pdf")
async def batch_pdf(
    file: UploadFile = File(..., description="原始 PDF（同名字段 file）"),
    rects: str = Form("", description="PDF 第1页水印框 JSON：归一化(0~1)或绝对像素，应用到所有页；留空则逐页自动定位"),
    framework: str = Form("faint_white", description="smart | texture | average | text | faint | faint_white | prompt（整份共享；faint_white 为白纸浅灰水印强去除，数字零损伤）"),
    prompt: str = Form("", description="提示词（整份共享）"),
    strength: int = Form(2),
    enhance: bool = Form(False, description="默认关：锐化会污染手写笔画边缘（浅灰水印场景）"),
    face: bool = Form(False),
    authorized: bool = Form(False, description="是否确认有权处理（未授权整份拒绝）"),
    prefer_engine: str = Form("auto"),
    strict_quality: bool = Form(False),
    strict_box: bool = Form(True, description="仅把框内修复像素写回原图"),
    dpi: int = Form(150, description="PDF 渲染 DPI（72~600，默认 150）"),
    format: str = Form("pdf", description="pdf（合成 PDF） | zip（逐页 PNG 打包）"),
    verify: bool = Form(False, description="是否逐页做效果验证（框内变化/框外不变/笔画保真）"),
):
    """PDF 多页批量修复：逐页渲染 → 复用单图 /process → 合成 PDF 或 ZIP。

    两种水印框模式（``rects``）：

    1. **手动框（传 rects）**：取第 1 个框作为「PDF 第 1 页」的水印框并应用到所有页。
       - 若 ``x/y/w/h`` 全部落在 [0,1]，视为**归一化坐标**：按每页渲染像素宽高缩放
         （跨页框选同步，适合同版式多页 PDF）。
       - 否则视为**绝对像素坐标**（第 1 页渲染后的像素）：原样应用到每页，
         越界部分由 compose_strict / 引擎统一裁剪。
    2. **自动定位（不传 rects）**：每页单独调用
       ``engines/pdf_watermark.auto_locate``，复刻 tools 版右下角浅灰水印定位
       （局部纸面基线 21x21、暗度差 d∈[3,55]、连通域合并、外扩 6px）。
       定位不到的页记为 failed，不影响其他页。

    实现说明（不另写修复算法）：
    - PyMuPDF 逐页渲染成 PNG，逐页直接调用 ``process_fusion``，因此与单图
      ``/process`` 及批量图片 ``/batch/process`` 逐字节一致。
    - PDF 渲染 / 合成放进 ``run_in_threadpool``；``process_fusion`` 内部也已
      线程池化，全程不阻塞事件循环。
    - 未授权（authorized=False）整份以 422 拒绝，结构同单图。
    - 每页失败（渲染 / 定位 / 引擎 / 参数）被隔离为 failed 条目，成功页照常合成；
      全部失败时返回 422 且不产出空 PDF。

    Returns:
        format=pdf：``application/pdf``，响应头 X-Pdf-Pages / X-Succeeded /
        X-Failed / X-Pdf-Errors（失败页的 page+error JSON）。
        format=zip：``application/zip``，仅含成功页 ``01.png`` / ``02.png``...（跳过失败页）。
    """
    verify = verify if isinstance(verify, bool) else False  # 直接调用时 Form 哨兵归一化
    if format not in ("pdf", "zip"):
        return JSONResponse({"error": "format 仅支持 pdf | zip"}, status_code=400)
    if (isinstance(dpi, bool) or not isinstance(dpi, (int, float))
            or not 72 <= float(dpi) <= 600):
        return JSONResponse({"error": "dpi 需为 72~600 之间的数值"}, status_code=400)
    dpi = int(dpi)
    # 合规校验前置：整份共享 authorized，未授权直接拒绝（结构与单图一致）。
    if not authorized:
        return _unauthorized_response(ProcessContext(authorized=False))

    manual_rects, rect_err = _parse_rects(rects, allow_empty=True)
    if rect_err:
        return JSONResponse({"error": rect_err}, status_code=400)

    try:
        pdf_bytes = await file.read()
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"PDF 读取失败: {e}"}, status_code=400)

    try:
        rendered = await run_in_threadpool(pdf_watermark.render_pdf_pages, pdf_bytes, dpi)
    except RuntimeError as e:  # PyMuPDF 未安装等可操作错误
        return JSONResponse({"error": str(e)}, status_code=422)
    except Exception as e:  # noqa: BLE001
        return JSONResponse({"error": f"PDF 解析失败: {type(e).__name__}: {e}"}, status_code=400)
    if not rendered:
        return JSONResponse({"error": "PDF 没有任何页面"}, status_code=400)

    results: list[dict] = []
    png_entries: list[bytes] = []
    page_sizes: list[tuple[float, float]] = []

    for idx, (image, page_size) in enumerate(rendered, start=1):
        item: dict = {"page": idx}
        try:
            if manual_rects:
                mode = "manual"
                rects = [pdf_watermark.scale_rect(manual_rects[0], image, page_size)]
            else:
                mode = "auto"
                rects = await run_in_threadpool(pdf_watermark.auto_locate, image)
                if not rects:
                    item.update(
                        status="failed", mode=mode, rect=None, engine_used=None, meta={},
                        error={"type": "LocateError", "code": "locate_failed",
                               "message": "未定位到右下角浅灰水印"},
                    )
                    results.append(item)
                    continue

            # 复用单图端点：渲染页 PNG 作为上传文件，所有修复参数显式传入。
            resp = await process_fusion(
                file=_upload_from_png(_encode_png(image), f"page_{idx}.png"),
                rects=json.dumps(rects, ensure_ascii=False),
                source_url=None,
                watermark_type="auto",
                template_id=None,
                strength=strength,
                enhance=enhance,
                face=face,
                authorized=True,
                prefer_engine=prefer_engine,
                strict_quality=strict_quality,
                framework=framework,
                prompt=prompt,
                strict_box=strict_box,
                effect="inpaint",
                polygon="",
            )
            status_code = getattr(resp, "status_code", 200)
            if isinstance(resp, JSONResponse) or status_code != 200:
                body = _json_from_response(resp)
                item.update(status="failed", mode=mode, rect=rects, engine_used=None,
                            meta={}, error=body.get("error", body), http_status=status_code)
            else:
                item.update(status="succeeded", mode=mode, rect=rects,
                            engine_used=resp.headers.get("X-Engine-Used") or None,
                            meta=_meta_from_response(resp), error=None)
                if verify:
                    try:
                        from pipeline.quality_verify import verify_repair
                        q = verify_repair(_encode_png(image), resp.body, rects,
                                          framework=resp.headers.get("X-Framework-Used") or framework)
                        item["quality"] = q
                    except Exception as qe:
                        item["quality"] = {"ok": False, "verdict": "verify_error",
                                           "error": f"{type(qe).__name__}: {qe}"}
                # 直接保留单图响应字节：ZIP 条目与单图 /process 逐字节一致。
                png_entries.append(resp.body)
                page_sizes.append(page_size)
        except Exception as e:  # noqa: BLE001 逐页隔离
            item.update(status="failed", engine_used=None, meta={},
                        error={"type": type(e).__name__, "code": "pdf_page_error",
                               "message": f"{type(e).__name__}: {e}"})
        results.append(item)

    succeeded = len(png_entries)
    failed = len(results) - succeeded
    # 逐页错误记入响应头（PDF/ZIP 响应体是二进制，无法再放 JSON）。
    error_report = [
        {"page": r["page"], "error": r.get("error")}
        for r in results if r["status"] == "failed"
    ]
    headers = {
        "X-Pdf-Pages": str(len(rendered)),
        "X-Succeeded": str(succeeded),
        "X-Failed": str(failed),
        "X-Pdf-Errors": json.dumps(error_report, ensure_ascii=True),
        "Access-Control-Expose-Headers": "X-Pdf-Pages,X-Succeeded,X-Failed,X-Pdf-Errors",
    }
    if verify:
        # verify=1 时把逐页质量放进响应头与 ZIP 的 manifest.json
        quality_report = [
            {"page": r["page"], "verdict": r.get("quality", {}).get("verdict"),
             "changed_in_box": r.get("quality", {}).get("changed_in_box"),
             "changed_outside_box": r.get("quality", {}).get("changed_outside_box"),
             "stroke_preserved": r.get("quality", {}).get("stroke_preserved")}
            for r in results if r["status"] == "succeeded"
        ]
        headers["X-Pdf-Quality"] = json.dumps(quality_report, ensure_ascii=True)
        headers["Access-Control-Expose-Headers"] += ",X-Pdf-Quality"

    if format == "zip":
        # 全部失败时与 pdf 分支一致返回 422，避免下载到只有 manifest 的空包。
        if not png_entries:
            return JSONResponse(
                {"ok": False, "error": "所有页面均处理失败，未生成结果", "results": results},
                status_code=422, headers=headers,
            )
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for i, png in enumerate(png_entries, start=1):
                zf.writestr(f"{i:02d}.png", png)
            if verify:
                zf.writestr("manifest.json", json.dumps({
                    "pages": len(rendered), "succeeded": succeeded, "failed": failed,
                    "items": [{"entry": f"{r['page']:02d}.png" if r["status"] == "succeeded" else None,
                               "page": r["page"], "status": r["status"],
                               "quality": r.get("quality"), "error": r.get("error")}
                              for r in results],
                }, ensure_ascii=False, indent=2))
        return Response(
            content=buf.getvalue(),
            media_type="application/zip",
            headers={**headers, "Content-Disposition": 'attachment; filename="pdf_pages.zip"'},
        )

    if not png_entries:
        return JSONResponse(
            {"ok": False, "error": "所有页面均处理失败，未生成 PDF", "results": results},
            status_code=422, headers=headers,
        )
    pdf_out = await run_in_threadpool(pdf_watermark.build_pdf, png_entries, page_sizes)
    return Response(content=pdf_out, media_type="application/pdf", headers=headers)


@router.post("/detect")
async def detect_content(
    file: UploadFile = File(..., description="原始图片"),
    rects: str = Form(..., description="水印框 JSON（原图坐标），取第一个框识别"),
):
    """智能识别：分析框选区域内容类型，返回修复建议（供前端自动推荐引擎/方式）。"""
    try:
        raw = await file.read()
        image = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception as e:
        return JSONResponse({"error": f"图片解析失败: {e}"}, status_code=400)
    rect_list, err = _parse_rects(rects)
    if err:
        return JSONResponse({"error": err}, status_code=400)
    try:
        result = OpenCVEngine.detect_content(image, rect_list[0])
    except Exception as e:
        return JSONResponse({"error": f"识别失败: {type(e).__name__}: {e}"}, status_code=422)
    return {"ok": True, **result}


@router.get("/templates")
def get_templates():
    return {"templates": default_registry.list()}


@router.post("/templates")
def add_template(
    template_id: str = Form(...),
    label: str = Form(...),
    width: int = Form(...),
    height: int = Form(...),
    foreground: str = Form("255,255,255"),
    alpha: float = Form(0.5),
    anchor: str = Form("bottom_right"),
    margin_x: int = Form(24),
    margin_y: int = Form(24),
):
    """注册纯色矩形固定水印模板（便捷入口）。"""
    try:
        fg = tuple(int(x) for x in foreground.split(","))
        if len(fg) != 3 or any(not 0 <= c <= 255 for c in fg):
            raise ValueError
    except ValueError:
        return JSONResponse({"error": "foreground 需为 0-255 范围的 R,G,B 格式"}, status_code=400)
    if width <= 0 or height <= 0:
        return JSONResponse({"error": "width / height 必须大于 0"}, status_code=400)
    # 安全：模板会分配 (h,w) 的 numpy 数组；无上限时恶意超大尺寸可 OOM 打爆本地服务。
    # 4096×4096 已远超真实水印模板需求，不影响任何正常使用。
    _TPL_MAX_SIDE = 4096
    _TPL_MAX_AREA = 4096 * 4096
    if width > _TPL_MAX_SIDE or height > _TPL_MAX_SIDE or width * height > _TPL_MAX_AREA:
        return JSONResponse(
            {"error": f"模板尺寸过大：单边≤{_TPL_MAX_SIDE}、面积≤{_TPL_MAX_AREA} 像素"},
            status_code=400,
        )
    if not 0.0 <= alpha <= 1.0:
        return JSONResponse({"error": "alpha 需在 0~1 之间"}, status_code=400)
    if anchor not in ("bottom_right", "top_right", "bottom_left", "top_left", "center"):
        return JSONResponse({"error": "anchor 不受支持"}, status_code=400)
    if not template_id.strip():
        return JSONResponse({"error": "template_id 不能为空"}, status_code=400)

    tpl = make_solid_text_template(
        template_id, label, (width, height), fg, alpha=alpha,
        anchor=anchor, margin=(margin_x, margin_y),
    )
    if not default_registry.register(tpl):
        return JSONResponse(
            {"error": f"模板数量已达上限（{default_registry.MAX_TEMPLATES}），请先删除不用的模板"},
            status_code=400,
        )
    return {"ok": True, "template": default_registry.get(template_id) and {
        "id": tpl.id, "label": tpl.label, "size": [width, height],
    }}


async def _build_context(
    file: UploadFile | None,
    rects: str,
    source_url: str | None,
    watermark_type: str,
    template_id: str | None,
    strength: int,
    enhance: bool,
    face: bool,
    authorized: bool,
    prefer_engine: str,
    strict_quality: bool,
    framework: str = "smart",
    prompt: str = "",
    image_index: int = 0,
    refine: bool = False,
) -> tuple[ProcessContext | None, JSONResponse | None]:
    """从请求参数构建处理上下文。

    framework 在此处按提示词解析为实际算法（smart|texture|average|text|faint）后注入 ctx，
    确保修复引擎真正按所选框架工作，而不是退化到默认 auto 路径。
    """
    image = None
    if file is not None:
        try:
            raw = await file.read()
            image = Image.open(io.BytesIO(raw)).convert("RGB")
        except Exception as e:
            return None, JSONResponse({"error": f"图片解析失败: {e}"}, status_code=400)

    if image is None and not source_url:
        return None, JSONResponse(
            {"error": "需提供图片文件或 source_url 分享链接"}, status_code=400
        )

    rect_list, rect_err = _parse_rects(rects, allow_empty=True)
    if rect_err:
        return None, JSONResponse({"error": rect_err}, status_code=400)

    # prompt 框架在此解析为实际算法；其余框架保持用户所选
    framework_used, _fw_info = resolve_framework(framework, prompt)
    # auto 分流：让 detect 真正驱动算法选择（进攻审查 Required）。
    # 浅灰水印→faint、纹理背景→texture、纯色/渐变→smart。用户显式选框架时不受影响。
    auto_reason = None
    if framework in ("auto", "") and image is not None and rect_list:
        try:
            _det = _detect_one(image, rect_list[0])
            _suggest = _det.get("suggest_framework")
            if _suggest in FRAMEWORK_LABEL:
                framework_used = _suggest
                auto_reason = {"from": "auto", "suggest": _suggest,
                               "faint_ratio": _det.get("faint_ratio"),
                               "content_type": _det.get("content_type")}
        except Exception:
            pass  # 识别失败保持 smart，不影响主流程
    _fw_info["auto_reason"] = auto_reason
    ctx = ProcessContext(
        image=image,
        source_url=source_url,
        image_index=image_index,
        watermark_type=watermark_type,
        template_id=template_id,
        rects=list(rect_list),
        user_rects=list(rect_list),
        strength=strength,
        enhance=enhance,
        face=face,
        authorized=authorized,
        prefer_engine=prefer_engine,
        framework=framework_used,
        refine=refine if isinstance(refine, bool) else False,
    )
    _remember_task(ctx.task_id, {"status": "created", "created_at": time.time()})
    return ctx, None


@router.post("/process")
async def process_fusion(
    file: UploadFile | None = File(None, description="原始图片"),
    rects: str = Form("", description="水印框 JSON（原图坐标）"),
    source_url: str | None = Form(None, description="平台分享链接（引擎A输入，仅限自有内容）"),
    image_index: int = Form(0, description="图集取第几张（从0开始，默认0；引擎A用）"),
    watermark_type: str = Form("auto", description="auto | template | generic"),
    template_id: str | None = Form(None, description="固定水印模板ID（Alpha引擎）"),
    strength: int = Form(2),
    enhance: bool = Form(True),
    face: bool = Form(False),
    authorized: bool = Form(False, description="是否确认有权处理"),
    prefer_engine: str = Form("auto", description="auto | source | alpha | ai | opencv"),
    strict_quality: bool = Form(False),
    framework: str = Form("smart", description="smart | texture | average | text | faint | prompt"),
    prompt: str = Form("", description="提示词：描述框住的目标与补全依据"),
    strict_box: bool = Form(True, description="仅把框内修复像素写回原图，框外保持不变"),
    effect: str = Form("inpaint", description="inpaint | contour（兼容旧值 sketch）"),
    polygon: str = Form("", description="轮廓去除用：闭合轮廓点 JSON [[[x,y],...]]"),
    feather: int = Form(0, description="框内羽化像素数（0=硬写回保持原行为；>0 消除框内外接缝，后端版精细档用）"),
    refine: bool = Form(False, description="两轮精细修复：faint 残留二次清除（后端版精细档）"),
):
    """双引擎融合处理：返回修复图片二进制 + 元数据响应头。"""
    ctx, err = await _build_context(
        file, rects, source_url, watermark_type, template_id,
        strength, enhance, face, authorized, prefer_engine, strict_quality,
        framework, prompt, image_index=image_index,
        refine=refine if isinstance(refine, bool) else False,
    )
    if err:
        return err

    # 合规校验统一前置：contour 分支不经过 Orchestrator，必须在这里拒绝未授权请求。
    # 结构与状态码与 Orchestrator._validate 抛出的 UnauthorizedError 保持一致。
    if not ctx.authorized:
        return _unauthorized_response(ctx)

    # 轮廓去除还原：不走进修复流水线，直接对闭合轮廓内做 inpainting，
    # 用周边衣服/背景色还原；effect=sketch 为旧前端兼容值
    if effect in ("contour", "sketch"):
        polys, poly_err = parse_polygons(polygon)
        if poly_err:
            return JSONResponse({"error": poly_err}, status_code=400)
        if not polys:
            return JSONResponse({"error": "轮廓去除需提供 polygon 闭合轮廓"}, status_code=400)
        if ctx.image is None:
            return JSONResponse({"error": "轮廓去除需上传原图"}, status_code=400)
        # 解析修复框架（与 inpaint 模式一致：smart/texture/average/text/faint，
        # prompt 按提示词推断）；轮廓内核仅实现三模式，text/faint 按 smart 兜底。
        fw_used, fw_info = resolve_framework(framework, prompt)
        line_mode = fw_used if fw_used in ("smart", "average", "texture") else "smart"
        t0 = time.time()
        try:
            # 轮廓修复是逐像素 Python 循环，必须离开事件循环线程。
            restored = await run_in_threadpool(
                polygon_inpaint, ctx.image, polys,
                mode=line_mode, iters=CONFIG_ITERS.get(strength, 320),
            )
        except Exception as e:
            return JSONResponse({"error": f"线条去除失败: {e}"}, status_code=500)
        elapsed = (time.time() - t0) * 1000
        _remember_task(ctx.task_id, {
            "status": "succeeded", "effect": "contour", "elapsed_ms": elapsed,
        })
        return Response(
            content=_encode_png(restored),
            media_type="image/png",
            headers={
                "X-Task-Id": ctx.task_id,
                "X-Effect-Used": "contour",
                "X-Framework-Used": fw_used,
                "X-Prompt-Intent": json.dumps(fw_info["intent"], ensure_ascii=True),
                "X-Strict-Box": "true",
                "X-Elapsed-Ms": str(round(elapsed, 1)),
                "Access-Control-Expose-Headers": (
                    "X-Task-Id,X-Engine-Used,X-Lossless,X-Elapsed-Ms,X-Trace,"
                    "X-Framework-Used,X-Prompt-Intent,X-Strict-Box,X-Effect-Used"
                ),
            },
        )

    _TASKS[ctx.task_id]["status"] = "processing"
    try:
        result = await run_in_threadpool(_run_pipeline, ctx, strict_quality)
    except Exception as e:  # 兜底：编排器本身异常也要落库并给可操作响应
        _remember_task(ctx.task_id, {
            "status": "failed", "error": f"{type(e).__name__}: {e}",
        })
        return JSONResponse(
            {"task_id": ctx.task_id, "status": "failed",
             "error": f"处理流程异常: {type(e).__name__}: {e}"}, status_code=500
        )

    _remember_task(ctx.task_id, {
        "status": result.status,
        "engine_used": result.engine_used,
        "lossless": result.lossless,
        "elapsed_ms": result.elapsed_ms,
        "trace": result.trace,
        "error": result.error,
    })

    if result.status != "succeeded" or result.image is None:
        return JSONResponse(
            {"task_id": result.task_id, **result.to_dict()}, status_code=422
        )

    # 用 _build_context 已决定的 framework（含 auto 分流结果），不要重新 resolve 覆盖。
    framework_used = getattr(ctx, "framework", None) or resolve_framework(framework, prompt)[0]
    prompt_info = resolve_framework(framework, prompt)[1]  # 仅文案意图，算法已由 ctx.framework 决定
    # strict_box 的写回边界永远是用户原始框，不能被 AI 检测框扩大。
    user_rects = getattr(ctx, "user_rects", None) or ctx.rects
    strict_applied = bool(strict_box and ctx.image is not None and user_rects)
    if strict_applied:
        _feather = feather if isinstance(feather, int) else 0  # 直接调用时 Form 哨兵归一化
        # faint/faint_white 只动浅灰像素：羽化框内边缘会把边缘水印渐变回原图（等于保留），
        # 语义冲突，强制关闭。羽化只为整框重建类（smart/texture/average）消接缝。
        if framework_used in ("faint", "faint_white"):
            _feather = 0
        result.image = compose_strict(ctx.image, result.image, user_rects, feather=_feather)

    _remember_task(ctx.task_id, {
        "status": result.status,
        "engine_used": result.engine_used,
        "lossless": result.lossless,
        "elapsed_ms": result.elapsed_ms,
        "trace": result.trace,
        "error": result.error,
        "framework": framework_used,
        "prompt_intent": prompt_info["intent"],
        "strict_box": strict_applied,
    })

    return Response(
        content=_encode_png(result.image),
        media_type="image/png",
        headers={
            "X-Task-Id": result.task_id,
            "X-Effect-Used": "inpaint",
            "X-Engine-Used": result.engine_used or "",
            "X-Lossless": str(result.lossless).lower(),
            "X-Elapsed-Ms": str(result.elapsed_ms),
            "X-Trace": json.dumps(result.trace, ensure_ascii=True),  # 头信息须 latin-1 可编码
            "X-Framework-Used": framework_used,
            "X-Prompt-Intent": json.dumps(prompt_info["intent"], ensure_ascii=True),
            "X-Strict-Box": str(strict_applied).lower(),
            "Access-Control-Expose-Headers": (
                "X-Task-Id,X-Engine-Used,X-Lossless,X-Elapsed-Ms,X-Trace,"
                "X-Framework-Used,X-Prompt-Intent,X-Strict-Box,X-Effect-Used"
            ),
        },
    )


@router.post("/process/json")
async def process_fusion_json(
    file: UploadFile | None = File(None),
    rects: str = Form(""),
    source_url: str | None = Form(None),
    image_index: int = Form(0, description="图集取第几张（从0开始，默认0；引擎A用）"),
    watermark_type: str = Form("auto"),
    template_id: str | None = Form(None),
    strength: int = Form(2),
    enhance: bool = Form(True),
    face: bool = Form(False),
    authorized: bool = Form(False),
    prefer_engine: str = Form("auto"),
    strict_quality: bool = Form(False),
    framework: str = Form("smart"),
    prompt: str = Form(""),
    strict_box: bool = Form(True),
):
    """融合处理：仅返回 JSON 元数据（不返回图片），便于测试决策与回退逻辑。"""
    ctx, err = await _build_context(
        file, rects, source_url, watermark_type, template_id,
        strength, enhance, face, authorized, prefer_engine, strict_quality,
        framework, prompt, image_index=image_index,
    )
    if err:
        return err
    try:
        result = await run_in_threadpool(_run_pipeline, ctx, strict_quality)
    except Exception as e:
        _remember_task(ctx.task_id, {
            "status": "failed", "error": f"{type(e).__name__}: {e}",
        })
        return JSONResponse(
            {"task_id": ctx.task_id, "status": "failed",
             "error": f"处理流程异常: {type(e).__name__}: {e}"}, status_code=500
        )
    _remember_task(ctx.task_id, {"status": result.status, "error": result.error})
    framework_used, prompt_info = resolve_framework(framework, prompt)
    user_rects = getattr(ctx, "user_rects", None) or ctx.rects
    strict_applied = bool(strict_box and ctx.image is not None and user_rects)
    if strict_applied and result.image is not None:
        result.image = compose_strict(ctx.image, result.image, user_rects)
    payload = result.to_dict()
    payload["framework"] = framework_used
    payload["prompt_intent"] = prompt_info["intent"]
    payload["strict_box"] = strict_applied
    return payload


@router.get("/task/{task_id}")
def get_task(task_id: str):
    """查询任务状态（内存存储，进程重启后清空）。"""
    return _TASKS.get(task_id, {"error": "task not found"})


@router.post("/lama/inpaint")
async def lama_inpaint(
    file: UploadFile = File(...),
    rects: str = Form(""),
    mask_mode: str = Form("local-contrast"),
    authorized: bool = Form(False),
):
    """LaMA AI 修复（ONNX/CPU，零 torch 依赖）。

    走独立端点，不进编排器，避免影响既有引擎链。模型首次需下载 62MB。
    mask_mode: local-contrast（浅灰半透明水印，默认）| stroke（亮笔画）。
    """
    if not authorized:
        return JSONResponse({"error": "需要先确认授权"}, status_code=403)
    parsed, err = _parse_rects(rects)
    if err or not parsed:
        return JSONResponse({"error": err or "rects 不能为空"}, status_code=400)
    try:
        from engines.lama_onnx_engine import LamaOnnxEngine
        eng = LamaOnnxEngine()
        if not eng.available:
            return JSONResponse({"error": eng.error or "LaMA ONNX 不可用（模型/依赖缺失）"}, status_code=503)
        raw = await file.read()
        image = Image.open(io.BytesIO(raw)).convert("RGB")
        result = await run_in_threadpool(eng.inpaint, image, parsed, mask_mode=mask_mode)
        buf = io.BytesIO()
        result.image.save(buf, "PNG")
        return Response(
            content=buf.getvalue(), media_type="image/png",
            headers={
                "X-Engine-Used": "lama_onnx",
                "X-Elapsed-Ms": str(round(result.elapsed_ms, 1)),
                "X-Mask-Pixels": str(result.meta.get("mask_pixels", 0)),
                "Access-Control-Expose-Headers": "X-Engine-Used,X-Elapsed-Ms,X-Mask-Pixels",
            },
        )
    except Exception as e:
        return JSONResponse({"error": f"{type(e).__name__}: {e}"}, status_code=500)


@router.get("/lama/status")
def lama_status():
    """LaMA ONNX 引擎状态（模型是否存在、依赖是否就绪）。"""
    try:
        from engines.lama_onnx_engine import LamaOnnxEngine, _MODEL_FILE
        eng = LamaOnnxEngine()
        return {
            "available": eng.available,
            "model": str(_MODEL_FILE),
            "model_exists": _MODEL_FILE.exists(),
            "model_bytes": _MODEL_FILE.stat().st_size if _MODEL_FILE.exists() else 0,
            "error": eng.error,
            "label": eng.label,
        }
    except Exception as e:
        return {"available": False, "error": f"{type(e).__name__}: {e}"}
