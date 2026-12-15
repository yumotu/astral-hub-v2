"""Short-lived macOS OpenSSH target for the local UI and browser checks only."""
from contextlib import contextmanager
import os
import pwd
from pathlib import Path
import shlex
import socket
import subprocess
import tempfile
import time


@contextmanager
def loopback():
    if os.getuid() == 0 or not Path("/usr/bin/sandbox-exec").is_file():
        raise RuntimeError("临时 SSH 主机要求普通 macOS 账户及可用的沙盒")
    with tempfile.TemporaryDirectory(prefix="astral-ssh-") as tmp:
        root = Path(tmp).resolve()
        work = root / "workspace"
        work.mkdir(mode=0o700)
        (work / "notes.txt").write_text("SSH terminal\n星屿测试\n", encoding="utf-8")
        for name in ("host", "client"):
            subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "",
                            "-C", "astral-fixture", "-f", str(root / name)], check=True)
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        (root / "known").write_text(f"[127.0.0.1]:{port} " + (root / "host.pub").read_text())
        # Keep the mock account away from host data, key files and network.
        rules = root / "fixture.sb"
        rules.write_text(f"""(version 1)
(deny default)
(import "system.sb")
(deny network*)
(deny file-read* file-write* (subpath "/Users"))
(allow process-fork process-exec sysctl-read)
(allow file-read-metadata)
(allow file-read* (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib")
 (subpath "/System/Library") (subpath "/usr/share") (subpath "/private/var/db/timezone"))
(allow file-read* file-write* (subpath "{work}") (literal "/dev/null") (literal "/dev/tty"))
(allow file-ioctl)
""")
        command = shlex.join(["/usr/bin/env", "-i", "TERM=xterm-256color", "LANG=en_US.UTF-8",
                              "HOME=" + str(work), "PATH=/bin:/usr/bin", "PS1=astral $ ",
                              "/usr/bin/sandbox-exec", "-f", str(rules), "/bin/sh", "-i"])
        user = pwd.getpwuid(os.getuid()).pw_name
        config = root / "sshd.conf"
        config.write_text(f"""ListenAddress 127.0.0.1
Port {port}
HostKey {root}/host
PidFile {root}/sshd.pid
AuthorizedKeysFile {root}/client.pub
AllowUsers {user}
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
DisableForwarding yes
PermitUserRC no
PermitUserEnvironment no
PrintMotd no
PrintLastLog no
ForceCommand cd {shlex.quote(str(work))} && exec {command}
""")
        server = subprocess.Popen(["/usr/sbin/sshd", "-D", "-e", "-f", str(config)],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(60):
                if (root / "sshd.pid").exists():
                    break
                if server.poll() is not None:
                    raise RuntimeError("无法启动临时 SSH 服务")
                time.sleep(.025)
            else:
                raise RuntimeError("临时 SSH 服务未就绪")
            yield dict(id="loopback", name="本机临时主机", user=user,
                       host="127.0.0.1", port=port, identity=str(root/"client"), knownHosts=str(root/"known"))
        finally:
            server.terminate()
            server.wait(timeout=5)
