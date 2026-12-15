"""Local, opt-in OpenSSH PTYs. No shell text or output enters the workbench DB."""
import base64
import fcntl
import hashlib
import os
import re
import secrets
import select
import signal
import struct
import subprocess
import termios
import threading
import time
from pathlib import Path

from .delegation import IntentConflict

HISTORY = 256 * 1024
DETACH_SECONDS = 180
MAX_SESSIONS = 4


def profile(item):
    if not isinstance(item, dict) or set(item) != {"id", "name", "host", "port", "user", "identity", "knownHosts"}:
        raise ValueError("SSH 主机字段不完整")
    for field, pattern in (("id", r"[a-zA-Z0-9_-]{1,40}"), ("host", r"[a-zA-Z0-9:][a-zA-Z0-9.:-]{0,252}"),
                           ("user", r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}"), ("name", r"[\w .-]{1,48}")):
        if not isinstance(item[field], str) or not re.fullmatch(pattern, item[field]):
            raise ValueError("SSH 主机字段无效")
    if type(item["port"]) is not int or not 0 < item["port"] <= 65535:
        raise ValueError("SSH 端口无效")
    for key in ("identity", "knownHosts"):
        if not isinstance(item[key], str):
            raise ValueError("SSH 文件路径无效")
        p = Path(item[key])
        if not p.is_absolute() or not p.is_file() or re.search(r'[\s%$"\\]', str(p)):
            raise ValueError("请指定独立的密钥和已核验主机文件绝对路径")
    return dict(item)


def size(fields):
    cols, rows = fields["cols"], fields["rows"]
    if type(cols) is not int or type(rows) is not int or not (10 <= cols <= 400 and 2 <= rows <= 160):
        raise ValueError
    return struct.pack("HHHH", rows, cols, 0, 0)


def argv(host):
    return ["/usr/bin/ssh", "-F", "/dev/null", "-tt", "-e", "none", "-a", "-x",
            "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
            "-oGlobalKnownHostsFile=/dev/null", "-oUserKnownHostsFile=" + host["knownHosts"],
            "-oIdentitiesOnly=yes", "-oIdentityAgent=none", "-oPreferredAuthentications=publickey",
            "-oClearAllForwardings=yes", "-oConnectTimeout=8", "-oServerAliveInterval=15",
            "-oServerAliveCountMax=2", "-oLogLevel=ERROR", "-i", host["identity"],
            "-p", str(host["port"]), "-l", host["user"], "--", host["host"]]


class Session:
    def __init__(self, host, dimensions):
        self.host = host["id"]
        self.lock = threading.Condition()
        self.last = time.monotonic()
        self.buffer = bytearray()
        self.end = self.seq = 0
        self.previous = None
        self.status = "connecting"
        self.exit = None
        self.closed = False
        self.fd, slave = os.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, dimensions)
            os.set_blocking(self.fd, False)
            self.proc = subprocess.Popen(argv(host), stdin=slave, stdout=slave, stderr=subprocess.PIPE,
                                         env={"TERM": "xterm-256color", "LANG": "en_US.UTF-8"},
                                         start_new_session=True)
        except BaseException:
            os.close(self.fd)
            raise
        finally:
            os.close(slave)
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        diagnostic = b""
        pipe = self.proc.stderr
        try:
            inputs = [self.fd, pipe.fileno()]
            while self.fd in inputs:
                for fd in select.select(inputs, [], [], .3)[0]:
                    try:
                        data = os.read(fd, 16384)
                    except BlockingIOError:
                        continue
                    except OSError:
                        data = b""
                    if not data:
                        inputs.remove(fd)
                    elif fd == self.fd:
                        with self.lock:
                            if self.closed:
                                return
                            self.status = "online"
                            self.buffer.extend(data)
                            del self.buffer[:-HISTORY]
                            self.end += len(data)
                            self.lock.notify_all()
                    else:
                        diagnostic = (diagnostic + data)[-8192:]
                if self.closed:
                    return
        finally:
            try:
                code = self.proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                code = self.proc.wait()
            diagnostic += pipe.read(8192)
            pipe.close()
            with self.lock:
                os.close(self.fd)
                self.fd = -1
                self.exit = code
                if self.closed:
                    self.status = "closed"
                elif b"Host key verification failed" in diagnostic or b"HOST IDENTIFICATION" in diagnostic:
                    self.status = "hostKey"
                elif b"Permission denied" in diagnostic:
                    self.status = "denied"
                elif code == 255:
                    self.status = "lost"
                else:
                    self.status = "ended"
                self.lock.notify_all()

    def close(self):
        with self.lock:
            self.closed = True
            self.buffer.clear()
            self.status = "closed"
            if self.proc.poll() is None:
                self.proc.terminate()
            self.lock.notify_all()

    def request(self, action, data):
        with self.lock:
            self.last = time.monotonic()
            if self.closed:
                raise PermissionError
            if action == "read":
                offset = data["offset"]
                if type(offset) is not int or not 0 <= offset <= self.end:
                    raise ValueError
                if offset == self.end and self.exit is None:
                    self.lock.wait(.65)
                if self.closed:
                    raise PermissionError
                start = max(offset, self.end - len(self.buffer))
                chunk = self.buffer[start-self.end+len(self.buffer):][:32768]
                return dict(status=self.status, start=start, end=start+len(chunk), more=start+len(chunk)<self.end,
                            output=base64.b64encode(chunk).decode(), exit=self.exit, ack=self.seq)
            if self.fd < 0 or self.proc.poll() is not None:
                raise IntentConflict("ssh")
            if action == "resize":
                fcntl.ioctl(self.fd, termios.TIOCSWINSZ, size(data))
                # The client starts in its own session without a controlling TTY.
                self.proc.send_signal(signal.SIGWINCH)
                return {}
            text, seq = data["text"], data["seq"]
            if type(seq) is not int or not isinstance(text, str) or not 0 < len(text) <= 4096:
                raise ValueError
            raw = text.encode()
            fingerprint = hashlib.sha256(raw).digest()
            if seq == self.seq and fingerprint == self.previous:
                return dict(ack=seq)
            if self.status != "online" or seq != self.seq + 1:
                raise IntentConflict("ssh")
            # A partial write must not be retried. Stop the channel on ambiguity.
            try:
                if os.write(self.fd, raw) != len(raw):
                    raise OSError
            except OSError:
                self.close()
                raise
            self.seq, self.previous = seq, fingerprint
            return dict(ack=seq)


