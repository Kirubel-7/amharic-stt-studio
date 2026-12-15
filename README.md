# Amharic STT Studio

The Phase 10 transcription engine runs from the Python backend. Select
`gemini` for cloud transcription or `hohe` and `saarai` for local inference.

## Frontend development

Install the core backend dependencies below first. Start FastAPI in one
terminal from `backend` with the Python 3.12 virtual environment activated.

```sh
python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

In a second terminal, start Vite from the repository root using Node.js
22.12 or later on the Node 22 line.

```sh
cd frontend
npm ci
npm run dev
```

Open the local URL printed by Vite. The development proxy forwards
`/api/health` and `/api/media/*` to FastAPI. Open Settings to recheck the
connection after restarting the backend. Keep both servers bound to loopback.

Projects created in the browser are session drafts and disappear on reload.
Prepare, Segment, and Transcribe & Review retain the active draft's media
and work when you switch tasks. Export and provider settings are still placeholders.

From `frontend`, run `npm run test`, `npm run typecheck`, `npm run lint`, and
`npm run build` to verify changes.

## Media preparation

On Windows x86-64, use an [FFmpeg Windows build](https://ffmpeg.org/download.html#build-windows)
and make its `bin` directory available on `PATH`. On macOS Apple Silicon,
use a native FFmpeg build such as [Homebrew's FFmpeg formula](https://formulae.brew.sh/formula/ffmpeg).
Check that both tools are available in the terminal that starts FastAPI.
The build needs AAC, H.264 (`libx264`), and MP3 (`libmp3lame`) encoding
for previews and conversion.

```sh
ffmpeg -version
ffprobe -version
```

Local uploads work with FFmpeg and FFprobe alone. For authorized YouTube
imports, install the optional requirements from `backend` in the activated
Python environment and make Node.js available on `PATH`.

```sh
python -m pip install -r requirements-media.txt
python -m yt_dlp --version
```

Prepare accepts WAV, MP3, M4A, AAC, FLAC, OGG, MP4, MKV, WebM, and MOV.
FFprobe validates the actual container and streams. A project import prepares
a 16 kHz mono PCM WAV from the first audio track, preserving the source-relative
offset and duration. The preview uses the untouched original when its format
is browser-compatible and a separate playback file otherwise.

Open Prepare without a project or enable **Standalone converter mode** to
extract WAV, MP3, M4A, or FLAC. YouTube import accepts individual HTTPS video
links and requires confirmation that you are authorized to download. It uses
a single combined audio/video stream when offered. Playlist, livestream, and
sign-in workflows are outside this phase. [yt-dlp documentation](https://github.com/yt-dlp/yt-dlp#usage-and-options)

Imports are limited to 1 GiB and four hours. Successful imports and outputs
remain in the ignored `data/media/` directory under generated IDs, even
after the browser draft ends. Failed work is cleaned up, and the backend
checks for abandoned staging folders at startup. Keep completed media you
need before manually cleaning up the storage directory.

The loopback API uses the following contracts. Vite adds the `/api` prefix.

| Method and path | Result |
| --- | --- |
| `POST /media/upload?filename=…` | Import an `application/octet-stream` file and return metadata |
| `POST /media/youtube` | Import a single video from JSON fields `url` and `authorized` |
| `GET /media/{id}` | Inspect media metadata and streams |
| `POST /media/{id}/convert/{output}` | Prepare `speech` or convert to `wav`, `mp3`, `m4a`, or `flac` |
| `GET /media/{id}/playback` | Stream a preview with byte-range support |
| `GET /media/{id}/download/{output}` | Download prepared or converted audio |
| `GET /media/{id}/waveform` | Get compact waveform peaks from the prepared speech WAV |

## Segment a recording

Open Segment after preparing a project recording. Click the waveform or its
time ruler to seek. Use the playback toolbar to play, skip five seconds, change
speed, expand the source video, or zoom around the playhead. Split at Playhead
adds a boundary inside the current segment.

Turn on **Select Ranges** and drag in the waveform to add one or more ranges.
Overlapping or adjacent selections are combined. Add a range by time or edit
its bounds in the selection controls. Selecting a row exposes its segment
bounds. When you move a shared boundary, both neighboring segments update.
Time fields accept seconds or `HH:MM:SS.mmm`.

**Keep Selected** includes the selected ranges and excludes everything outside
them. **Exclude Selected** excludes those ranges and preserves the status of
the rest of the recording. Restore individual segments, use Keep All, or undo
and redo edits. The recording and prepared WAV stay intact.

Segments and selections belong to the current draft and media ID. Importing a
replacement starts with one included segment on the new timeline. This state
lasts for the browser session. Exclusion marks are used for editing decisions;
playback continues on the original timeline so excluded passages can be reviewed.

The backend scans the prepared WAV in blocks, caches 20 ms peak pairs, and
serves those peaks to the browser. The waveform draws the visible area and
uses the original media preview as its playback clock.

## Transcribe & Review

Open Transcribe & Review after preparing a project recording. The list shows
included segments in time order. Pick a project provider or override it for a
single segment. SaarAI is the initial default. Selecting Gemini sends the
requested range to Google, so use it for recordings you are authorized to send.

Transcribe one segment, select rows for a batch, or transcribe all pending
segments. Requests run one at a time. Use **Stop After Current** to let the
active request finish and release the queued rows. Busy and failed requests can
be retried, and changing providers leaves the previous transcript intact.
Replacing a transcript requires confirmation.

The source player seeks within the selected segment. The transcript is read-only
and stays with the draft across navigation. Changing a boundary invalidates
that segment's result. Replacing the recording starts a new review list.
Reloading the page clears the in-memory draft and results.

## Transcribe one segment through the API

Use `POST /transcriptions` directly on the loopback FastAPI server. Open
`http://127.0.0.1:8000/docs` to try the endpoint. Import media and prepare
its transcription WAV first. Substitute its media ID and the segment's
actual start and end times.

```json
{
  "media_id": "00000000-0000-0000-0000-000000000000",
  "segment_id": "segment-1",
  "start_ms": 1250,
  "end_ms": 18750,
  "provider": "hohe"
}
```

Choose `gemini`, `saarai`, or `hohe`. The interval includes the start
and excludes the end. The segment ID is a caller-supplied identifier echoed
in the result. HTTP 200 returns the request fields plus `model`, `text`,
`duration_seconds`, `processing_seconds`, `input_tokens`, and
`output_tokens`. Token counts are null when the provider supplies none.
Processing time uses the provider's existing measurement and excludes
endpoint extraction. For local models it also excludes model loading.

FFmpeg seeks within the prepared PCM WAV and writes only the requested
samples to a temporary WAV, at the same bit depth and sample rate. The
server removes the temporary clip when the request finishes. Run the
backend with one process to reuse the local model and enforce one local
transcription at a time. Gemini has two independent request slots. The API
returns 429 when the relevant slots are occupied or Gemini reports quota
exhaustion. Invalid ranges return 422 and unprepared media returns 409.

Hohe and SaarAI keep the established non-overlapping 20-second inference
chunks inside each requested segment. Each provider reads that segment into
RAM as float32 audio before decoding, requiring about 64 KB per second for
the waveform alone. For long recordings, use smaller user-defined ranges
when runtime, memory or retries matter. Very short clips may have too few
samples for the feature extractor.

Gemini uploads the extracted clip in SDK-managed chunks and waits
synchronously for one transcript per request.
Google documents an eight-hour model limit in verbatim mode and recommends
background processing for multi-hour recordings. This endpoint stays
synchronous. Smaller ranges keep requests within practical network,
quota, and timeout constraints. Set the Gemini API key in the backend
environment before starting FastAPI. [Gemini transcription guide](https://aistudio.google.com/docs/transcribe)

## Install on Windows x64

Use Python 3.12 x64 and PowerShell from the repository root. The Windows
benchmark uses `backend/.venv312` and the PyTorch CUDA 12.8 build.

```powershell
cd backend
py -3.12 -m venv .venv312
$python = ".\.venv312\Scripts\python.exe"
& $python -m pip install -r requirements-core.txt
```

For local transcription, install one PyTorch wheel build. The CUDA 12.8
build is the one used for the benchmark. Choose the CPU build for a machine
without a compatible NVIDIA setup.

```powershell
# NVIDIA CUDA 12.8
& $python -m pip install torch==2.11.0 --index-url https://download.pytorch.org/whl/cu128

# CPU-only alternative
# & $python -m pip install torch==2.11.0 --index-url https://download.pytorch.org/whl/cpu

& $python -m pip install --only-binary=numpy,kenlm-ex -r requirements-local.txt
& $python -m pip check
& $python -c "import kenlm, torch; print(torch.__version__, torch.cuda.is_available())"
```

The decoder release requires NumPy below 2.0. Use the pinned `kenlm-ex`
wheel for the `kenlm` module.

See the [PyTorch wheel instructions](https://pytorch.org/get-started/previous-versions/),
[NumPy release files](https://pypi.org/project/numpy/1.26.4/#files), and
[KenLM wheel files](https://pypi.org/project/kenlm-ex/0.2.1/#files).

## Install on macOS Apple Silicon

Use a native ARM64 terminal and native Python 3.12 on the M2. Both
requirements files and PyTorch 2.11.0 resolved for macOS ARM64 using wheels
only. Installation and inference still need to be verified on the Mac.

```sh
cd backend
python3.12 -c 'import platform; assert platform.machine() == "arm64"; print(platform.mac_ver()[0])'
python3.12 -m venv .venv312
source .venv312/bin/activate
python -m pip install -r requirements-core.txt
python -m pip install torch==2.11.0
python -m pip install --only-binary=numpy,kenlm-ex,soundfile -r requirements-local.txt
python -m pip check
python -c 'import kenlm, numpy, pyctcdecode, soundfile, torch, transformers; print(torch.__version__, "MPS built:", torch.backends.mps.is_built(), "MPS available:", torch.backends.mps.is_available())'
python -m unittest discover -s tests -v
```

PyTorch, NumPy and SoundFile publish ARM64 wheels. KenLM-ex 0.2.1 has a
CPython 3.12 universal2 wheel. Transformers and PyCTCDecode publish
platform-independent wheels, with native dependencies installed by pip.
Model operations and memory use still need validation on the M2. Check
MPS availability on the installed macOS version and start with a short
16 kHz mono WAV. [PyTorch MPS](https://docs.pytorch.org/docs/2.11/notes/mps.html),
[PyTorch wheels](https://pypi.org/project/torch/2.11.0/#files),
[SoundFile wheels](https://pypi.org/project/soundfile/0.14.0/#files),
[KenLM wheels](https://pypi.org/project/kenlm-ex/0.2.1/#files)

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

| Metric | Verified run on `test_10m_13m.wav` |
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

The first run downloads missing files for the pinned model revisions into
the Hugging Face cache.
After both models are cached, set `$env:HF_HUB_OFFLINE = "1"` before running
the commands again to verify offline operation. Local providers choose CUDA,
then MPS, then CPU based on availability. Set `STT_DEVICE` to `cpu`, `cuda`,
or `mps` to request a specific device. One local model and decoder stay
loaded per process until the next provider or device switch. Run repeated
calls in one Python process to exercise reuse. Enable Python INFO logging
to see the device, whether the model was reused, model load time, inference
and decoding time, and total request time. The result's
`processing_seconds` covers inference and decoding.

For Gemini, use a benchmark recording you are authorized to send to Google.
Enter the API key in the current PowerShell session and run the same command
with provider `gemini`. The text output is UTF-8 and stays in the ignored
`exports` directory.

```powershell
$env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new("", (Read-Host "Gemini API key" -AsSecureString)).Password
& $python -c $transcribe gemini $audio exports/gemini.txt
Remove-Item Env:GEMINI_API_KEY
```
