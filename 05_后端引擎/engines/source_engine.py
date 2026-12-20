"""引擎 A：源头解析（无损原图）。

对**自有或已获授权**的内容，若提供平台分享链接，调用解析服务直接取回平台存储的
无水印原始资源——画质零损失，是最理想路径。不得用于他人内容或批量抓取。

参考实现（一手契约，fluidcat/parse-video-py）：
- 服务启动 ``uvicorn main:app --reload``（默认端口 8000，可选 Basic Auth
  PARSE_VIDEO_USERNAME / PARSE_VIDEO_PASSWORD），另支持 MCP ``/mcp``。
- 解析接口是 ``GET /video/share/url/parse?url=<分享链接>``（不是 POST /parse）。
- 成功响应（HTTP 状态码恒为 200，业务结果看 body 的 code）：
  ``{"code":200,"msg":"解析成功","data":{"author":{...},"title":"...",
  "video_url":"...","images":[{"url":"...","live_photo_url":...}],
  "cover_url":"...","music_url":"..."}}``
- 失败时 HTTP 仍是 200，但 body 是 ``{"code":500,"msg":"..."}`` —— 必须按
  ``code != 200`` 判失败，不能只看 HTTP 状态码。
- 小红书图集高清无水印逻辑（parser/redbook.py）：从 urlDefault 提取 image_id，
  改写为 ``https://ci.xiaohongshu.com/notes_pre_post/{spectrum}{image_id}?imageView2/format/jpg``；
  不含 notes_pre_post 的原地址回退处理。本模块对服务返回的图片地址做保守的同类标准化。

设计：
- 服务地址可配置：``PARSE_VIDEO_SERVICE_URL`` > 旧 ``PARSE_SERVICE_URL`` > 默认 127.0.0.1:8001。
  默认不用 8000 是因为本服务自身占用 8000；parse-video-py 若跑默认 8000 请显式配置。
- ``available`` 采用**惰性**判定（只检查 requests 已装且地址非空，不发网络请求）。
  真实连通性在 execute 时验证并细分错误，避免 /health 不存在或根路径被 Basic Auth 拦截
  导致的误判，也避免在 select_order / describe_engines 中反复探测网络。
- 宽松解析：优先真实 ``code/msg/data`` 包装 + ``images[].url``；兼容自建服务的裸
  ``image_url`` / ``no_watermark_url`` / 裸 data / ``imageList``。
- 图集：读取 ``ctx.image_index``（默认 0）选择第 N 张；无图集时用 video_url /
  cover_url 后备。返回 meta 含 title/author/selected_index/total_images/source_platform。
- requests 是可选依赖：缺失时该引擎不可用（available=False），不阻断服务导入/启动。
"""

import base64
import ipaddress
import os
import re
import time
from typing import NamedTuple
from urllib.parse import unquote, urlparse

from PIL import Image
from io import BytesIO

try:
    import requests
except ImportError:  # pragma: no cover - 取决于运行环境
    requests = None

from pipeline.context import ProcessContext
from pipeline.exceptions import ParseFailedError
from .fusion import FusionEngine, EngineOutcome
from pipeline.states import EngineKind


_COMPLIANCE_NOTE = (
    "仅自有或已授权内容：直接取回平台无水印原图，画质零损失；请勿用于他人内容或批量抓取。"
)
_DEFAULT_SERVICE_URL = "http://127.0.0.1:8001"  # 8000 被本服务占用，故默认 8001
_PARSE_PATH = "/video/share/url/parse"

# 来源识别：host 关键词 → 平台名。覆盖主域名、短链域名与常见别名。
# 参考 parse-video-py 支持的平台集合，按本项目实际用到的平台裁剪。
_PLATFORM_HINTS = (
    ("xiaohongshu", "xiaohongshu"), ("xhslink", "xiaohongshu"), ("xhs.", "xiaohongshu"),
    ("douyin", "douyin"), ("iesdouyin", "douyin"),
    ("kuaishou", "kuaishou"), ("chenzhongtech", "kuaishou"),
    ("bilibili", "bilibili"), ("b23.tv", "bilibili"),
    ("weibo", "weibo"), ("t.cn", "weibo"),
    ("toutiao", "toutiao"), ("ixigua", "toutiao"),
    ("v.douyin", "douyin"),
)