class SSH:
    def __init__(self, profiles, *, demo=False):
        self.profiles = {h["id"]: h for h in map(profile, profiles)}
        if not self.profiles or len(self.profiles) != len(profiles):
            raise ValueError("请指定唯一的 SSH 主机编号")
        self.pin = "" if demo else secrets.token_urlsafe(18)
        self.lock = threading.Lock()
        self.sessions = {}

    def catalog(self):
        with self.lock:
            return dict(demo=not self.pin, profiles=[
                dict(id=h["id"], name=h["name"], host=h["host"], port=h["port"],
                     user=h["user"] if self.pin else "本机沙盒")
                for h in self.profiles.values()], active=sum(s.proc.poll() is None for s in self.sessions.values()))

    def request(self, data):
        fields = {"connect": {"target", "pin", "cols", "rows"}, "read": {"offset"}, "close": set(),
                  "input": {"seq", "text"}, "resize": {"cols", "rows"}}
        if not isinstance(data, dict) or not isinstance(data.get("action"), str):
            raise ValueError
        action = data["action"]
        if action not in fields or set(data) != fields[action] | {"action", "session"}:
            raise ValueError
        key = data["session"]
        if not isinstance(key, str) or not re.fullmatch("[a-f0-9-]{36}", key):
            raise ValueError
        with self.lock:
            session = self.sessions.get(key)
            if action == "connect":
                if (not isinstance(data["pin"], str) or not secrets.compare_digest(data["pin"].encode(), self.pin.encode())
                        or not isinstance(data["target"], str) or data["target"] not in self.profiles):
                    raise PermissionError
                if session:
                    if session.host != data["target"]:
                        raise IntentConflict("ssh")
                elif len(self.sessions) >= MAX_SESSIONS:
                    raise IntentConflict("ssh")
                else:
                    self.sessions[key] = Session(self.profiles[data["target"]], size(data))
                return {}
            if not session:
                raise PermissionError
            if action == "close":
                self.sessions.pop(key).close()
                return {}
        return session.request(action, data)

    def expire(self, all_sessions=False):
        with self.lock:
            for key, s in list(self.sessions.items()):
                if all_sessions or time.monotonic() - s.last > DETACH_SECONDS:
                    self.sessions.pop(key).close()
