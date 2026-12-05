"""电脑上调试手机版网页层用的小服务器（不需要安卓设备）。

    .venv\\Scripts\\python.exe android\\devserver.py [起始端口，默认 8391]

浏览器打开 http://127.0.0.1:8391/ ，开发者工具里切到手机尺寸（约 390×844）。
它做的事和原生外壳一样：提供静态文件 + /proxy（只放行写死的行情 / AI 接口域名，新浪请求补 Referer，
GBK 结果转成 UTF-8 再交给网页）。注意这里的转发是 Python 写的另一份：要验证安装包里那份转发逻辑
（Fetcher.java）和原生桥那条路，用 test_java.bat（test\\ShellSim.java）。
想测「接口挂了页面上怎么说」：curl "http://127.0.0.1:8391/__fail?kline=404" 让 /proxy 对 K 线一律回 404（在服务器这头拦，
刷新页面也还在），/__fail?off 恢复；hq / intl 同理（见 Handler._fail）。
手动启动、Ctrl+C 停止，不注册任何自启。
"""
from __future__ import annotations

import io
import json
import mimetypes
import sys
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ASSETS = HERE / "app" / "src" / "main" / "assets"
ALLOWED_HOSTS = {"hq.sinajs.cn", "stock2.finance.sina.com.cn", "api.deepseek.com"}
SINA_REFERER = "https://finance.sina.com.cn"
UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36"
MAX_BODY = 4 * 1024 * 1024
FAIL: dict[str, int] = {}  # 测试开关：/proxy 对哪类目标假装失败（kline / hq / intl → 状态码），见 Handler._fail


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """白名单只管第一个地址：上游要跳转到别处时不跟，3xx 原样交给页面（与 Fetcher 一致）"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # 只打印代理目标，别刷屏
        pass

    def _send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _text(self, status: int, msg: str) -> None:
        self._send(status, msg.encode("utf-8"), "text/plain; charset=utf-8")

    def do_GET(self) -> None:
        u = urllib.parse.urlsplit(self.path)
        if u.path == "/proxy":
            self._proxy(u.query, None)
        elif u.path == "/devkey":
            self._devkey()
        elif u.path == "/__fail":
            self._fail(u.query)
        else:
            self._asset(u.path)

    def _fail(self, query: str) -> None:
        """模拟接口出故障（在服务器这一头拦，刷新页面也还在）：测「拿不到数据时页面上怎么说」用。
        /__fail?kline=404（K 线，像 2026-12-05 新浪下线旧地址那样）  /__fail?hq=502（国内行情）  /__fail?intl=502（外盘）
        值写 0 只恢复那一类（/__fail?hq=0），/__fail?off 全部恢复"""
        q = urllib.parse.parse_qs(query, keep_blank_values=True)   # 「?off」没有等号，得留住空值才认得出
        if "off" in q:
            FAIL.clear()
        else:
            for kind in ("kline", "hq", "intl"):
                if kind in q:
                    code = int((q.get(kind) or ["404"])[0])
                    if code > 0:
                        FAIL[kind] = code
                    else:
                        FAIL.pop(kind, None)
        self._text(200, "failing: " + (", ".join(f"{k}={v}" for k, v in sorted(FAIL.items())) or "nothing"))

    def _failing(self, target: str) -> int | None:
        """这个目标此刻该不该假装失败：返回状态码，None = 正常转发"""
        if "jsonp.php" in target:
            return FAIL.get("kline")
        if "hq.sinajs.cn" in target:
            return FAIL.get("intl" if "hf_" in target else "hq")
        return None

    def _devkey(self) -> None:
        """只在电脑上调试用：把电脑版 config.json 里已配置的 DeepSeek Key 交给页面，省得手敲。
        这段逻辑只存在于 devserver.py，安装包（MainActivity）里没有对应的路径。"""
        try:
            cfg = json.loads((HERE.parent / "config.json").read_text(encoding="utf-8"))
            key = (cfg.get("api_keys") or {}).get("deepseek") or ""
        except Exception:
            key = ""
        self._send(200, json.dumps({"key": key}).encode("utf-8"), "application/json; charset=utf-8")

    def do_POST(self) -> None:
        u = urllib.parse.urlsplit(self.path)
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b""
        if u.path == "/proxy":
            self._proxy(u.query, raw)
        else:
            self._text(405, "method not allowed")

    # ---- 静态文件
    def _asset(self, path: str) -> None:
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (ASSETS / rel).resolve()
        if ASSETS.resolve() not in target.parents:
            return self._text(404, "not found")
        if not target.is_file():
            return self._text(404, "not found: " + rel)
        ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/json":
            ctype += "; charset=utf-8"
        self._send(200, target.read_bytes(), ctype)

    # ---- 与 Fetcher.run 同样的白名单转发
    def _proxy(self, query: str, raw: bytes | None) -> None:
        q = urllib.parse.parse_qs(query)
        target = (q.get("u") or [""])[0]
        method = (q.get("m") or ["GET"])[0].upper()
        enc = (q.get("enc") or ["utf-8"])[0]
        headers: dict = {}
        body = None
        if method == "POST":
            try:                                   # 电脑上的回退路径：请求体装在 POST 正文里
                p = json.loads(json.loads((raw or b"").decode("utf-8")).get("payload") or "{}")
                headers = p.get("headers") or {}
                body = p.get("body")
            except Exception:
                return self._text(400, "bad payload")
        parts = urllib.parse.urlsplit(target)
        # 只放行写死的三个域名（https、默认端口），别的地址一律拒绝
        if parts.scheme != "https" or parts.hostname not in ALLOWED_HOSTS or parts.port not in (None, 443):
            return self._text(403, "blocked host")
        if method == "POST" and not (parts.hostname == "api.deepseek.com" and parts.path == "/chat/completions"):
            return self._text(403, "blocked endpoint")
        fake = self._failing(target)
        if fake is not None:
            print(f"[proxy] FAKE {fake} {parts.hostname}{parts.path}", flush=True)
            return self._text(fake, "File not found." if fake == 404 else "upstream error: UnknownHostException")
        req = urllib.request.Request(target, data=body.encode("utf-8") if body is not None else None, method=method)
        if parts.hostname.endswith("sinajs.cn") or parts.hostname.endswith("sina.com.cn"):
            req.add_header("Referer", SINA_REFERER)
        req.add_header("User-Agent", UA)
        for k, v in headers.items():
            req.add_header(k, str(v))
        try:
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=90) as r:
                status, data = r.status, r.read(MAX_BODY)
        except urllib.error.HTTPError as e:
            status, data = e.code, e.read(MAX_BODY)
        except Exception as e:  # 网络不通等
            return self._text(502, "upstream error: " + type(e).__name__)
        text = data.decode("gbk" if enc == "gbk" else "utf-8", errors="replace")
        print(f"[proxy] {status} {method} {parts.hostname}{parts.path}", flush=True)
        self._send(status, text.encode("utf-8"), "text/plain; charset=utf-8")


def main() -> int:
    if hasattr(sys.stdout, "buffer"):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    start = int(sys.argv[1]) if len(sys.argv) > 1 else 8391
    for port in range(start, start + 20):  # Windows 有保留端口段，被占就往后试
        try:
            srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
            break
        except OSError:
            continue
    else:
        print("没有可用端口")
        return 1
    print(f"散户之盾 网页层调试：http://127.0.0.1:{port}/   （Ctrl+C 停止）", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
