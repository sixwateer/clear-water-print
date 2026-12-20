# -*- coding: utf-8 -*-
"""红队：模板 4096 上限绕过尝试（边界/类型/科学计数/负/超大 alpha/注册数量累积 DoS）。只读，不改产品代码。"""
import sys, json, tracemalloc
from unittest import mock
sys.path.insert(0, r"D:/去水印/05_后端引擎")
import api_v2

def call(**kw):
    base=dict(template_id="t",label="L",width=100,height=30,foreground="255,255,255",
              alpha=0.5,anchor="bottom_right",margin_x=24,margin_y=24)
    base.update(kw)
    try:
        r=api_v2.add_template(**base)
        if hasattr(r,"status_code"): return f"HTTP {r.status_code} {json.loads(r.body).get('error','')[:60]}"
        return f"OK {r}"
    except Exception as e:
        return f"EXC {type(e).__name__}: {str(e)[:70]}"

print("="*80)
print("[测试A] 尺寸边界 / 类型 / 表示法")
print("="*80)
CASES = [
 ("boundary-4096x4096",  dict(width=4096,height=4096)),
 ("4097-single-side",    dict(width=4097,height=1)),
 ("4096x4097-area",      dict(width=4096,height=4097)),
 ("exact-area-equal",    dict(width=2048,height=8192)),  # 面积=16,777,216 但单边>4096
 ("negative-width",      dict(width=-1,height=10)),
 ("zero-width",          dict(width=0,height=10)),
 ("float-4096.5",        dict(width=4096.5,height=10)),
 ("float-4096.0",        dict(width=4096.0,height=10)),
 ("sci-notation-str",    dict(width="4e3",height=10)),
 ("huge-alpha",          dict(alpha=1e300)),
 ("alpha-nan",           dict(alpha=float("nan"))),
 ("alpha-neg",           dict(alpha=-0.1)),
 ("bool-width",          dict(width=True,height=True)),
 ("huge-int",            dict(width=10**30,height=10**30)),
 ("foreground-huge",     dict(foreground="999999999,0,0")),
 ("foreground-float",    dict(foreground="1.5,2,3")),
]
for name,kw in CASES:
    print(f"  {name:22s} -> {call(**kw)}")

print()
print("="*80)
print("[测试B] 注册数量累积 DoS：单模板≤4096 合法，但 registry 无数量上限")
print("="*80)
# 用 mock 阻止真实 64MB 分配，只观察 registry 是否无限累积 + 触发 np.full 的尺寸
registry = api_v2.default_registry
before = len(registry.list())
with mock.patch("api_v2.make_solid_text_template", side_effect=lambda *a, **k: mock.MagicMock(
        id=a[0], label=a[1], alpha=mock.MagicMock(shape=(4096,4096)))):
    for i in range(5):
        api_v2.add_template(template_id=f"big_{i}", label="L", width=4096, height=4096)
after = len(registry.list())
print(f"  连续注册 5 个 4096×4096 模板：registry 数量 {before} -> {after}")
print(f"  每个模板 np.full((4096,4096),dtype=float32) ≈ 64MB；5 个≈320MB，N 个无上限 -> 内存耗尽风险")
# 清理
for i in range(5):
    registry.unregister(f"big_{i}")

# 真实测量一次 4096x4096 分配
tracemalloc.start()
r = api_v2.add_template(template_id="real_big",label="L",width=4096,height=4096)
cur,peak=tracemalloc.get_traced_memory()
tracemalloc.stop()
print(f"  真实注册一个 4096×4096：tracemalloc 峰值 {peak/1024/1024:.1f} MB (结果={r if isinstance(r,dict) else r.status_code})")
registry.unregister("real_big")
