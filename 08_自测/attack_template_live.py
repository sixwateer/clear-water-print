# -*- coding: utf-8 -*-
"""红队：对真实运行中的 API 打 add_template（真实 HTTP/Form/Pydantic 路径）。"""
import requests
BASE="http://127.0.0.1:18995"

def post(**data):
    r=requests.post(BASE+"/api/v2/templates",data=data,timeout=10)
    return r.status_code, r.text[:120]

print("="*82)
print("[测试A] HTTP/Form 层：类型/表示法绕过是否被拦（重点看 500 崩溃 vs Pydantic 422）")
print("="*82)
CASES=[
 ("boundary-4096",     dict(template_id="t",label="L",width=4096,height=4096)),
 ("4097",              dict(template_id="t",label="L",width=4097,height=10)),
 ("negative",          dict(template_id="t",label="L",width=-1,height=10)),
 ("float-string",      dict(template_id="t",label="L",width="4096.5",height=10)),
 ("sci-notation",      dict(template_id="t",label="L",width="4e3",height=10)),
 ("bool-string",       dict(template_id="t",label="L",width="true",height=10)),
 ("plus-sign",         dict(template_id="t",label="L",width="+4097",height=10)),
 ("leading-zero",      dict(template_id="t",label="L",width="0004097",height=10)),
 ("huge-alpha",        dict(template_id="t",label="L",width=10,height=10,alpha="1e300")),
 ("alpha-nan",         dict(template_id="t",label="L",width=10,height=10,alpha="nan")),
 ("alpha-inf",         dict(template_id="t",label="L",width=10,height=10,alpha="inf")),
 ("alpha-neg-inf",     dict(template_id="t",label="L",width=10,height=10,alpha="-inf")),
 ("alpha-huge-finite", dict(template_id="t",label="L",width=10,height=10,alpha="99999999")),
]
crashes=[]
for name,data in CASES:
    code,body=post(**data)
    flag=" <== 500 崩溃!" if code==500 else ""
    if code==500: crashes.append(name)
    print(f"  {name:20s} -> HTTP {code} {body}{flag}")
print(f"  500 崩溃数: {len(crashes)} {crashes}")

print()
print("="*82)
print("[测试B] 注册数量累积 DoS（每个 4096x4096≈64MB，registry 无数量上限）")
print("="*82)
# 先查当前数量
r=requests.get(BASE+"/api/v2/templates",timeout=5); before=len(r.json().get("templates",[]))
for i in range(6):
    code,body=post(template_id=f"atk_big_{i}",label="L",width=4096,height=4096)
r=requests.get(BASE+"/api/v2/templates",timeout=5); after=len(r.json().get("templates",[]))
print(f"  连续注册 6 个 4096x4096：registry 模板数 {before} -> {after}")
print(f"  每个 alpha=np.full((4096,4096),float32)≈64MB；6 个≈384MB；无上限 -> 反复注册不同 id 可打爆内存")
# 清理（服务端无删除接口，仅说明）
print("  注：/templates 无删除接口，注册后常驻，不可回收")
