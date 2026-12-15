"""Run with python3 -m astral.local_ui --data-dir ... --port 8765."""
import argparse
from contextlib import ExitStack
import json
import re
import sqlite3
import sys
import signal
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

    def respond(self, data, status=200, mime="application/json", *, terminal_styles=False):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        style = "; style-src 'self' 'unsafe-inline'" if terminal_styles else ""
        self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'" + style)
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
                    or self.headers.get_content_type() != "application/json" or (not guest and path not in ("/api/action", "/api/ssh"))):
                raise PermissionError
            chat = self.headers.get("X-Astral-Chat")
            if chat is not None and chat != app.chat.chat_id:
                raise PermissionError
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 32768:
                raise ValueError
            cmd = json.loads(self.rfile.read(size).decode())
            if path == "/api/ssh":
                if not self.server.ssh or not chat:
                    raise PermissionError
                return self.respond(self.server.ssh.request(cmd))
            action = str(cmd.get("action")) if isinstance(cmd, dict) else ""
            if guest:
                if action not in collab.GUEST or cmd.get("invite") != guest[1]:
                    raise PermissionError
            elif action in collab.GUEST or (action.startswith(("app_", "member_", "native_", "file_", "term_", "git_", "runtime_")) and not chat):
                raise PermissionError
            return self.respond(app.command(cmd))
        if guest:
            return self.respond(app.member(guest[1]))
        if re.fullmatch("/api/native/[a-zA-Z0-9_-]{1,64}", path):
            return self.respond(app.lookup(path.split("/")[-1]))
        runtime = re.fullmatch("/api/runtime/([a-zA-Z0-9_-]+)/([a-z_]+)", path)
        if runtime:
            if not app.runtime or runtime[1] != app.chat.chat_id:
                raise PermissionError
            return self.respond(app.runtime.view(runtime[2]))
        repo = re.fullmatch("/api/git/([a-zA-Z0-9_-]+)/([a-z_]+)", path)
        if repo:
            if not app.git or repo[1] != app.chat.chat_id:
                raise PermissionError
            return self.respond(app.git.view(repo[2]))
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
            state = app.state()
            if self.server.ssh:
                state["ssh"] = self.server.ssh.catalog()
            return self.respond(state)
        if re.fullmatch("/api/inbox/[a-f0-9]{32}", path):
            return self.respond(asdict(app.inbox.read(path.split("/")[-1])))
        if path == "/favicon.ico":
            return self.respond(b"", 204, "image/x-icon")
        if path in ("/", "/local.html"):
            return self.respond((DIST / "local.html").read_bytes(), mime="text/html",
                                terminal_styles=bool(self.server.ssh))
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
    def __init__(self, directory, port, *, available=True, file_lab_enabled=False, terminal_lab_enabled=False, ssh=None,
                 git_lab_enabled=False, runtime_lab_enabled=False):
        self.ssh = ssh
        self.app = Local(directory, available=available, file_lab_enabled=file_lab_enabled,
                         terminal_lab_enabled=terminal_lab_enabled, git_lab_enabled=git_lab_enabled,
                         runtime_lab_enabled=runtime_lab_enabled)
        self.next_tick = 0
        super().__init__(("127.0.0.1", port), Handler)

    def server_close(self):
        if self.app.runtime:
            self.app.runtime.close()
        if self.ssh:
            self.ssh.expire(all_sessions=True)
        super().server_close()

    def service_actions(self):
        if time.monotonic() >= self.next_tick:
            self.next_tick = time.monotonic() + 1
            try:
                if self.ssh:
                    self.ssh.expire()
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
    parser.add_argument("--git-lab", action="store_true", help="在合成项目工作区启用独立 Git 仓库")
    parser.add_argument("--runtime-lab", action="store_true", help="仅管理合成工作区的测试进程和服务")
    ssh = parser.add_mutually_exclusive_group()
    ssh.add_argument("--ssh-demo", action="store_true", help="仅限 macOS，启用临时回环 OpenSSH 主机")
    ssh.add_argument("--ssh-profiles", type=Path, help="已授权 SSH 主机清单，仅供本机使用")
    args = parser.parse_args()
    if args.terminal_lab and (args.ssh_demo or args.ssh_profiles):
        parser.error("旧作业演示与 SSH 终端分开启动")
    if not (DIST / "local.html").is_file():
        parser.error("请先运行 npm --prefix demo-v2 run build:local")
    with ExitStack() as stack:
        terminal = None
        if args.ssh_demo or args.ssh_profiles:
            from .ssh_terminal import SSH
            if args.ssh_demo:
                from tools.ssh_fixture import loopback
                terminal = SSH([stack.enter_context(loopback())], demo=True)
            else:
                terminal = SSH(json.loads(args.ssh_profiles.read_text(encoding="utf-8")))
                if not sys.stderr.isatty():
                    parser.error("外部 SSH 配置须在本机交互终端启动，以显示解锁码")
                print("本次 SSH 解锁码（不要分享）", terminal.pin, file=sys.stderr)
        server = stack.enter_context(Server(args.data_dir, args.port, available=not args.pause_executor,
                                            file_lab_enabled=args.file_lab, terminal_lab_enabled=args.terminal_lab,
                                            ssh=terminal, git_lab_enabled=args.git_lab,
                                            runtime_lab_enabled=args.runtime_lab))
        print("本地合成仿真 http://127.0.0.1:%d/" % server.server_port, flush=True)
        signal.signal(signal.SIGTERM, signal.default_int_handler)
        try:
            server.serve_forever(0.2)
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
