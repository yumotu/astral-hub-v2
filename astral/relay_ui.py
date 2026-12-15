"""Separate P3 loopback workbench, with one simulated worker process per platform."""

import argparse
import json
import multiprocessing
import re
import signal
import sqlite3
import sys
import tempfile
import time
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .local_ui import Handler
from .relay import DEVICES, HEARTBEAT, Relay

DIST = Path(__file__).resolve().parents[1] / "demo-v2/dist/devices"


class DeviceHandler(Handler):
    def route(self):
        host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get("Host") != host:
            raise PermissionError
        url = urlsplit(self.path)
        match = re.fullmatch("/api/(android|desktop)/(mac|win)", url.path)
        if match:
            actor, device = match.groups()
            relay = self.server.relay
            if self.command == "POST":
                if (
                    self.headers.get("Origin") != "http://" + host
                    or self.headers.get_content_type() != "application/json"
                ):
                    raise PermissionError
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 4096:
                    raise ValueError
                body = json.loads(self.rfile.read(length))
                try:
                    state = relay.action(device, actor, body)
                except ValueError as exc:
                    return self.respond({"error": str(exc)}, 409)
                key = "link" if body["action"] == "pair" else "state"
                return self.respond({"accepted": True, key: state})
            q = parse_qs(url.query)
            return self.respond(
                relay.sync(
                    device,
                    actor,
                    int(q.get("since", ["0"])[0]),
                    link=self.headers.get("X-P3-Link", ""),
                    pending=self.headers.get("X-P3-Pending", ""),
                )
            )
        if self.command == "GET":
            if url.path in ("/", "/devices.html"):
                return self.respond((DIST / "devices.html").read_bytes(), mime="text/html")
            if re.fullmatch("/assets/[A-Za-z0-9_-]+[.](js|css)", url.path):
                mime = "text/css" if url.path.endswith(".css") else "text/javascript"
                return self.respond((DIST / url.path[1:]).read_bytes(), mime=mime)
        self.respond({}, 404)


def worker(root, device, stop):
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    relay = Relay(root)
    while not stop.value:
        try:
            relay.tick(device)
        except (sqlite3.Error, OSError, ValueError) as exc:
            print(f"[relay worker:{device}] {type(exc).__name__}", file=sys.stderr, flush=True)
        time.sleep(0.35)


class DeviceServer(ThreadingHTTPServer):
    def start_workers(self, root, ctx, stop):
        self.workers = {}
        self.restart_after = {}
        self.root, self.ctx, self.stop = root, ctx, stop
        self.service_actions()

    def service_actions(self):
        # Replace a dead local process, never a live but slow one. A new
        # worker can only claim queued jobs, not dispatched unknown ones.
        now = time.monotonic()
        for device in DEVICES:
            proc = self.workers.get(device)
            if proc is not None:
                if proc.is_alive() or now < self.restart_after[device]:
                    continue
                proc.join()
                print(f"[relay worker:{device}] exited {proc.exitcode}", file=sys.stderr)
            proc = self.ctx.Process(target=worker, args=(self.root, device, self.stop))
            proc.start()
            self.workers[device] = proc
            self.restart_after[device] = now + HEARTBEAT


def serve(root, port):
    ctx = multiprocessing.get_context("spawn")
    # A killed worker must not leave a shared condition lock behind.
    stop = ctx.RawValue("b", 0)
    with DeviceServer(("127.0.0.1", port), DeviceHandler) as server:
        server.relay = Relay(root)
        server.relay.setup()
        try:
            server.start_workers(root, ctx, stop)
            print(f"http://127.0.0.1:{server.server_port}/", flush=True)
            server.serve_forever(0.2)
        except KeyboardInterrupt:
            pass
        finally:
            stop.value = 1
            for proc in server.workers.values():
                proc.join(4)
                if proc.is_alive():
                    proc.terminate()
                    proc.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--data-dir", type=Path, help="Only for dedicated synthetic test data")
    args = parser.parse_args()
    if not (DIST / "devices.html").is_file():
        parser.error("请先执行 npm --prefix demo-v2 run build:devices")
    if args.data_dir:
        args.data_dir.mkdir(exist_ok=True, parents=True)
        serve(args.data_dir, args.port)
    else:
        with tempfile.TemporaryDirectory(prefix="astral-devices-") as root:
            serve(root, args.port)


if __name__ == "__main__":
    main()
