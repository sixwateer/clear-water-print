#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成 13 页去水印总览拼图（缩略 before/after + 去除率标注）。"""
import json
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT.parent / "08_自测" / "linear_algebra_pdf"
report = json.loads((OUT / "PDF测试报告.json").read_text(encoding="utf-8"))
pages = report["pages"]

thumb_w, thumb_h = 200, 260
cols = 7
rows = 2
cell_w = thumb_w * 2 + 30
cell_h = thumb_h + 26
canvas = Image.new("RGB", (cols * cell_w + 20, rows * cell_h + 40), (245, 245, 245))
dr = ImageDraw.Draw(canvas)
dr.text((12, 8), "线性代数13页 PDF去水印（faint_white）｜左=原图 右=处理后", fill=(20, 20, 20))

for i, pg in enumerate(pages):
    r, c = divmod(i, cols)
    x0 = 10 + c * cell_w
    y0 = 34 + r * cell_h
    src = Image.open(OUT.parent.parent / "06_素材与示例" / "测试输入" / "线性代数笔记_13页" / f"page{pg['page']:02d}.jpg").convert("RGB")
    out = Image.open(OUT / f"page{pg['page']:02d}_去水印.png").convert("RGB")
    def thumb(im):
        w, h = im.size
        scale = min(thumb_w / w, thumb_h / h)
        return im.resize((int(w*scale), int(h*scale)), Image.LANCZOS)
    ts, to = thumb(src), thumb(out)
    canvas.paste(ts, (x0, y0 + 18))
    canvas.paste(to, (x0 + thumb_w + 10, y0 + 18))
    label = f"p{pg['page']:02d} 去除{pg['faint_removed_pct']}% 笔画保真={pg['stroke_identical']}"
    dr.text((x0, y0 + 2), label, fill=(0, 0, 0))

canvas.save(OUT / "总览_13页_before_after.png")
print("saved", OUT / "总览_13页_before_after.png", canvas.size)
