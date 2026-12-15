# Amharic STT Studio

Turn Amharic audio and video into text. Prepare a recording, select the parts
you need on a waveform, then transcribe one segment or a batch. Listen back
alongside the transcript.

SaarAI and Hohe run locally without an API key. Gemini is optional and sends
the selected audio to Google. You can also convert media without a project.

## Get started

The internal alpha targets Windows 11 x64, Apple Silicon macOS and Ubuntu
24.04 x86-64. Windows has been tested. Mac and Ubuntu runtime checks are pending.

Install native Python 3.12, Node.js 22.12+ with npm 10+, FFmpeg and FFprobe.
See [platform setup](docs/SETUP.md) for prerequisites and troubleshooting.

From the repository root, run setup and start the backend in one terminal.

**Windows PowerShell**

```powershell
.\scripts\setup.ps1
cd backend
.\.venv312\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

**macOS or Ubuntu**

```sh
sh scripts/setup.sh
cd backend
.venv312/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

In a second terminal at the repository root, start the frontend.

```sh
cd frontend
npm run dev -- --host 127.0.0.1
```

Open the local URL printed by Vite. Create a project and import a short
recording in **Prepare**. The first local transcription may download large
model files.

## Alpha limitations

**Reloading clears project drafts and transcripts.** Imported media stays on
disk. Transcripts are read-only. Human correction and project export are
planned. Imports are limited to 1 GiB and four hours. Keep both servers on
loopback for private testing.

[Setup, keys and SSH access](docs/SETUP.md) · [Architecture and workflow](docs/ARCHITECTURE.md) · [Backend API](docs/API.md)
