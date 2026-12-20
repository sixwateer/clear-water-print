# -*- coding: utf-8 -*-
"""红队：更多 DNS/编码 变形绕过 validate_resource_url 的探测。"""
import sys, threading, socketserver, http.server
sys.path.insert(0, r"D:/去水印/05_后端引擎")
from engines import source_engine
from pipeline.exceptions import ParseFailedError
import requests
PORT=18996
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b=b"PWNED"; self.send_response(200); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
srv=socketserver.TCPServer(("127.0.0.1",PORT),H)
threading.Thread(target=srv.serve_forever,daemon=True).start()
s=requests.Session(); s.trust_env=False

VARIANTS=[
 ("localhost.",       f"http://localhost.:{PORT}/"),
 ("LOCALHOST.",       f"http://LOCALHOST.:{PORT}/"),
 ("localhosT.",       f"http://localhosT.:{PORT}/"),
 ("localhost%2e",     f"http://localhost%2e:{PORT}/"),
 ("0x7f.0.0.1",       f"http://0x7f.0.0.1:{PORT}/"),
 ("127.0.0.1%2e",     f"http://127.0.0.1%2e:{PORT}/"),
 ("[::ffff:127.0.0.1].", f"http://[::ffff:127.0.0.1].:{PORT}/"),
 ("①27.0.0.1", f"http://\u0031\u0032\u0037.0.0.1:{PORT}/"),
]
print("variant              | 校验 | 实际命中本机")
print("-"*52)
for name,url in VARIANTS:
    try: source_engine.validate_resource_url(url); v="放行"
    except ParseFailedError: v="拦截"
    try:
        r=s.get(url,timeout=3); a=f"{r.status_code} 命中={'YES' if b'PWNED' in r.content else 'no'}"
    except Exception as e: a=f"ERR {type(e).__name__}"
    print(f"{name:20s} | {v:4s} | {a}")
srv.shutdown()
