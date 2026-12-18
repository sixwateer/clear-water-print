#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""建立测试素材库 + 固化权威基线（只读取源文件，绝不改写）。

按用户给定页序把 13 张线性代数手写笔记复制为 page01..page13.jpg，
参考对比图单独归档。生成 MANIFEST.json（尺寸/MD5/SHA256/字节数）作为
不可覆盖基线：一旦落盘，后续所有去水印测试都拿基线哈希校验源图未被改动。

用法：
  py -3 tools/setup_material_library.py <源目录> [--lib <素材库目录>] [--ref <参考图>]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import time
from pathlib import Path

from PIL import Image

# 用户给定顺序（image#1..13）
PAGE_ORDER = [
    "f5b2cc1db2872fb0556164b809aace71.jpg",
    "0f70984baf8fcb8327eccee0e799d72a.jpg",
    "3196124f54670e396f04ffcbf7fec6cc.jpg",
    "7d88b230be3bcf1d7812d250daa6cafb.jpg",
    "39ed2f349ef9eb9dbd8ed01808633063.jpg",
    "ed34aaae6723c37d534c051766f08090.jpg",
    "6b556fd1127dadceb6ec67bdc734b582.jpg",
    "eeb73ea6787ba5bff3d134059e0176b8.jpg",
    "44c3b7459c6aab95a799884be7ce2773.jpg",
    "575345696f7e866d41978c9d8fc04c38.jpg",
    "671aee73eeeee6bf5288aed5601a0996.jpg",
    "e860cab625d1eef783967054f3b74a7b.jpg",
    "4e8e7e0793f2b87c44fa17bdbc126645.jpg",
]


def digest(p: Path) -> dict:
    b = p.read_bytes()
    with Image.open(p) as im:
        w, h = im.size
        mode = im.mode
    return {
        "bytes": len(b),
        "md5": hashlib.md5(b).hexdigest(),
        "sha256": hashlib.sha256(b).hexdigest(),
        "size": [w, h],
        "mode": mode,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src", help="微信临时素材源目录")
    ap.add_argument("--lib", default=None, help="素材库目标目录")
    ap.add_argument("--ref", default=None, help="参考对比图路径")
    args = ap.parse_args()

    src = Path(args.src)
    ROOT = Path(__file__).resolve().parents[2]
    lib = Path(args.lib) if args.lib else ROOT / "06_素材与示例" / "测试输入" / "线性代数笔记_13页"
    lib.mkdir(parents=True, exist_ok=True)

    missing = [f for f in PAGE_ORDER if not (src / f).exists()]
    if missing:
        raise SystemExit(f"源文件缺失: {missing}")

    entries = []
    for i, name in enumerate(PAGE_ORDER, 1):
        s = src / name
        dst = lib / f"page{i:02d}.jpg"
        # 幂等：内容一致则不覆盖
        if not dst.exists() or digest(dst)["sha256"] != digest(s)["sha256"]:
            shutil.copy2(s, dst)
        d = digest(s)
        entries.append({
            "page": i,
            "source_name": name,
            "lib_file": dst.name,
            **d,
        })

    ref_entry = None
    if args.ref and Path(args.ref).exists():
        ref_src = Path(args.ref)
        ref_dir = ROOT / "06_素材与示例" / "效果示例"
        ref_dir.mkdir(parents=True, exist_ok=True)
        ref_dst = ref_dir / "参考_小红书笔记_原图_前后对比.png"
        if not ref_dst.exists() or digest(ref_dst)["sha256"] != digest(ref_src)["sha256"]:
            shutil.copy2(ref_src, ref_dst)
        ref_entry = {"source": str(ref_src), "lib_file": str(ref_dst), **digest(ref_src)}

    manifest = {
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "purpose": "PDF 去水印测试素材库 + 权威基线（源图哈希不可改写）",
        "source_dir": str(src),
        "page_order_note": "page01..page13 按用户 image#1..13 顺序",
        "count": len(entries),
        "pages": entries,
        "reference": ref_entry,
    }
    mpath = lib / "MANIFEST.json"
    mpath.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({
        "lib": str(lib), "count": len(entries), "manifest": str(mpath),
        "sizes": [f"{e['size'][0]}x{e['size'][1]}" for e in entries],
        "reference": bool(ref_entry),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
