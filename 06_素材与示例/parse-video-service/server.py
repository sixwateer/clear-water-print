"""精简版源头解析服务（基于 fluidcat/parse-video-py 的 redbook.py 契约，MIT 许可）。

只保留本项目需要的：小红书图文/视频分享链接 → 无水印原图地址。
契约与原项目一致：GET /video/share/url/parse?url=<分享链接>
  → {"code":200,"msg":"解析成功","data":{images:[{url:...}],video_url:...,cover_url:...,title,author}}
  → 失败 HTTP 仍 200，但 {"code":500,"msg":"..."}

改造点（结合本项目"零额外依赖、纯本地"定位）：
- 用标准库 urllib 替代 httpx（避免装新依赖）。
- 固定 User-Agent 替代 fake-useragent。
- 只保留小红书解析器（本项目素材全是小红书笔记）；其他平台返回明确"暂不支持"。

启动：py -3 server.py        （监听 127.0.0.1:8001）
"""
import json
import os
import re
import urllib.request
from dataclasses import dataclass, field
from typing import List

# 第三方解析 API 配置（可选）：小红书 2026 年强制登录，匿名本地解析常失败。
# 配置 YUNTTS_API_KEY 后，本地解析失败会自动回退到云音工坊（免登录、需 API key）。
# 两种方式配置：①环境变量 YUNTTS_API_KEY ②本目录 .env 文件（已 gitignore，不进版本库）
def _load_env_file():
    env_path = os.path.join(os.path.dirname(__file__), ".env")
    if not os.path.exists(env_path):
        return
    try:
        with open(env_path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k, v = k.strip(), v.strip().strip('"').strip("'")
                if k and v and k not in os.environ:
                    os.environ[k] = v
    except Exception:
        pass


_load_env_file()
YUNTTS_API_KEY = os.getenv("YUNTTS_API_KEY", "").strip()
YUNTTS_URL = "https://www.yuntts.com/api/v1/xiaohongshu"

import uvicorn
import yaml
from fastapi import FastAPI

app = FastAPI()

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")


@dataclass
class ImgInfo:
    url: str = ""
    live_photo_url: str = ""


@dataclass
class VideoAuthor:
    uid: str = ""
    name: str = ""
    avatar: str = ""


@dataclass
class VideoInfo:
    video_url: str = ""
    cover_url: str = ""
    title: str = ""
    music_url: str = ""
    images: List[ImgInfo] = field(default_factory=list)
    author: VideoAuthor = field(default_factory=VideoAuthor)


def _fetch(url: str, timeout: float = 15.0) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
    # 小红书页面 utf-8
    for enc in ("utf-8", "gbk"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "ignore")


def parse_redbook(share_url: str) -> VideoInfo:
    """小红书分享链接解析（逻辑对齐 parse-video-py/parser/redbook.py）。"""
    html = _fetch(share_url)
    m = re.search(r"window\.__INITIAL_STATE__\s*=\s*(.*?)</script>", html, re.DOTALL)
    if not m or not m.group(1):
        raise ValueError("parse video json info from html fail")
    data = yaml.safe_load(m.group(1))
    note_id = data["note"]["currentNoteId"]
    if note_id == "undefined":
        raise ValueError("parse fail: note id in response is undefined (链接可能过期)")
    note = data["note"]["noteDetailMap"][note_id]["note"]

    # 视频地址
    h264 = note.get("video", {}).get("media", {}).get("stream", {}).get("h264", [])
    video_url = h264[0].get("masterUrl", "") if h264 else ""

    images = []
    image_list = note.get("imageList", [])
    if not video_url and image_list:
        for item in image_list:
            url_default = item.get("urlDefault", "")
            if not url_default:
                continue
            image_id = url_default.split("/")[-1].split("!")[0]
            spectrum = "spectrum/" if "spectrum" in url_default else ""
            new_url = ("https://ci.xiaohongshu.com/notes_pre_post/"
                       + spectrum + image_id + "?imageView2/format/jpg")
            img = ImgInfo(url=new_url)
            # 原地址不含 notes_pre_post 时不支持域名替换，用原地址
            if "notes_pre_post" not in url_default:
                img.url = url_default
            images.append(img)

    user = note.get("user", {})
    return VideoInfo(
        video_url=video_url,
        cover_url=image_list[0].get("urlDefault", "") if image_list else "",
        title=note.get("title", ""),
        images=images,
        author=VideoAuthor(uid=user.get("userId", ""), name=user.get("nickname", ""),
                           avatar=user.get("avatar", "")),
    )


def _call_yuntts(clean_url: str) -> dict:
    """调用云音工坊第三方解析 API（免登录），把返回转成我们的 data 结构。"""
    if not YUNTTS_API_KEY:
        raise ValueError("未配置 YUNTTS_API_KEY（本地匿名解析失败，需第三方 API 兜底）")
    body = json.dumps({"url": clean_url}).encode("utf-8")
    req = urllib.request.Request(
        YUNTTS_URL, data=body,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {YUNTTS_API_KEY}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if payload.get("code") != 200:
        raise ValueError(f"第三方解析失败：{payload.get('message') or payload.get('msg') or payload.get('code')}")
    d = payload.get("data", {}).get("data", {})  # 云音工坊 data.data
    images = []
    for item in d.get("images", []):
        url = item.get("url") or item.get("urlDefault") or ""
        if url:
            images.append({"url": url, "live_photo_url": item.get("livePhoto", "")})
    author = d.get("author", {})
    return {
        "video_url": d.get("url", "") if d.get("type") == "0" else "",
        "cover_url": d.get("cover", ""),
        "title": d.get("title", ""),
        "images": images,
        "author": {"uid": author.get("uid", ""), "name": author.get("name", ""),
                   "avatar": author.get("avatar", "")},
        "source": "yuntts",
    }


@app.get("/")
def health():
    return {"status": "ok", "service": "parse-video-lite", "support": ["xiaohongshu"],
            "third_party": "yuntts" if YUNTTS_API_KEY else "not-configured"}


@app.get("/video/share/url/parse")
async def share_url_parse(url: str):
    """契约与原项目一致：成功 code=200，失败 HTTP 200 但 code=500。

    策略：先本地匿名解析（零成本）→ 失败则回退第三方 API（需 YUNTTS_API_KEY）。
    """
    try:
        url_reg = re.compile(r"http[s]?://[\w.-]+[\w/-]*[\w.-]*\??[\w=&:\-%+]*[/]*")
        found = url_reg.search(url)
        if not found:
            raise ValueError("分享链接格式非法")
        clean_url = found.group()
        if "xiaohongshu.com" not in clean_url and "xhslink.com" not in clean_url:
            raise ValueError("暂不支持该平台，当前仅支持小红书（xiaohongshu.com / xhslink.com）")
    except Exception as e:
        return {"code": 500, "msg": f"{type(e).__name__}: {e}"}

    # 1) 本地解析（零成本）
    try:
        info = parse_redbook(clean_url)
        return {"code": 200, "msg": "解析成功（本地）",
                "data": json.loads(json.dumps(info, default=lambda o: o.__dict__))}
    except Exception as local_err:
        local_msg = f"{type(local_err).__name__}: {local_err}"
    # 2) 第三方 API 回退（小红书强制登录时本地必失败）
    try:
        data = _call_yuntts(clean_url)
        return {"code": 200, "msg": "解析成功（第三方API）", "data": data}
    except Exception as api_err:
        return {"code": 500, "msg": f"本地解析失败（{local_msg}）；第三方回退失败（{type(api_err).__name__}: {api_err}）"}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8001)