_MAX_URL_LEN = 2048


class _SourceRef(NamedTuple):
    """校验后的来源引用：规范化 URL + 识别出的平台。"""
    url: str
    platform: str
    host: str


def validate_source_url(value) -> _SourceRef:
    """请求前校验分享链接并识别平台（问题 A/B 修复）。

    - 空 / 纯空白 / 非字符串 → ``invalid_input``，不发网络请求。
    - 非 http(s) scheme（javascript/file/data ...）→ ``invalid_input``，防注入。
    - 超长（>_MAX_URL_LEN）→ ``invalid_input``，避免异常负载。
    - 合法 http(s)（含测试用 ``https://x/p``）放行；平台未知标记为 ``unknown``
      但不拦截（解析服务可能支持更多平台），仅在 hint 里提示。

    所有异常都带 ``stage=validate`` / ``retryable=False`` / ``platform`` / ``host``，
    供上层 trace 记录，形成可追踪错误。
    """
    def _fail(msg: str, hint: str, *, platform="unknown", host="") -> None:
        raise ParseFailedError(
            msg, kind="invalid_input",
            stage="validate", retryable=False, platform=platform, host=host,
            hint=hint,
        )

    if value is None or not isinstance(value, str):
        _fail("分享链接为空或类型非法", "提供自有内容的平台分享链接（http/https），或改上传图片。")
    raw = value.strip()
    if not raw:
        _fail("分享链接为空", "提供自有内容的平台分享链接（http/https），或改上传图片。")
    if len(raw) > _MAX_URL_LEN:
        _fail(f"分享链接过长（{len(raw)} 字符，上限 {_MAX_URL_LEN}）",
              "缩短链接或使用平台短链后重试。")
    try:
        parts = urlparse(raw)
    except Exception:
        _fail("分享链接格式无法解析", "确认链接是完整 http(s) 地址。")
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        _fail(f"分享链接协议不支持（{scheme or '无'}）",
              "仅接受 http/https 分享链接；javascript/file/data 等协议被拒绝。",
              host=parts.netloc)
    host = (parts.hostname or "").lower()
    platform = "unknown"
    for key, name in _PLATFORM_HINTS:
        if key in host or key in raw.lower():
            platform = name
            break
    return _SourceRef(url=raw, platform=platform, host=host)


class _Resource(NamedTuple):
    """选中的待下载资源。"""

    url: str | None
    kind: str                 # image | video | cover | none
    selected_index: int
    total_images: int
    cover_url: str | None = None


def _upgrade_xhs_hd_url(url: str) -> str:
    """参考 parse-video-py/parser/redbook.py 做小红书图集高清地址保守标准化。

    只处理明确的小红书原始图片地址；已是 ci.xiaohongshu.com/notes_pre_post 的地址
    或非小红书地址原样返回，避免对服务已给的高清地址二次改写。
    """
    if not url or not ("xiaohongshu" in url or "xhscdn" in url):
        return url
    if "ci.xiaohongshu.com/notes_pre_post" in url:
        return url
    tail = url.split("?")[0].rstrip("/").split("/")[-1]
    # urlDefault 常带 "!nd_dft_wgth_1080" 之类的质量后缀与扩展名，先剥掉
    image_id = tail.split("!")[0]
    image_id = image_id.rsplit(".", 1)[0] if "." in image_id else image_id
    if not image_id or len(image_id) < 8 or not image_id.isalnum():
        return url
    spectrum = "spectrum/" if "spectrum" in url else ""
    return (
        f"https://ci.xiaohongshu.com/notes_pre_post/{spectrum}{image_id}"
        "?imageView2/format/jpg"
    )


