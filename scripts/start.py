"""Run the private Studio development servers from an existing installation."""
import argparse
import http.client
import importlib.metadata
import ipaddress
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import time
from dataclasses import dataclass

from setup import BACK, ENV, FRONT, NPM, PYTHON, TORCH, WINDOWS, frontend_ready

VITE = FRONT / "node_modules/vite/bin/vite.js"
STOP = False


@dataclass(frozen=True)
class Address:
    host: str
    port: int

    @property
    def destination(self):
        return {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(self.host, self.host)

    @property
    def url(self):
        host = self.destination
        return f"http://[{host}]:{self.port}" if ":" in host else f"http://{host}:{self.port}"


def configuration(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    for service, port in (("backend", 8000), ("frontend", 5173)):
        for field, default in (("host", "127.0.0.1"), ("port", str(port))):
            key = f"STT_{service.upper()}_{field.upper()}"
            parser.add_argument(f"--{service}-{field}", default=os.getenv(key, default),
                                help=f"Overrides {key} (default {default})")
    args = vars(parser.parse_args(argv))
    addresses = []
    for service in ("backend", "frontend"):
        host, port = args[service + "_host"], args[service + "_port"]
        try:
            ip = ipaddress.ip_address("127.0.0.1" if host.lower() == "localhost" else host)
            if ip.is_multicast or "%" in host or str(ip) == "255.255.255.255":
                raise ValueError
        except ValueError:
            parser.error(f"{service} host must be localhost or a local IPv4 or IPv6 address")
        if not (port.isascii() and port.isdecimal() and len(port) <= 5 and 1 <= int(port) <= 65535):
            parser.error(f"{service} port must be an integer from 1 to 65535")
        if not ip.is_loopback:
            print(f"WARNING: {service} will listen on {ip}. Other machines may reach this "
                  "unauthenticated development service. Use loopback and SSH for private access.",
                  file=sys.stderr)
        addresses.append(Address(str(ip), int(port)))
    if addresses[0].port == addresses[1].port:
        parser.error("Choose different backend and frontend ports.")
    return addresses


def check_installation():
    if (not PYTHON.is_file() or sys.version_info[:2] != (3, 12)
            or Path(sys.prefix).resolve() != ENV.resolve() or sys.prefix == sys.base_prefix):
        raise RuntimeError("Run setup and launch with the start wrapper for backend/.venv312.")
    for path in BACK.glob("requirements-*.txt"):
        for line in path.read_text().splitlines():
            if not line.strip() or line.startswith("#"):
                continue
            name, pin = line.split("==")
            try:
                if importlib.metadata.version(name.split("[")[0]) == pin:
                    continue
            except importlib.metadata.PackageNotFoundError:
                pass
            raise RuntimeError(f"Missing or outdated {name}. Run setup again.")
    try:
        if importlib.metadata.version("torch").split("+")[0] != TORCH:
            raise RuntimeError(f"Expected PyTorch {TORCH}. Check the environment with setup.")
    except importlib.metadata.PackageNotFoundError:
        raise RuntimeError("Missing PyTorch. Run setup again.") from None
    for tool in ("node", "ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            raise RuntimeError(f"{tool} missing from PATH. See docs/SETUP.md.")
    if not NPM or not VITE.is_file() or not frontend_ready():
        raise RuntimeError("Frontend dependencies missing or stale. Run setup again.")


def check_port(name, address):
    family = socket.AF_INET6 if ":" in address.host else socket.AF_INET
    try:
        with socket.socket(family) as sock:
            if WINDOWS:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            else:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((address.host, address.port))
            sock.listen()
    except OSError as exc:
        raise RuntimeError(f"{name} cannot bind {address.host} port {address.port} "
                           f"({exc}). Choose a free port and a local address.") from None


def windows_job():
    # Attach the launcher before spawning anything. Even venv/Node shim descendants
    # inherit the job. Windows closes the sole handle on process exit, including
    # abrupt console closure, and terminates any remaining members.
    import ctypes as c
    from ctypes import wintypes as w

    class BasicLimits(c.Structure):
        _fields_ = [("time", c.c_longlong * 2), ("flags", w.DWORD),
                    ("working_set", c.c_size_t * 2), ("count", w.DWORD),
                    ("affinity", c.c_size_t), ("priority", w.DWORD), ("scheduling", w.DWORD)]

    class ExtendedLimits(c.Structure):
        _fields_ = [("basic", BasicLimits), ("io", c.c_ulonglong * 6), ("memory", c.c_size_t * 4)]

    kernel = c.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = w.HANDLE
    kernel.SetInformationJobObject.argtypes = [w.HANDLE, c.c_int, c.c_void_p, w.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [w.HANDLE, w.HANDLE]
    job = kernel.CreateJobObjectW(None, None)
    limits = ExtendedLimits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (not job or not kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits))
            or not kernel.AssignProcessToJobObject(job, w.HANDLE(-1))):
        raise c.WinError(c.get_last_error())


def ready(address, path):
    # Direct connection only. A system HTTP proxy must never answer local probes.
    conn = http.client.HTTPConnection(address.destination, address.port, timeout=0.7)
    try:
        conn.request("GET", path)
        response = conn.getresponse()
        if response.status != 200:
            return False
        body = response.read(65536)
        return b"/src/main.tsx" in body if path == "/" else json.loads(body) == {"status": "ok"}
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        conn.close()


def monitor(children, address=None, paths=()):
    deadline = time.monotonic() + 45
    while not STOP:
        for name, child in children.items():
            if child.poll() is not None:
                raise RuntimeError(f"{name} exited unexpectedly (code {child.returncode}).")
        if address:
            if all(ready(address, path) for path in paths):
                return
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Readiness timed out at {address.url} ({', '.join(paths)}).")
        time.sleep(0.25)
    raise KeyboardInterrupt


def shutdown(children):
    print("Stopping Studio services...")
    for child in reversed(children.values()):
        try:
            if WINDOWS:
                if child.poll() is None:
                    child.send_signal(signal.CTRL_BREAK_EVENT)
            else:
                os.killpg(child.pid, signal.SIGTERM)
        except OSError:
            pass  # Already gone or no Windows console. Fall back below.
    deadline = time.monotonic() + 5
    for child in children.values():
        try:
            child.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            child.kill()
        if not WINDOWS:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        child.wait()


def request_stop(*_):
    global STOP
    STOP = True


def main():
    backend, frontend = configuration()
    check_port("Backend", backend)
    check_port("Frontend", frontend)
    check_installation()
    if WINDOWS:
        windows_job()
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGBREAK if WINDOWS else signal.SIGHUP):
        signal.signal(sig, request_stop)

    children = {}
    group = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if WINDOWS else {"start_new_session": True}
    env = os.environ.copy()
    for key in ("UVICORN_RELOAD", "UVICORN_UDS", "UVICORN_FD", "UVICORN_SSL_KEYFILE", "UVICORN_SSL_CERTFILE"):
        env.pop(key, None)
    try:
        print(f"Starting backend at {backend.url}")
        children["Backend"] = subprocess.Popen(
            [PYTHON, "-E", "-s", "-m", "uvicorn", "app.main:app", "--workers", "1",
             "--host", backend.host, "--port", str(backend.port)],
            cwd=BACK, env=env, stdin=subprocess.DEVNULL, **group)
        monitor(children, backend, ("/health",))
        print(f"Starting frontend at {frontend.url}")
        web_env = dict(os.environ, STT_PROXY_TARGET=backend.url)
        for key in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
            web_env.pop(key, None)
        children["Frontend"] = subprocess.Popen(
            [shutil.which("node"), VITE, "--config", "vite.launch.config.ts",
             "--host", frontend.host, "--port", str(frontend.port), "--strictPort", "--clearScreen", "false"],
            cwd=FRONT, env=web_env, stdin=subprocess.DEVNULL, **group)
        monitor(children, frontend, ("/", "/api/health"))
        print(f"Studio ready at {frontend.url}/  |  Press Ctrl+C to stop both services.")
        monitor(children)
    except KeyboardInterrupt:
        pass
    finally:
        shutdown(children)


if __name__ == "__main__":
    sys.stdout.reconfigure(line_buffering=True)
    try:
        main()
    except (OSError, RuntimeError) as error:
        sys.exit(f"Launch failed: {error}")
