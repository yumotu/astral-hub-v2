"""Disposable macOS Codex CLI and loopback-only Responses fixture for T05."""

import json
import os
import platform
import queue
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class ProbeError(Exception):
    """Safe to report without printing prompts, native logs or HTTP bodies."""


def require(condition, message):
    if not condition:
        raise ProbeError(message)


class Responses(BaseHTTPRequestHandler):
    """Only acknowledge the next scripted conversation, including previous replies."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        srv = self.server
        try:
            length = int(self.headers.get("Content-Length", 0))
            if (
                self.path != "/v1/responses"
                or self.headers.get("Host") != srv.authority
                or self.headers.get("Authorization")
                or not 0 < length <= 1_000_000
            ):
                raise ValueError
            body = json.loads(self.rfile.read(length))
            messages = []
            for item in body["input"]:
                if item.get("role") in ("user", "assistant"):
                    for part in item["content"]:
                        text = part["text"]
                        if item["role"] == "user" and text.startswith("<environment_context>"):
                            continue
                        if item["role"] == "user" and text.startswith("<turn_aborted>\n"):
                            text = "<turn_aborted>"
                        messages.append((item["role"], text))
            expected, answer = srv.script.get_nowait()
            if messages != expected or body["model"] != "astral-fixture":
                raise ValueError
        except (ValueError, KeyError, TypeError, AttributeError, queue.Empty):
            srv.invalid.set()
            self.send_error(400)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        # An open stream gives the native client a deterministic interruption
        # point. No result or completion is sent before the client disconnects.
        if isinstance(answer, threading.Event):
            self.event({"type": "response.created", "response": {"id": "resp_held"}})
            answer.set()
            self.connection.settimeout(15)
            try:
                if self.rfile.read(1):
                    srv.invalid.set()
            except ConnectionResetError:
                pass
            except OSError:
                srv.invalid.set()
            return
        message = (
            answer
            if isinstance(answer, dict)
            else {
                "type": "message",
                "role": "assistant",
                "id": "msg_" + answer,
                "status": "completed",
                "content": [{"type": "output_text", "text": answer, "annotations": []}],
            }
        )
        response = {"id": "resp_" + message["id"]}
        for event in (
            {"type": "response.created", "response": response},
            {"type": "response.output_item.done", "output_index": 0, "item": message},
            {
                "type": "response.completed",
                "response": dict(**response, status="completed", output=[message]),
            },
        ):
            self.event(event)

    def event(self, event):
        self.wfile.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())


class Sandbox:
    def __init__(self, root, server, executable):
        self.server = server
        self.work = root / "work"
        self.home = root / "home" / "codex"
        self.work.mkdir()
        self.home.mkdir(parents=True)
        port = server.server_port
        # Explicit proxy settings stop system proxy discovery from redirecting loopback.
        self.env = {
            "HOME": str(self.home.parent),
            "CODEX_HOME": str(self.home),
            "TMPDIR": str(root),
            "LANG": "en_US.UTF-8",
            "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            "HTTP_PROXY": "http://127.0.0.1:1",
            "HTTPS_PROXY": "http://127.0.0.1:1",
            "NO_PROXY": "127.0.0.1,localhost",
        }
        personal = json.dumps(str(Path.home().resolve()), ensure_ascii=False)
        policy = (
            f"(version 1)(allow default)(deny network*)"
            f'(allow network-outbound (remote ip "localhost:{port}"))'
            f"(deny file-read* file-write* (subpath {personal}))"
        )
        self.command = ["/usr/bin/sandbox-exec", "-p", policy, executable]
        (self.home / "config.toml").write_text(
            f"""
