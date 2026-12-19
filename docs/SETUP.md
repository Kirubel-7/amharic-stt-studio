# Installation and verification

Use a writable checkout under your own account. The scripts locate the repository
from their own paths. Examples assume you start in the repository root.
Setup installs project dependencies, runs tests and builds the frontend.
It does not start servers, change system settings or download speech models.

For existing installations, rerun setup to install `python-docx==1.2.0`
from the core requirements and restart the backend. Word export works
without Microsoft Office. For consistent Amharic display, install Noto
Sans Ethiopic on the computer opening the DOCX. Fonts are not embedded.

## Prerequisites by platform

Use native 64-bit Python 3.12 and Node.js 22.12 or later (22.x recommended)
with npm 10 or newer. Use a matching Node/npm pair. The frontend tests use
Node's TypeScript support. Make sure both FFmpeg and FFprobe run from the
terminal that starts the backend. The build needs AAC, H.264 (libx264)
and MP3 (libmp3lame) encoders.

### Windows 11 x64

Install [Python 3.12](https://www.python.org/downloads/windows/) with the
Python launcher, [Node.js](https://nodejs.org/en/download) and a
[Windows FFmpeg build](https://ffmpeg.org/download.html#build-windows).
Make its bin folder available to your terminal. Check with `py -3.12 -V`,
`node -v`, `npm.cmd -v`, `ffmpeg -version` and `ffprobe -version`.

Run `.\scripts\setup.ps1` in PowerShell. On a new installation the script
uses the PyTorch 2.11.0 cu128 index when `nvidia-smi -L` sees an NVIDIA GPU,
including the GTX 1660 Ti. Otherwise it uses the CPU index. Check the NVIDIA
driver if you expected CUDA. To choose explicitly on a fresh install use
`.\scripts\setup.ps1 -Torch cpu` or `.\scripts\setup.ps1 -Torch cu128`.
If PowerShell blocks scripts, use your team's approved execution policy.
For a blocked npm.ps1 shim use npm.cmd.

### macOS on Apple Silicon

Use a native terminal on the M2. Check `uname -m` and
`python3.12 -c 'import platform; print(platform.machine())'` for arm64.
Use the [macOS Python installer](https://www.python.org/downloads/macos/)
and ARM64 Node.js. If you already use Homebrew, its python@3.12 and
ffmpeg formulas are options. Check `node -p process.arch` for arm64.

Run `sh scripts/setup.sh`. PyTorch 2.11.0 comes from PyPI. The native
build supports CPU and reports MPS availability. If MPS is unavailable
or an operation fails, start the backend with `export STT_DEVICE=cpu`
in that terminal. The Mac runtime and model operations still need testing.

### Ubuntu 24.04 LTS x86-64

Check `uname -m`, `python3.12 -V`, `node -v` and `npm -v`. Ask the server
owner to provision python3.12, python3.12-venv, ffmpeg and a compatible Node
distribution with npm if missing. Check the Node version before using the
distribution package. No desktop, database or service manager is required.

Run `sh scripts/setup.sh` as the project user. Linux selects the
[CPU-only PyTorch index](https://download.pytorch.org/whl/cpu/torch/).
Direct requirements have compatible Python 3.12 wheel listings for Linux
x86-64, including [KenLM-ex](https://pypi.org/project/kenlm-ex/0.2.1/#files).
This checks packaging metadata only. Full dependency resolution, native
Ubuntu 24.04 x86-64 CPU compatibility has been verified through a clean
installation, SSH tunnel access, media preparation, segmentation and
transcription. On a VPS with 6 vCPUs and 11 GiB RAM, an approximately
10-second segment took 103 seconds cold and 4 seconds warm with Hohe,
200 seconds cold and 4 seconds warm with SaarAI, and 6 seconds with Gemini.
Cold runs included initial model downloads and loading. These timings are
observations from that test and will vary by machine and network.

Check `df -h . "$HOME"`, `free -h` and `nproc` first. Allow several GiB
for packages and caches plus space for model weights, sources, temporary
copies and converted audio. A prepared WAV adds about 115 MB per hour.
Model memory and CPU time may dominate on a shared VPS. Start with a short
clip and monitor resource use. Do not change existing services or firewall rules.

## Repeating setup

- The scripts create backend/.venv312 only if absent. They check the interpreter,
  architecture and isolation before using pip. The older .venv is left alone.
  An incomplete environment or different torch build stops setup. Inspect it
  manually or use a separate checkout for a clean install or device change.
- pip installs wheels for the pinned core, local and media requirements,
  including yt-dlp with default extras. Satisfied packages are reused.
  NumPy stays below 2 for the decoder. The kenlm-ex wheel provides kenlm.
  If pip reports no matching wheel, check the interpreter, architecture,
  package index and network before changing any pins.
- If pip reports a hash mismatch, setup retries the installation once without
  using the pip cache. Hash verification remains enabled and the existing
  cache is left intact. A second failure stops setup for investigation.
- The committed frontend lockfile is compared with npm's installed lock
  and top-level dependency tree. Missing or stale dependencies trigger
  `npm ci` with development dependencies. This replaces node_modules.
  Avoid running install mode during an active editing session.
- To skip installation, use `.\scripts\setup.ps1 -VerifyOnly` or
  `sh scripts/setup.sh --verify-only`. Both modes check package versions,
  imports, `pip check`, devices and media commands, run the backend and
  frontend tests and rebuild frontend/dist. A build failure after copying
  node_modules across platforms calls for a fresh `npm ci` inside frontend.
  For additional frontend checks use `npm run lint`.

## Start and stop Studio

Run `.\scripts\start.ps1` in PowerShell or `sh scripts/start.sh` on macOS
and Ubuntu. You can also give the full path to the script from another
directory. No environment activation or browser is required. The launcher
checks the existing installation and ports without installing packages.

It starts one Uvicorn worker without reload, checks `/health`, then starts
Vite and verifies both the app page and `/api/health`. Wait for **Studio
ready** before opening the printed URL. Both services log to the same
terminal. Leave it open and press Ctrl+C once to stop both. Allow a few
seconds for cleanup. If a service exits, the launcher stops the other one.

### Hosts and ports

Command-line options take precedence over environment variables, followed
by the defaults. Each setting is independent.

| PowerShell | macOS / Linux | Environment | Default |
| --- | --- | --- | --- |
| `-BackendHost` | `--backend-host` | `STT_BACKEND_HOST` | `127.0.0.1` |
| `-BackendPort` | `--backend-port` | `STT_BACKEND_PORT` | `8000` |
| `-FrontendHost` | `--frontend-host` | `STT_FRONTEND_HOST` | `127.0.0.1` |
| `-FrontendPort` | `--frontend-port` | `STT_FRONTEND_PORT` | `5173` |

For example, to use ports 8001 and 3000, run the command for your platform.

```powershell
.\scripts\start.ps1 -BackendHost 127.0.0.1 -BackendPort 8001 -FrontendHost 127.0.0.1 -FrontendPort 3000
```

```sh
sh scripts/start.sh --backend-host 127.0.0.1 --backend-port 8001 --frontend-host 127.0.0.1 --frontend-port 3000
```

To reuse these ports for the terminal session, set
`$env:STT_BACKEND_PORT = "8001"` and `$env:STT_FRONTEND_PORT = "3000"`
in PowerShell or `export STT_BACKEND_PORT=8001 STT_FRONTEND_PORT=3000`
in your shell. Then launch normally.

Use distinct ports from 1 to 65535. The launcher accepts only `127.0.0.1`,
`::1` or `localhost` (mapped to 127.0.0.1) for both services. Use an SSH
tunnel for remote access. Even if Vite is manually bound to a LAN interface,
its API proxy rejects non-loopback connections with 404. Keep the development
server private because its frontend files can still be served on that interface.

### Startup troubleshooting

- If a port is busy, leave the existing service alone and choose another
  port using the options above. Vite cannot silently switch ports.
- If the interpreter, packages or tools are missing, check PATH and rerun
  the platform setup script. Use verification mode to diagnose an existing
  installation without replacing dependencies.
- If readiness fails, inspect the first service error in the terminal.
  Check the backend's `/health` and the frontend's `/api/health` on your
  chosen ports. Both should return `{"status":"ok"}`. Each startup stage
  has a 45-second readiness timeout. No model loading is required.
- To run the launcher tests from the repository root, use the virtual
  environment's Python with `-m unittest discover -s scripts`.

### Manual development commands

For separate logs, open two terminals in the repository root. In the first,
use the backend command for your platform.

```powershell
cd backend
.\.venv312\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

```sh
cd backend
.venv312/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

In the second terminal, start Vite with the default backend target.

```sh
cd frontend
npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Stop each manual process with Ctrl+C. For custom backend ports use the
launcher, which supplies the matching proxy configuration.

### Private VPS testing

Run `sh scripts/start.sh` on the server with the default loopback hosts.
From your workstation forward Vite through an existing authorized SSH account.

```sh
ssh -N -L 127.0.0.1:5173:127.0.0.1:5173 user@your-server
```

Open http://127.0.0.1:5173 locally. Match the remote port to Vite's printed
port. Use a different local port if needed. Vite forwards API requests on
the server. Close the tunnel with Ctrl+C. Uploaded recordings and local
models reside on the server. This alpha has no public hosting or authentication.

## Models and optional credentials

Open **Settings** and use **Check again** if the local backend is unavailable.
Model preferences apply across projects. Choose a project's transcription
provider or override a single segment in **Transcribe & Review**. Changing
Settings leaves previous transcripts and corrections intact.

### Local Models

- **Download** gets the pinned files without loading the model. The count
  tracks cached files. A single large file can take longer than all the others.
- **Preload** prepares the selected model for transcription. Only one local
  model stays in memory. The loaded badge shows the actual device.
- **Unload** releases the model and keeps its files. Some device memory may
  remain allocated. You can also just transcribe and let Studio load on demand.
- Leave Settings freely during a background operation. Return to check its
  status. Use **Refresh status** after a disconnect or **Retry** after fixing
  a reported failure. Wait for local transcription or model work before saving.

Expand **Advanced inference** on a model to edit its preferences. Use
**Save Changes** to apply them on the next preload or transcription.
**Discard edits** returns to saved values. **Reset to Defaults** immediately
restores that model's defaults after confirmation.

Choose **Inherit from environment** for STT_DEVICE, or **Auto** for hardware
detection. An explicit CPU, CUDA or MPS choice must be available. To switch
a loaded model now, save and preload again. Windows use 5–30 seconds of audio
(default 20). Batches group 1, 2 or 4 windows within a segment. Start with 1.
Local clips need at least 35 ms of audio. A shorter final remainder joins the
preceding window, which can exceed the configured duration by less than 35 ms.
Larger batches may improve throughput but need more memory. If memory runs
out, try a smaller batch, shorter windows or a shorter segment.

Beam search compares 2–200 candidates (default 100). With the language model
enabled, alpha controls its weight and beta adjusts the word insertion bonus.
Hohe defaults to 0.3 and 0.5, SaarAI to 0.5 and 1.5. Greedy decoding picks
the highest-scoring token and hides the beam and language model controls.
Turning off KenLM does not shrink the set of files Studio downloads.
Changing decoding or window size can change the text. Try a short segment first.

The first SaarAI or Hohe request may download missing files to the user's
Hugging Face cache. Keep the same account and cache configuration for reuse.
After caching, set `HF_HUB_OFFLINE=1` to test offline operation. Device
selection tries CUDA, MPS and then CPU. Set `STT_DEVICE` to cpu, cuda,
mps or auto in the launcher terminal before launch. A saved provider device
overrides this environment variable, including for standalone transcription.
Before comparing devices using the terminal commands below, check the
[local inference settings](API.md#local-inference-settings) and set the
provider device to null to inherit the environment. Detection alone cannot
verify inference. Test a short prepared segment and inspect its text.

### Cloud Models

Each Gemini user should create a personal [AI Studio key](https://aistudio.google.com/apikey).
Enter it in the masked field under **Settings → Cloud Models** and choose
**Save key** or **Replace key**. The app never displays a saved key.
**Remove stored key** leaves environment credentials in place. Check
**Source** to see which key is active. **Test connection** checks only
model metadata access. It sends no audio and cannot verify transcription
permissions or quota. If native storage is unavailable, use the backend
environment instructions below or unlock the store and refresh.
No key is needed for local providers. Rerun backend setup to install
`keyring==25.7.0` from the core requirements. Use the
[local Gemini API](API.md#configure-gemini) to save, replace or remove
the application key. Studio uses the OS account running the backend.

| Platform | Credential store |
| --- | --- |
| Windows | Windows Credential Manager, current user on this machine |
| macOS | Keychain for the current account |
| Linux desktop | Freedesktop Secret Service on the session D-Bus with an accessible collection |
| Headless Ubuntu VPS | Use environment variables when no supported desktop store is available. No desktop or session bus is required. |

The OS may ask to unlock the store. If unavailable, check the account,
session and permissions. Remove any `KEYRING_PROPERTY_*` overrides before
using native storage. Studio never falls back to a file. A readable stored
key takes priority over `GEMINI_API_KEY`, then `GOOGLE_API_KEY`. Deleting the
stored entry leaves both variables untouched. Check the effective source
after unlocking the store or changing credentials.

Keep the API bound to loopback. Local processes with access to the backend
can change or use its credential. Avoid shared accounts, exposed proxies,
request-body tracing and verbose HTTP logs. Never put keys in frontend
variables, source files, command history or shared logs.

For environment configuration, set the variable in the launcher terminal
**before** starting Studio. The backend inherits it.

PowerShell supports a hidden prompt.

```powershell
$env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new("", (Read-Host "Gemini API key" -AsSecureString)).Password
```

In Bash or zsh use a silent read.

```sh
printf 'Gemini API key: '
IFS= read -rs GEMINI_API_KEY
printf '\n'
export GEMINI_API_KEY
```

After stopping your own backend, use `Remove-Item Env:GEMINI_API_KEY`
or `unset GEMINI_API_KEY`. Only send audio you have permission to share.

## Optional live checks on Apple Silicon

Activate with `cd backend` and `source .venv312/bin/activate`.
From the activated `backend` environment, replace the example WAV path
with your own short PCM WAV. This runs both providers twice in one process
and prints the selected device, model reuse, and timings.

```sh
audio="/absolute/path/to/short-16k-mono.wav"
STT_DEVICE=mps python - "$audio" <<'PY'
import logging
import sys
from pathlib import Path
from app.providers import create_provider

logging.basicConfig(level=logging.INFO)
for name in ("saarai", "saarai", "hohe", "hohe"):
    result = create_provider(name).transcribe(Path(sys.argv[1]))
    print(result)
PY
```

Repeat with `STT_DEVICE=cpu` to check CPU inference. If MPS reports an
unsupported operation or runs out of memory, the request fails with an error.
Retry the full request on CPU. After both models are cached, repeat with
`HF_HUB_OFFLINE=1` to verify offline reuse. For Gemini on macOS, use the
same WAV path and a key from Google AI Studio.

```sh
printf 'Enter Gemini API key: '
IFS= read -rs GEMINI_API_KEY
printf '\n'
export GEMINI_API_KEY
python -c 'import sys; from pathlib import Path; from app.providers import create_provider; print(create_provider("gemini").transcribe(Path(sys.argv[1])))' "$audio"
unset GEMINI_API_KEY
```

## Verify Gemini in PowerShell

Sign in to [Google AI Studio and create an API key](https://aistudio.google.com/apikey)
for the project you want to use. Keep the key in your current PowerShell
session and never commit credentials to Git.

Open PowerShell 7.2 or later at the repository root. With the core backend
dependencies installed, paste the block below. When prompted, enter the full
path to a PCM WAV you are authorized to send to Google. Enter the path without
surrounding quotes. Paths with spaces are supported.

```powershell
Set-Location backend
. .\.venv312\Scripts\Activate.ps1

$audioPath = Read-Host "Enter the full path to your PCM WAV file"
$env:GEMINI_API_KEY = Read-Host "Enter Gemini API key" -MaskInput

python -c "import sys; from pathlib import Path; from app.providers import create_provider; r = create_provider('gemini').transcribe(Path(sys.argv[1])); print(r)" "$audioPath"

Remove-Item Env:GEMINI_API_KEY
```

On success, the command prints a `TranscriptionResult` containing the Amharic
transcript, provider ID `gemini-transcribe-1`, audio duration, processing time,
and token counts when Google returns them.

| Metric | Historical run on `test_10m_13m.wav` |
| --- | ---: |
| Audio duration | 180 seconds |
| Processing time | 9.51 seconds |
| Input tokens | 4,501 |
| Output tokens | 1,068 |

- If the provider asks for an API key, rerun the masked prompt in the same
  PowerShell session.
- If Gemini reports HTTP 400 for an invalid key, HTTP 401, or HTTP 403, check
  that you copied the current key and that its project has Gemini API access.
  [Google AI Studio API key guide](https://aistudio.google.com/docs/api-key)
- If Gemini reports HTTP 429, check the project's quota and rate limits.
  Wait for the active limit to reset before retrying.
  [Gemini API troubleshooting](https://aistudio.google.com/docs/troubleshooting)

## Batch verification

From `backend`, run the contract tests and set the path to your copy of the
three-minute benchmark WAV. For other inputs, supply a PCM WAV for Gemini
and 16 kHz mono audio for local ASR.

```powershell
$python = ".\.venv312\Scripts\python.exe"
& $python -m unittest discover -s tests -v
$audio = "C:\path\to\test_10m_13m.wav"
$transcribe = "import logging, sys; from pathlib import Path; from app.providers import create_provider; logging.basicConfig(level=logging.INFO); r = create_provider(sys.argv[1]).transcribe(Path(sys.argv[2])); print(r.provider, r.duration_seconds, r.processing_seconds, len(r.text)); Path(sys.argv[3]).write_text(r.text, encoding='utf-8')"

New-Item -ItemType Directory -Force exports | Out-Null
& $python -c $transcribe hohe $audio exports/hohe.txt
& $python -c $transcribe saarai $audio exports/saarai.txt
```
For Gemini, use a benchmark recording you are authorized to send to Google.
Enter the API key in the current PowerShell session and run the same command
with provider `gemini`. The text output is UTF-8 and stays in the ignored
`exports` directory.

```powershell
$env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new("", (Read-Host "Gemini API key" -AsSecureString)).Password
& $python -c $transcribe gemini $audio exports/gemini.txt
Remove-Item Env:GEMINI_API_KEY
```
