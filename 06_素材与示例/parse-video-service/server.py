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
import re
import urllib.request
from dataclasses import dataclass, field
from typing import List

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


@app.get("/")
def health():
    return {"status": "ok", "service": "parse-video-lite", "support": ["xiaohongshu"]}


@app.get("/video/share/url/parse")
async def share_url_parse(url: str):
    """契约与原项目一致：成功 code=200，失败 HTTP 200 但 code=500。"""
    try:
        url_reg = re.compile(r"http[s]?://[\w.-]+[\w/-]*[\w.-]*\??[\w=&:\-%+]*[/]*")
        found = url_reg.search(url)
        if not found:
            raise ValueError("分享链接格式非法")
        clean_url = found.group()
        if "xiaohongshu.com" not in clean_url and "xhslink.com" not in clean_url:
            raise ValueError("暂不支持该平台，当前仅支持小红书（xiaohongshu.com / xhslink.com）")
        info = parse_redbook(clean_url)
        return {"code": 200, "msg": "解析成功", "data": json.loads(json.dumps(info, default=lambda o: o.__dict__))}
    except Exception as e:
        return {"code": 500, "msg": f"{type(e).__name__}: {e}"}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8001)
