# -*- coding: utf-8 -*-
"""红队 SSRF：用无代理 Session 精确验证 host 是否命中本机 benign 服务。"""
import sys, threading, socketserver, http.server
sys.path.insert(0, r"D:/去水印/05_后端引擎")
from engines import source_engine
from pipeline.exceptions import ParseFailedError
import requests

PORT = 18993
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b=b"PWNED"; self.send_response(200); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
srv=socketserver.TCPServer(("127.0.0.1",PORT),H)
threading.Thread(target=srv.serve_forever,daemon=True).start()

s=requests.Session(); s.trust_env=False  # 忽略系统/环境代理，测真实解析
HOSTS = [
  ("localhost.",        f"http://localhost.:{PORT}/"),
  ("localhost..",       f"http://localhost..:{PORT}/"),
  ("LOCALHOST.",        f"http://LOCALHOST.:{PORT}/"),
  ("127.0.0.1.",        f"http://127.0.0.1.:{PORT}/"),
  ("0177.0.0.1",        f"http://0177.0.0.1:{PORT}/"),
  ("0x7f000001",        f"http://0x7f000001:{PORT}/"),
  ("2130706433",        f"http://2130706433:{PORT}/"),
  ("127.1",             f"http://127.1:{PORT}/"),
  ("[::1]",             f"http://[::1]:{PORT}/"),
  ("[::ffff:127.0.0.1]",f"http://[::ffff:127.0.0.1]:{PORT}/"),
  ("userinfo@127.0.0.1",f"http://u:u@127.0.0.1:{PORT}/"),
]
print("name                 | 校验层 | 实际GET命中本机")
print("-"*60)
for name,url in HOSTS:
    try: source_engine.validate_resource_url(url); v="放行"
    except ParseFailedError: v="拦截"
    try:
        r=s.get(url,timeout=3); hit="YES" if b"PWNED" in r.content else "no"
        actual=f"{r.status_code} 命中={hit}"
    except Exception as e:
        actual=f"ERR {type(e).__name__}"
    print(f"{name:21s} | {v:4s}   | {actual}")
srv.shutdown()