def validate_resource_url(url: str) -> None:
    """校验解析服务返回的图片地址，防 SSRF（不改变正常 CDN 地址）。

    只接受 http(s)，且拒绝指向本机/私网/链路本地的地址。正常平台 CDN 均为公网地址，
    不受影响。解析服务返回的地址属于外部数据，必须在下载前校验。
    """
    if not isinstance(url, str) or not url.strip():
        raise ParseFailedError("解析结果中的资源地址为空", kind="invalid_resource_url",
                               stage="validate", retryable=False,
                               hint="解析服务返回的资源地址无效。")
    try:
        parts = urlparse(url.strip())
    except Exception:
        raise ParseFailedError("解析结果中的资源地址格式非法", kind="invalid_resource_url",
                               stage="validate", retryable=False)
    if (parts.scheme or "").lower() not in ("http", "https"):
        raise ParseFailedError(
            f"解析结果中的资源协议不支持（{parts.scheme or '无'}）", kind="invalid_resource_url",
            stage="validate", retryable=False,
            hint="仅接受 http(s) 图片地址。")
    # 归一化主机名：URL 编码(%2e)、大小写、尾点(FQDN)都是常见的 SSRF 黑名单绕过手法。
    # 例：localhost. / LOCALHOST. / localhost%2e 仍解析到本机，必须先归一化再判断。
    host = unquote((parts.hostname or "")).strip().lower().rstrip(".")
    if not host:
        raise ParseFailedError("解析结果中的资源地址无主机名", kind="invalid_resource_url",
                               stage="validate", retryable=False)
    # 域名形如 localhost / *.local 直接拒绝；IP 用 ipaddress 判断是否私网
    if host == "localhost" or host.endswith(".local") or host.endswith(".localhost"):
        raise ParseFailedError("拒绝下载指向本机的资源地址", kind="invalid_resource_url",
                               stage="validate", retryable=False)
    def _is_forbidden_ip(h: str) -> bool:
        try:
            ip = ipaddress.ip_address(h)
        except ValueError:
            # 十进制/八进制/十六进制 IP 字面量（如 2130706433 / 0177.0.0.1 / 0x7f000001）
            # 在部分平台会被 getaddrinfo 解析为本机，这里显式归一化后再判断。
            try:
                if re.fullmatch(r"\d+", h):
                    ip = ipaddress.ip_address(int(h))
                elif re.fullmatch(r"0[0-7]+", h):
                    ip = ipaddress.ip_address(int(h, 8))
                elif re.fullmatch(r"0x[0-9a-fA-F]+", h):
                    ip = ipaddress.ip_address(int(h, 16))
                elif re.fullmatch(r"[0-9a-fA-Fx.]+", h) and h.count(".") == 3 and not h.startswith("0x"):
                    # 点分混合进制（如 0177.0.0.1）：逐段判断，0 开头=八进制
                    converted = []
                    for seg in h.split("."):
                        if re.fullmatch(r"0[0-7]+", seg):
                            converted.append(str(int(seg, 8)))
                        elif re.fullmatch(r"\d+", seg):
                            converted.append(str(int(seg, 10)))
                        else:
                            return False
                    ip = ipaddress.ip_address(".".join(converted))
                elif re.fullmatch(r"(?:0x[0-9a-fA-F]{1,2}\.){3}0x[0-9a-fA-F]{1,2}", h):
                    # 点分十六进制
                    parts = [str(int(p, 16)) for p in h.split(".")]
                    ip = ipaddress.ip_address(".".join(parts))
                else:
                    return False
            except (ValueError, TypeError):
                return False
        return bool(ip.is_private or ip.is_loopback or ip.is_link_local
                    or ip.is_reserved or ip.is_multicast or ip.is_unspecified)
    if _is_forbidden_ip(host):
        raise ParseFailedError(
            f"拒绝下载指向内网/本机的资源地址（{host}）", kind="invalid_resource_url",
            stage="validate", retryable=False,
            hint="解析服务返回了非公网地址，已拦截以防 SSRF。")


