"""Shared setup for the PowerShell and POSIX entry points. Standard library only."""
import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACK = ROOT / "backend"
FRONT = ROOT / "frontend"
ENV = BACK / ".venv312"
WINDOWS = sys.platform == "win32"
PYTHON = ENV / ("Scripts/python.exe" if WINDOWS else "bin/python")
NPM = shutil.which("npm.cmd" if WINDOWS else "npm")
TORCH = "2.11.0"


def run(label, *args, cwd=BACK, capture=False):
    result = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE if capture else None,
                            text=True, encoding="utf-8", errors="replace")
    if result.returncode:
        raise RuntimeError(f"{label} failed (exit {result.returncode}).")
    return (result.stdout or "").strip()


def pip_install(label, *args):
    for attempt in range(2):
        command = list(args) + (["--no-cache-dir"] if attempt else [])
        result = subprocess.run(command, cwd=BACK, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                                errors="replace")
        print(result.stdout, end="")
        if result.returncode == 0:
            return
        mismatch = "THESE PACKAGES DO NOT MATCH THE HASHES" in result.stdout.upper()
        if attempt == 0 and mismatch:
            print(f"{label} encountered a hash mismatch. Retrying once without the pip cache.")
            continue
        suffix = " after retrying without the pip cache" if attempt else ""
        raise RuntimeError(f"{label} failed{suffix} (exit {result.returncode}).")


def prerequisites():
    system = platform.system()
    machine = platform.machine().lower()
    targets = {"Windows": ("amd64", "x64"), "Linux": ("x86_64", "x64"), "Darwin": ("arm64", "arm64")}
    print(f"{platform.platform()} {machine} | Python {platform.python_version()} | "
          f"{shutil.disk_usage(ROOT).free / 2**30:.1f} GiB free on project volume | "
          f"{os.cpu_count()} logical CPUs")
    if system not in targets or machine != targets[system][0] or sys.maxsize <= 2**32:
        raise RuntimeError("Use native Windows x64, Ubuntu x86-64 or macOS ARM64.")
    errors = []
    if sys.version_info[:2] != (3, 12):
        errors.append("Python 3.12 required. Check the interpreter and existing .venv312.")
    for tool, command in (("node", shutil.which("node")), ("npm", NPM),
                          ("ffmpeg", shutil.which("ffmpeg")), ("ffprobe", shutil.which("ffprobe"))):
        try:
            if not command:
                raise RuntimeError(f"{tool} missing from PATH")
            flag = "-version" if tool.startswith("ff") else "--version"
            version = run(tool, command, flag, capture=True).splitlines()[0]
            print(tool, version)
            if tool == "node":
                major, minor = map(int, version.lstrip("v").split(".")[:2])
                if (major, minor) < (22, 12) or run("Node architecture", command, "-p", "process.arch",
                                                   capture=True) != targets[system][1]:
                    errors.append("Use native Node.js 22.12+ (22.x recommended).")
            if tool == "npm" and int(version.split(".")[0]) < 10:
                errors.append("Use npm 10+ bundled with a compatible Node.js release.")
        except (ValueError, IndexError, OSError, RuntimeError) as exc:
            errors.append(f"Check {tool}: {exc}")
    if errors:
        raise RuntimeError("\n".join(errors) + f"\nSee the {system} prerequisites in docs/SETUP.md.")


def environment(verify):
    if not os.path.lexists(ENV):
        if verify:
            raise RuntimeError("Missing backend/.venv312. Run setup in install mode.")
        print("Creating backend/.venv312")
        run("venv creation (Ubuntu needs python3.12-venv)", sys.executable, "-I", "-m", "venv", ENV)
    if ENV.is_symlink() or ENV.is_junction() or not PYTHON.is_file() or not (ENV / "pyvenv.cfg").is_file():
        raise RuntimeError("Existing .venv312 is linked or incomplete. Inspect it manually.")
    check = """
import importlib.metadata as metadata, platform, sys, site
from pathlib import Path
if (sys.version_info[:2] != (3, 12) or sys.maxsize <= 2**32 or
    platform.machine() != sys.argv[2] or sys.prefix == sys.base_prefix or
    Path(sys.prefix).resolve() != Path(sys.argv[1]) or
    Path(sys.base_prefix).resolve() in map(Path, site.PREFIXES)):
    sys.exit("Expected an isolated native Python 3.12 environment. Existing files preserved.")
try:
    print(metadata.version('torch'))
except metadata.PackageNotFoundError:
    print('')
"""
    return run("Existing environment check", PYTHON, "-I", "-c", check, ENV, platform.machine(), capture=True)


