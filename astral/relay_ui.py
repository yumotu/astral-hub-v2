"""Separate P3 loopback workbench, with one simulated worker process per platform."""

import argparse
import json
import multiprocessing
import re
import signal
import tempfile
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from .local_ui import Handler
from .relay import DEVICES, Relay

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
                return self.respond({"accepted": True, "state": state})
            q = parse_qs(url.query)
            return self.respond(
                relay.sync(device, actor, int(q.get("since", ["0"])[0]), link=q.get("link", [""])[0])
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
    while not stop.is_set():
        try:
            relay.tick(device)
        except Exception as exc:
            print(f"[relay worker:{device}] {type(exc).__name__}: {exc}", flush=True)
        stop.wait(0.35)


def serve(root, port):
    ctx = multiprocessing.get_context("spawn")
    stop = ctx.Event()
    with ThreadingHTTPServer(("127.0.0.1", port), DeviceHandler) as server:
        server.relay = Relay(root)
        server.relay.setup()
        workers = []
        try:
            for device in DEVICES:
                proc = ctx.Process(target=worker, args=(root, device, stop))
                proc.start()
                workers.append(proc)
            print(f"http://127.0.0.1:{server.server_port}/", flush=True)
            server.serve_forever(0.2)
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
            for proc in workers:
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
