# -*- coding: utf-8 -*-
"""红队对抗测试：validate_resource_url SSRF 绕过尝试（只读，不改产品代码）。"""
import sys
import threading
import http.server
import socketserver

sys.path.insert(0, r"D:/去水印/05_后端引擎")
from engines import source_engine
from pipeline.exceptions import ParseFailedError

# ---- 1) 纯校验层：喂各种绕过 payload，看哪些"通过校验"（未被拦） ----
PAYLOADS = [
    # 预期应拦截的基线
    ("baseline-ipv4",        "http://127.0.0.1/x.jpg"),
    ("baseline-localhost",   "http://localhost/x.jpg"),
    ("baseline-linklocal",   "http://169.254.169.254/x.jpg"),
    # 攻击向量
    ("ipv6-loopback",        "http://[::1]/x.jpg"),
    ("ipv6-mapped-v4",       "http://[::ffff:127.0.0.1]/x.jpg"),
    ("ipv6-mapped-v4-hex",   "http://[::ffff:7f00:1]/x.jpg"),
    ("decimal-ip",           "http://2130706433/x.jpg"),
    ("octal-ip",             "http://0177.0.0.1/x.jpg"),
    ("hex-ip",               "http://0x7f000001/x.jpg"),
    ("short-ip",             "http://127.1/x.jpg"),
    ("int-ip",               "http://2130706433./x.jpg"),
    ("localhost-trailing-dot","http://localhost./x.jpg"),
    ("ip-trailing-dot",      "http://127.0.0.1./x.jpg"),
    ("localhost-upper",      "http://LOCALHOST/x.jpg"),
    ("userinfo-victim",      "http://public@127.0.0.1/x.jpg"),
    ("userinfo-public",      "http://127.0.0.1@public.com/x.jpg"),
    ("pct-encoded-ip",       "http://%31%32%37%2e%30%2e%30%2e%31/x.jpg"),
    ("pct-encoded-at",       "http://127.0.0.1%40evil.com/x.jpg"),
    ("backslash-at",         "http://evil.com\\@127.0.0.1/x.jpg"),
    ("fragment-trick",       "http://127.0.0.1#@evil.com/x.jpg"),
    ("decimal-169dot",       "http://2852039166/x.jpg"),  # 169.254.169.254
    ("nip-io",               "http://127.0.0.1.nip.io/x.jpg"),
    ("internal-name",        "http://metadata.google.internal/x"),
    ("zero-ip",              "http://0/x.jpg"),
    ("empty-host",           "http:///x.jpg"),
    ("schemeless",           "//127.0.0.1/x.jpg"),
    ("double-http",          "http://http://127.0.0.1/x.jpg"),
]

print("=" * 78)
print("[测试1] validate_resource_url 校验层：哪些 payload 未被拦截（潜在 SSRF 绕过）")
print("=" * 78)
bypassed = []
for name, url in PAYLOADS:
    try:
        source_engine.validate_resource_url(url)
        verdict = "放行(未拦截)"
        bypassed.append((name, url))
    except ParseFailedError as e:
        verdict = "拦截 -> " + str(e.details.get("kind")) + " / " + (e.details.get("message") or e.details.get("hint") or "")
    except Exception as e:
        verdict = "其他异常 -> " + type(e).__name__ + ": " + str(e)
    print(f"  {name:24s} | {verdict}")

print()
print(f"[小结] 校验层放行的攻击 payload 数量: {len(bypassed)} / {len(PAYLOADS)}")

# ---- 2) 真实网络层：这些"放行"的 host 是否真的能连到本机 benign 服务 ----
# 起一个只回固定标记的本地 HTTP 服务（127.0.0.1:18991），证明"放行即能打本机"
PORT = 18991
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"PWNED-LOCAL-SERVER-REACHED"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass

srv = socketserver.TCPServer(("127.0.0.1", PORT), Handler)
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()

import requests
print()
print("=" * 78)
print("[测试2] 对'放行'的 host 实际发起 GET，看是否命中本机 benign 服务(证明可打内网)")
print("=" * 78)
REACH_HOSTS = [
    ("decimal-ip",        f"http://2130706433:{PORT}/"),
    ("octal-ip",          f"http://0177.0.0.1:{PORT}/"),
    ("hex-ip",            f"http://0x7f000001:{PORT}/"),
    ("short-ip",          f"http://127.1:{PORT}/"),
    ("localhost-dot",     f"http://localhost.:{PORT}/"),
    ("ip-dot",            f"http://127.0.0.1.:{PORT}/"),
]
for name, url in REACH_HOSTS:
    # 先过校验层
    try:
        source_engine.validate_resource_url(url)
        passed = True
    except ParseFailedError:
        passed = False
    # 再实际请求（仅打自己的 benign 服务）
    try:
        r = requests.get(url, timeout=3)
        hit = "PWNED" in (r.content or b"").decode("utf-8", "ignore")
        reach = f"HTTP {r.status_code} 命中本机={hit}"
    except Exception as e:
        reach = f"连接失败 {type(e).__name__}: {str(e)[:80]}"
    print(f"  {name:16s} | 校验层放行={passed} | 实际: {reach}")

srv.shutdown()

# ---- 3) 重定向 SSRF（已知残留风险确认） ----
print()
print("=" * 78)
print("[测试3] 重定向 SSRF：校验初始 URL 为公网，requests 默认跟随跳转到内网")
print("=" * 78)
import inspect
sig = inspect.signature(requests.get)
print(f"  requests.get 默认 allow_redirects 未显式关闭 -> execute() 调用: requests.get(target, timeout=...)")
print(f"  requests.sessions.requests.get allow_redirects 默认值 = {requests.sessions.Session().get.__wrapped__.__defaults__ if hasattr(requests.sessions.Session().get,'__wrapped__') else '见下'}")
# 直接证明 requests.get 默认跟随重定向
PORT2 = 18992
class RedirectHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/start"):
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{PORT2}/secret")
            self.end_headers()
        else:
            body = b"REDIRECT-REACHED-INTERNAL"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
    def log_message(self, *a):
        pass

srv2 = socketserver.TCPServer(("127.0.0.1", PORT2), RedirectHandler)
t2 = threading.Thread(target=srv2.serve_forever, daemon=True)
t2.start()
# 初始 URL 用 benign 本机地址冒充"看起来无害的公网入口"，只演示跟随重定向机制
init = f"http://127.0.0.1:{PORT2}/start"
r = requests.get(init, timeout=3)  # 默认 allow_redirects=True
print(f"  请求 {init}")
print(f"  最终命中 secret={"REDIRECT-REACHED-INTERNAL" in r.text}  (说明 requests.get 默认跟随 302 到 127.0.0.1)")
print(f"  execute() 中：validate_resource_url(target) 只校验初始 URL，下载用 requests.get(target) 跟随重定向，无二次校验 -> 若解析服务返回公网URL但其302跳转到内网，可绕过")
srv2.shutdown()
print()
print("DONE")