def _video_first_frame(content: bytes):
    """从视频字节取首帧为静态图（cv2 可选）；失败返回 None。"""
    import tempfile

    try:
        import cv2
    except ImportError:
        return None
    path = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as fh:
            fh.write(content)
            path = fh.name
        cap = cv2.VideoCapture(path)
        ok, frame = cap.read()
        cap.release()
        if ok and frame is not None:
            return Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
    except Exception:
        return None
    finally:
        if path:
            try:
                os.unlink(path)
            except OSError:
                pass
    return None


class SourceEngine(FusionEngine):
    """源头解析引擎（引擎 A）。"""

    kind = EngineKind.SOURCE
    name = "source"
    label = "引擎A · 源头解析（无损原图）"

    def __init__(self, service_url: str | None = None, timeout: float = 8.0):
        self.service_url = (
            service_url
            or os.getenv("PARSE_VIDEO_SERVICE_URL")
            or os.getenv("PARSE_SERVICE_URL")
            or _DEFAULT_SERVICE_URL
        )
        self.timeout = timeout

    @property
    def available(self) -> bool:
        """惰性判定：依赖已装且地址已配置即视为可用，不做网络探测。

        真实连通性交给 execute 校验，失败会抛带 kind/hint 的 ParseFailedError，
        Orchestrator 据此回退到后续引擎。
        """
        return requests is not None and bool((self.service_url or "").strip())

    # ---------- 请求构造 ----------
    def _auth_headers(self) -> dict[str, str] | None:
        """parse-video-py 可选 Basic Auth（PARSE_VIDEO_USERNAME/PASSWORD）。

        只给解析服务放行凭据，图片 CDN 下载不带该头，避免凭据外泄。
        """
        user = os.getenv("PARSE_VIDEO_USERNAME") or ""
        pwd = os.getenv("PARSE_VIDEO_PASSWORD") or ""
        if not user and not pwd:
            return None
        token = base64.b64encode(f"{user}:{pwd}".encode("utf-8")).decode("ascii")
        return {"Authorization": f"Basic {token}"}

    def _parse_endpoint(self) -> str:
        return f"{self.service_url.rstrip('/')}{_PARSE_PATH}"

    # ---------- 宽松响应解析 ----------
    @staticmethod
    def _unwrap(payload) -> dict:
        """解析 code/msg/data 包装；code!=200（即使 HTTP 200）视为失败。"""
        if not isinstance(payload, dict):
            raise ParseFailedError(
                "解析服务返回格式异常（不是 JSON 对象）",
                kind="parse_failed",
                hint="检查 PARSE_SERVICE_URL 是否指向 parse-video-py 的 /video/share/url/parse 接口。",
            )
        code = payload.get("code")
        if code is not None:
            try:
                ok = int(code) == 200
            except (TypeError, ValueError):
                ok = False
            if not ok:
                msg = payload.get("msg") or payload.get("message") or "未知错误"
                raise ParseFailedError(
                    f"源头解析失败（code={code}）：{msg}",
                    kind="parse_failed",
                    hint="确认分享链接有效且平台受支持；服务接口可能已变更。仅处理自有内容。",
                )
        data = payload.get("data")
        # 裸 data（自建兼容服务）或整个 payload 就是 data（旧格式）
        return data if isinstance(data, dict) else payload

    @staticmethod
    def _extract_urls(data: dict) -> tuple[list[str], str | None, str | None]:
        """提取图集 URL 列表、video_url、cover_url，优先真实 images[].url。"""
        images: list[str] = []
        raw = data.get("images") or data.get("imageList") or []
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, str):
                    url = item
                elif isinstance(item, dict):
                    url = (item.get("url") or item.get("urlDefault")
                           or item.get("url_hd") or item.get("image_url"))
                else:
                    continue
                if url:
                    images.append(_upgrade_xhs_hd_url(str(url)))
        # 旧格式单图兼容（真实格式已命中时不覆盖顺序）
        for key in ("image_url", "no_watermark_url", "imageUrl"):
            url = data.get(key)
            if url and str(url) not in images:
                images.append(str(url))
        video_url = data.get("video_url") or data.get("videoUrl")
        cover_url = data.get("cover_url") or data.get("coverUrl")
        return images, (str(video_url) if video_url else None), (str(cover_url) if cover_url else None)

    @staticmethod
    def _normalize_index(value) -> int:
        try:
            idx = int(value)
        except (TypeError, ValueError):
            idx = 0
        return max(0, idx)

    @staticmethod
    def _select_resource(images: list[str], video_url: str | None,
                         cover_url: str | None, image_index: int) -> _Resource:
        """选图：图集按 image_index（越界回退第 0 张），否则 video_url / cover_url。"""
        if images:
            idx = image_index if image_index < len(images) else 0
            return _Resource(images[idx], "image", idx, len(images), cover_url)
        if video_url:
            return _Resource(video_url, "video", 0, 0, cover_url)
        if cover_url:
            return _Resource(cover_url, "cover", 0, 0, cover_url)
        return _Resource(None, "none", image_index, 0, cover_url)

    @staticmethod
    def _platform(source_url: str | None, data: dict) -> str:
        explicit = data.get("source_platform") or data.get("platform")
        if explicit:
            return str(explicit)
        s = (source_url or "").lower()
        try:
            host = (urlparse(s).hostname or "").lower()
        except Exception:
            host = ""
        for key, name in _PLATFORM_HINTS:
            if key in host or key in s:
                return name
        return "unknown"

    # ---------- 主流程 ----------
    def execute(self, ctx: ProcessContext) -> EngineOutcome:
        if requests is None:
            raise ParseFailedError(
                "源头解析依赖 requests 未安装",
                kind="engine_unavailable",
                hint="pip install requests 后重启服务；或用普通图片输入走引擎B/OpenCV。",
            )
        if not ctx.source_url:
            raise ParseFailedError(
                "引擎A需要分享链接（source_url），当前输入为空",
                kind="invalid_input", stage="validate", retryable=False,
                platform="unknown", hint="提供自有内容的平台分享链接，或改上传图片走其他引擎。",
            )
        # 请求前校验 + 平台识别（问题 A/B）：异常输入不打到解析服务。
        ref = validate_source_url(ctx.source_url)
        if not self.available:
            raise ParseFailedError(
                "源头解析服务地址未配置",
                kind="service_unreachable",
                hint="设置 PARSE_SERVICE_URL 指向 parse-video-py（如 http://127.0.0.1:8001）。",
            )

        t0 = time.perf_counter()
        headers = self._auth_headers()
        try:
            resp = requests.get(
                self._parse_endpoint(),
                params={"url": ref.url},
                headers=headers,
                timeout=self.timeout,
            )
        except Exception as e:
            raise ParseFailedError(
                f"源头解析服务不可达：{e}",
                cause=e, kind="service_unreachable",
                stage="request", retryable=True, platform=ref.platform, host=ref.host,
                hint=("确认 parse-video-py 已启动（uvicorn main:app --reload，默认 8000）；"
                      "本服务默认探测 8001，请用 PARSE_SERVICE_URL 指向正确地址。"),
            )
        if getattr(resp, "status_code", 200) != 200:
            raise ParseFailedError(
                f"解析服务返回 HTTP {resp.status_code}",
                kind="service_unreachable", stage="request", retryable=True,
                platform=ref.platform, host=ref.host,
                hint="检查服务地址与 Basic Auth 配置；parse-video-py 正常应返回 HTTP 200。",
            )
        try:
            payload = resp.json()
        except Exception as e:
            raise ParseFailedError(
                "解析服务返回非 JSON 内容", cause=e, kind="parse_failed",
                stage="parse", retryable=True, platform=ref.platform, host=ref.host,
                hint="确认请求的是 /video/share/url/parse 且未返回登录页/反爬页面。",
            )

        data = self._unwrap(payload)
        images, video_url, cover_url = self._extract_urls(data)
        image_index = self._normalize_index(getattr(ctx, "image_index", 0))
        resource = self._select_resource(images, video_url, cover_url, image_index)
        if not resource.url:
            raise ParseFailedError(
                "解析结果中无图片地址（既无 images[].url 也无 video_url/cover_url）",
                kind="no_image_url", stage="parse", retryable=False,
                platform=ref.platform, host=ref.host,
                hint="确认链接是图文或视频笔记且平台受支持；仅处理自有或已授权内容。",
            )

        # 视频笔记优先用 cover_url 静态封面，否则尝试取视频首帧。
        target = resource.url
        if resource.kind == "video" and resource.cover_url:
            target = resource.cover_url
        # 安全：解析服务返回的地址是外部数据，下载前校验防 SSRF（正常 CDN 不受影响）
        validate_resource_url(target)
        try:
            # 禁止 requests 自动跟随重定向：302 跳内网是常见 SSRF 绕过。
            # 正常 CDN 单跳重定向仍支持，但每跳都先校验目标地址。
            img_resp = requests.get(target, timeout=self.timeout, allow_redirects=False)
            if getattr(img_resp, "status_code", 200) in (301, 302, 303, 307, 308):
                location = img_resp.headers.get("Location") if getattr(img_resp, "headers", None) else None
                if not location:
                    raise RuntimeError("重定向缺少 Location 头")
                from urllib.parse import urljoin
                next_url = urljoin(target, location)
                validate_resource_url(next_url)  # 跳转目标同样校验，拒绝内网
                img_resp = requests.get(next_url, timeout=self.timeout, allow_redirects=False)
                if getattr(img_resp, "status_code", 200) in (301, 302, 303, 307, 308):
                    raise RuntimeError("图片地址多次重定向，已拒绝")
            if getattr(img_resp, "status_code", 200) != 200:
                raise RuntimeError(f"图片下载返回 HTTP {img_resp.status_code}")
            if resource.kind == "video" and not resource.cover_url:
                frame = _video_first_frame(img_resp.content)
                if frame is None:
                    raise RuntimeError("视频无封面且无法解码首帧")
                image = frame
            else:
                image = Image.open(BytesIO(img_resp.content)).convert("RGB")
        except ParseFailedError:
            raise  # 安全校验（如重定向跳内网）的错误直接透传，不被通用异常吞掉
        except Exception as e:
            raise ParseFailedError(
                f"图片下载或解码失败：{e}", cause=e, kind="image_download_failed",
                stage="download", retryable=True, platform=ref.platform, host=ref.host,
                hint="图片地址可能已过期或网络受限；稍后重试，或改用图片输入走引擎B。",
            )

        author = data.get("author")
        if not isinstance(author, (dict, str)):
            author = author if author is None else str(author)
        meta = {
            "source_url": ref.url,
            "image_url": resource.url,
            "resource_kind": resource.kind,
            "title": data.get("title") or "",
            "author": author,
            "selected_index": resource.selected_index,
            "total_images": resource.total_images,
            # 优先用链接校验阶段识别的平台（稳定），服务显式返回时以其为准
            "source_platform": (data.get("source_platform") or data.get("platform")
                                or (ref.platform if ref.platform != "unknown"
                                    else self._platform(ctx.source_url, data))),
            "source_host": ref.host,
            "note": _COMPLIANCE_NOTE,
        }
        if images and image_index >= len(images):
            meta["index_clamped"] = True  # 选择的图集序号越界，已回退第 0 张

        return EngineOutcome(
            image=image,
            engine=self.name,
            lossless=True,  # 源头取原图，画质零损失
            elapsed_ms=round((time.perf_counter() - t0) * 1000, 1),
            meta=meta,
        )
