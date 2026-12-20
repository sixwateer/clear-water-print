# -*- coding: utf-8 -*-
"""红队：batch/pdf 与 batch/process 全失败 zip 是否真返回 422，及空包绕过尝试。"""
import sys, io, requests
sys.path.insert(0, r"D:/去水印/05_后端引擎")
from PIL import Image
import pymupdf
BASE="http://127.0.0.1:18995"

def make_pdf():
    doc=pymupdf.open(); p=doc.new_page(width=100,height=80)
    buf=io.BytesIO(); Image.new("RGB",(200,160),(255,255,255)).save(buf,format="PNG")
    p.insert_image(p.rect,stream=buf.getvalue())
    return doc.tobytes(garbage=4,deflate=True)

pdf=make_pdf()
def pdf_post(fmt):
    files={'file':('x.pdf',pdf,'application/pdf')}
    data=dict(rects='',framework='faint',strength='2',enhance='false',authorized='true',
              prefer_engine='auto',dpi='150',format=fmt,strict_box='true')
    r=requests.post(BASE+"/api/v2/batch/pdf",files=files,data=data,timeout=60)
    return r

print("="*78)
print("[测试] 全失败 PDF -> zip / pdf 应返回 422（而非空包 200）")
print("="*78)
for fmt in ["zip","pdf"]:
    r=pdf_post(fmt)
    ct=r.headers.get("content-type","")
    print(f"  format={fmt}: HTTP {r.status_code} content-type={ct} bodylen={len(r.content)}")
    body = r.text[:120] if 'json' in ct else '(binary)'
    print(f"     body={body}")

# 攻击： unauthorized 绕过（应 422）
print()
print("[测试] 未授权绕过：authorized=false 整份应 422")
files={'file':('x.pdf',pdf,'application/pdf')}
data=dict(rects='',framework='faint',authorized='false',format='zip')
r=requests.post(BASE+"/api/v2/batch/pdf",files=files,data=data,timeout=30)
print(f"  HTTP {r.status_code} {r.text[:120]}")
