"""Run with python3 -m astral.local_ui --data-dir ... --port 8765."""
import argparse
import json
import re
import sqlite3
import time
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from . import collab
from .apps import PackageError
from .local import Local, IntentConflict

DIST = Path(__file__).resolve().parents[1] / "demo-v2/dist/local"


class Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def respond(self, data, status=200, mime="application/json"):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", str(len(data)))
        try:
            self.end_headers()
            self.wfile.write(data)
        except ConnectionError:
            # The peer closed after submission. Never start a second response.
            self.close_connection = True

    def route(self):
        host = "127.0.0.1:%d" % self.server.server_port
        if self.headers.get("Host") != host:
            raise PermissionError
        path = urlsplit(self.path).path
        app = self.server.app
        guest = re.fullmatch("/api/member/([a-f0-9]{32})", path)
        if self.command == "POST":
            if (self.headers.get("Origin") != "http://" + host
                    or self.headers.get_content_type() != "application/json" or (not guest and path != "/api/action")):
                raise PermissionError
            chat = self.headers.get("X-Astral-Chat")
            if chat is not None and chat != app.chat.chat_id:
                raise PermissionError
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 32768:
                raise ValueError
            cmd = json.loads(self.rfile.read(size).decode())
            action = str(cmd.get("action")) if isinstance(cmd, dict) else ""
            if guest:
                if action not in collab.GUEST or cmd.get("invite") != guest[1]:
                    raise PermissionError
            elif action in collab.GUEST or (action.startswith(("app_", "member_", "native_", "file_", "term_")) and not chat):
                raise PermissionError
            return self.respond(app.command(cmd))
        if guest:
            return self.respond(app.member(guest[1]))
        if re.fullmatch("/api/native/[a-zA-Z0-9_-]{1,64}", path):
            return self.respond(app.lookup(path.split("/")[-1]))
        terminal = re.fullmatch("/api/terminal/([a-zA-Z0-9_-]+)/([a-z_]+)(?:/([a-f0-9]{32}))?", path)
        if terminal:
            if not app.terminal or terminal[1] != app.chat.chat_id:
                raise PermissionError
            return self.respond(app.terminal.view(terminal[2], terminal[3]))
        space = re.fullmatch("/api/files/([a-zA-Z0-9_-]+)/([a-z_]+)", path)
        if space:
            if not app.files or space[1] != app.chat.chat_id:
                raise PermissionError
            return self.respond(app.files.view(space[2]))
        if path == "/api/state":
            return self.respond(app.state())
        if re.fullmatch("/api/inbox/[a-f0-9]{32}", path):
            return self.respond(asdict(app.inbox.read(path.split("/")[-1])))
        if path in ("/", "/local.html"):
            return self.respond((DIST / "local.html").read_bytes(), mime="text/html")
        if re.fullmatch("/assets/[A-Za-z0-9_-]+[.](js|css)", path):
            mime = "text/css" if path.endswith(".css") else "text/javascript"
            return self.respond((DIST / path[1:]).read_bytes(), mime=mime)
        self.respond({}, 404)

    def do_GET(self):
        try:
            self.route()
        except IntentConflict:
            self.respond({"error": "内容已变，请重新确认"}, 409)
        except PermissionError:
            self.respond({"error": "操作不可用，请刷新并重新核对授权或预览"}, 403)
        except PackageError as exc:
            self.respond({"error": str(exc)}, 400)
        except ValueError:
            self.respond({"error": "请求无效，请检查内容或操作范围"}, 400)
        except ConnectionError:
            self.close_connection = True
        except sqlite3.Error as exc:
            print("本地数据库请求失败", type(exc).__name__, flush=True)
            self.respond({"error": "本地数据库暂不可用"}, 503)
        except OSError:
            self.respond({"error": "本地服务暂不可用"}, 503)

    do_POST = do_GET


class Server(ThreadingHTTPServer):
    def __init__(self, directory, port, *, available=True, file_lab_enabled=False, terminal_lab_enabled=False):
        self.app = Local(directory, available=available, file_lab_enabled=file_lab_enabled,
                         terminal_lab_enabled=terminal_lab_enabled)
        self.next_tick = 0
        super().__init__(("127.0.0.1", port), Handler)

    def service_actions(self):
        if time.monotonic() >= self.next_tick:
            self.next_tick = time.monotonic() + 1
            try:
                self.app.tick()
            except (sqlite3.Error, PermissionError):
                print("本轮调度中断，下一轮重新核对本地状态", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--pause-executor", action="store_true", help="保留原任务，模拟执行器不可用")
    parser.add_argument("--file-lab", action="store_true", help="启用隔离的合成文件工作区")
    parser.add_argument("--terminal-lab", action="store_true", help="启用合成文件与只读终端作业")
    args = parser.parse_args()
    if not (DIST / "local.html").is_file():
        parser.error("请先运行 npm --prefix demo-v2 run build:local")
    with Server(args.data_dir, args.port, available=not args.pause_executor,
                file_lab_enabled=args.file_lab, terminal_lab_enabled=args.terminal_lab) as server:
        print("本地合成仿真 http://127.0.0.1:%d/" % server.server_port, flush=True)
        try:
            server.serve_forever(0.2)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
