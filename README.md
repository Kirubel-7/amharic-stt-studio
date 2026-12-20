# Amharic STT Studio

Turn Amharic audio and video into text. Prepare a recording, select the parts
you need on a waveform, then transcribe one segment or a batch. Listen back
alongside the transcript.

SaarAI and Hohe run locally without an API key. Gemini is optional and sends
the selected audio to Google. You can also convert media without a project.

## Get started

The internal alpha targets Windows 11 x64, Apple Silicon macOS and Ubuntu
24.04 x86-64. Windows and Ubuntu CPU compatibility have been tested.
macOS M2 runtime verification is pending.

Install native Python 3.12, Node.js 22.12+ with npm 10+, FFmpeg and FFprobe.
See [platform setup](docs/SETUP.md) for prerequisites and troubleshooting.

From the repository root, run setup once. Use the second command whenever
you want to start Studio.

**Windows PowerShell**

```powershell
.\scripts\setup.ps1
.\scripts\start.ps1
```

**macOS or Ubuntu**

```sh
sh scripts/setup.sh
sh scripts/start.sh
```

Open the **Studio ready** URL (normally http://127.0.0.1:5173). Create a
project and import a short recording in **Prepare**. The first local
transcription may download large model files. Press Ctrl+C in the terminal
to stop both services.

## Alpha limitations

Projects and reviewed transcripts are saved locally. Preview and download
TXT, Markdown, DOCX or PDF in Export. PDF preview uses the browser PDF viewer. Generation runs offline with bundled Noto Sans Ethiopic fonts (see backend/app/fonts/OFL.txt). Local uploads allow up to 5 GiB and YouTube imports up to 1 GiB.
Both have a four-hour limit. Keep both servers on
loopback for private testing.

[Setup, keys and SSH access](docs/SETUP.md) · [Architecture and workflow](docs/ARCHITECTURE.md) · [Backend API](docs/API.md)
