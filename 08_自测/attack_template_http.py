# -*- coding: utf-8 -*-
"""红队：通过真实 HTTP(TestClient) 打 add_template，验证类型异常是否被 Pydantic 拦截 + 注册数量累积 DoS。"""
import sys, io
sys.path.insert(0, r"D:/去水印/05_后端引擎")
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import api_v2

app=FastAPI(); app.include_router(api_v2.router)
client=TestClient(app)

def post(**data):
    r=client.post("/api/v2/templates", data=data)
    body=r.json() if r.headers.get("content-type","").startswith("application/json") else r.text
    return r.status_code, str(body)[:90]

print("="*80)
print("[测试A] HTTP 层：类型/表示法绕过是否被 Pydantic 拦（看是否 500 崩溃）")
print("="*80)
CASES=[
 ("boundary-4096",       dict(template_id="t",label="L",width=4096,height=4096)),
 ("4097",                dict(template_id="t",label="L",width=4097,height=10)),
 ("negative",            dict(template_id="t",label="L",width=-1,height=10)),
 ("float-string",        dict(template_id="t",label="L",width="4096.5",height=10)),
 ("sci-notation",        dict(template_id="t",label="L",width="4e3",height=10)),
 ("bool-string",         dict(template_id="t",label="L",width="true",height=10)),
 ("huge-alpha",          dict(template_id="t",label="L",width=10,height=10,alpha="1e300")),
 ("alpha-nan",           dict(template_id="t",label="L",width=10,height=10,alpha="nan")),
 ("alpha-inf",           dict(template_id="t",label="L",width=10,height=10,alpha="inf")),
 ("alpha-huge-finite",   dict(template_id="t",label="L",width=10,height=10,alpha="99999999")),
]
for name,data in CASES:
    code,body=post(**data)
    flag = " <== 500 崩溃!" if code==500 else ""
    print(f"  {name:20s} -> HTTP {code} {body}{flag}")

print()
print("="*80)
print("[测试B] HTTP 层：注册数量累积 DoS（每个 4096x4096≈64MB，registry 无数量上限）")
print("="*80)
reg=api_v2.default_registry
before=len(reg.list())
# 真实分配，注册 5 个不同 id 的满上限模板
for i in range(5):
    code,body=post(template_id=f"attack_big_{i}",label="L",width=4096,height=4096)
after=len(reg.list())
print(f"  注册 5 个 4096x4096：HTTP 全 ok? registry {before} -> {after}")
print(f"  理论内存占用 ≈ 5 × 64MB = 320MB；接口无模板总数/总内存上限")
for i in range(5):
    reg.unregister(f"attack_big_{i}")