def python_packages(args):
    installed = environment(args.verify_only)
    build = args.torch
    if WINDOWS:
        smi = shutil.which("nvidia-smi")
        gpu = bool(smi and subprocess.run([smi, "-L"], capture_output=True).stdout.startswith(b"GPU "))
        print("NVIDIA GPU detected via nvidia-smi:", gpu)
        if build == "auto":
            use_cuda = installed.endswith("+cu128") if installed else gpu
            build = "cu128" if use_cuda else "cpu"
    else:
        if build != "auto":
            raise RuntimeError("--torch overrides are Windows-only.")
        build = "cpu" if sys.platform == "linux" else "native"
    expected = TORCH if build == "native" else f"{TORCH}+{build}"
    if installed and installed != expected:
        raise RuntimeError(f"Found torch {installed}, expected {expected}. No automatic replacement. See docs/SETUP.md.")
    pip = [PYTHON, "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "--require-virtualenv"]
    requirements = ["-r", "requirements-core.txt", "-r", "requirements-local.txt", "-r", "requirements-media.txt"]
    if not args.verify_only:
        if not installed:
            index = [] if build == "native" else ["--index-url", f"https://download.pytorch.org/whl/{build}"]
            print("Installing PyTorch", expected)
            pip_install("PyTorch installation", *pip, "install", "--only-binary=:all:", f"torch=={expected}", *index)
        print("Checking core, local and media requirements")
        pip_install("Python dependencies", *pip, "install", "-q", "--only-binary=:all:", *requirements)
    run("Python consistency", *pip, "check")
    run("Package verification", PYTHON, "-I", "-c", """
import importlib.metadata as metadata, pathlib, sys
for path in pathlib.Path().glob('requirements-*.txt'):
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith('#'):
            continue
        name, pin = line.split('==')
        if metadata.version(name.split('[')[0]) != pin:
            sys.exit(f"Version mismatch for {name}. Check {path}.")
import fastapi, uvicorn, google.genai, huggingface_hub, kenlm, numpy, pyctcdecode
import soundfile, torch, transformers, yt_dlp, yt_dlp_ejs
from transformers import AutoModelForCTC, AutoProcessor, Wav2Vec2Processor
if metadata.version('torch') != sys.argv[1]:
    sys.exit('Unexpected PyTorch build.')
print(f"Imports OK | torch {torch.__version__} | CPU available | CUDA {torch.cuda.is_available()} | MPS {torch.backends.mps.is_available()}")
""", expected)


def frontend_ready():
    try:
        locked = json.loads((FRONT / "package-lock.json").read_bytes())["packages"]
        installed = json.loads((FRONT / "node_modules/.package-lock.json").read_bytes())["packages"]
        manifest = json.loads((FRONT / "package.json").read_bytes())
        for group in ("dependencies", "devDependencies"):
            if locked[""][group] != manifest[group]:
                return False
        for path, package in installed.items():
            if any(package.get(key) != locked[path].get(key) for key in ("version", "integrity")):
                return False
        if any(path and not item.get("optional") and (path not in installed or not (FRONT / path).is_dir())
               for path, item in locked.items()):
            return False
        return subprocess.run([NPM, "ls", "--depth=0", "--include=dev"], cwd=FRONT,
                              capture_output=True).returncode == 0
    except (OSError, KeyError, ValueError):
        return False


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--torch", choices=("auto", "cu128", "cpu"), default="auto")
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    prerequisites()
    python_packages(args)
    if frontend_ready():
        print("Reusing frontend dependencies")
    elif args.verify_only:
        raise RuntimeError("Frontend dependencies missing or stale. Run setup in install mode.")
    else:
        run("Frontend installation", NPM, "ci", "--include=dev", "--no-audit", "--no-fund", cwd=FRONT)
        if not frontend_ready():
            raise RuntimeError("Check frontend/package-lock.json and installed dependencies.")
    run("Backend tests", PYTHON, "-E", "-s", "-m", "unittest", "discover", "-s", "tests")
    run("Frontend tests", NPM, "test", cwd=FRONT)
    run("Frontend build", NPM, "run", "build", cwd=FRONT)
    print("PASS: prerequisites, Python packages, pip check, frontend dependencies, tests and build.")
    print("No model inference or live provider checks. See README.md to start Studio.")


if __name__ == "__main__":
    sys.stdout.reconfigure(line_buffering=True)
    try:
        main()
    except (OSError, RuntimeError) as error:
        sys.exit(f"Setup failed: {error}\nSee docs/SETUP.md for recovery steps.")