model_provider = "fixture"
model = "astral-fixture"
approval_policy = "never"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Astral Fixture"
base_url = "http://{server.authority}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[feedback]
enabled = false
""",
            encoding="utf-8",
        )

    @contextmanager
    def process(self, *args):
        proc = subprocess.Popen(
            self.command + list(args),
            env=self.env,
            cwd=self.work,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        with proc:
            try:
                yield proc
            finally:
                proc.stdin.close()
                try:
                    proc.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
                    raise ProbeError("Codex failed to stop cleanly") from None

    def run(self, *args):
        with self.process(*args) as proc:
            try:
                out, err = proc.communicate(timeout=20)
            except subprocess.TimeoutExpired:
                raise ProbeError("Codex timed out") from None
            return proc.returncode, out, err

    def expect(self, history, prompt, answer):
        require(self.server.script.empty(), "Previous scripted request was not observed")
        messages = [
            (role, text)
            for pair in history
            for role, text in zip(("user", "assistant"), pair)
            if text is not None
        ]
        self.server.script.put((messages + [("user", prompt)], answer))

    def verified(self):
        require(
            not self.server.invalid.is_set() and self.server.script.empty(),
            "Unexpected request count, provider or conversation context",
        )


@contextmanager
def isolated_codex():
    executable = shutil.which("codex")
    require(
        platform.system() == "Darwin" and Path("/usr/bin/sandbox-exec").is_file() and executable,
        "Requires macOS sandbox-exec and local Codex CLI. No online fallback",
    )
    temporary = tempfile.TemporaryDirectory(prefix="astral-t05-", dir="/private/tmp")
    with temporary as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Responses) as server:
        server.authority = f"127.0.0.1:{server.server_port}"
        server.script = queue.Queue()
        server.invalid = threading.Event()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield Sandbox(Path(tmp), server, executable)
        finally:
            server.shutdown()
            thread.join()


def authorize(method, params, primary, control, writable):
    """Limit this probe to its own two samples. Unknown actions stay disabled."""
    if method in ("initialize", "initialized"):
        return
    if method == "thread/list" and params.get("includedThreadIds") == [primary, control]:
        return
    if params.get("threadId") in (primary, control):
        if method in ("thread/read", "thread/turns/list"):
            return
        if writable and method == "thread/name/set":
            return
        if writable and params["threadId"] == primary and method in ("thread/resume", "turn/start"):
            return
    raise PermissionError("Operation outside the synthetic connection scope")


class AppServer:
    """One stdio connection. Reject unsolicited server requests by default."""

    def __init__(self, proc, primary, control, writable):
        self.proc = proc
        self.scope = (primary, control, writable)
        self.sequence = 0
        self.expected_exit = 0
        self.inbox = queue.Queue()

        def drain():
            for line in proc.stderr:
                pass

        def read():
            try:
                for line in proc.stdout:
                    self.inbox.put(json.loads(line))
            except ValueError:
                pass
            finally:
                self.inbox.put(None)

        threading.Thread(target=drain, daemon=True).start()
        threading.Thread(target=read, daemon=True).start()

    def wait(self, match, *, request=None):
        deadline = time.monotonic() + 15
        while True:
            remaining = deadline - time.monotonic()
            require(remaining > 0, "Timed out waiting for Codex")
            try:
                packet = self.inbox.get(timeout=remaining)
            except queue.Empty:
                raise ProbeError("Codex sent no matching receipt") from None
            require(packet is not None and "error" not in packet, "Codex closed or rejected request")
            if "id" in packet and "method" in packet:
                require(
                    request is not None and packet["method"] == request and match(packet),
                    "Unexpected native approval or tool request",
                )
                return packet
            if match(packet):
                return packet

    def notify(self, method, params, **extra):
        authorize(method, params, *self.scope)
        self._send(method=method, params=params, **extra)

    def _send(self, **message):
        self.proc.stdin.write(json.dumps(dict(jsonrpc="2.0", **message)) + "\n")
        self.proc.stdin.flush()

    def call(self, method, **params):
        self.sequence += 1
        self.notify(method, params, id=self.sequence)
        return self.wait(lambda packet: packet.get("id") == self.sequence)["result"]


@contextmanager
def app_server(lab, primary, control, *, writable=False, client_type=AppServer):
    with lab.process("app-server", "--stdio") as proc:
        client = client_type(proc, primary, control, writable)
        result = client.call(
            "initialize", clientInfo={"name": "astral_t05", "title": "Astral", "version": "1"}
        )
        require(Path(result["codexHome"]).resolve() == lab.home, "Unexpected Codex home")
        client.user_agent = result["userAgent"]
        client.notify("initialized", {})
        yield client
    require(proc.returncode == client.expected_exit, "Codex app-server exited abnormally")
