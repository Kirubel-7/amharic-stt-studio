# How Amharic STT Studio works

## Document preparation

Startup adds a nullable JSON text column named `document` to the projects
table in a transaction. Settings share the project revision and autosave
queue. The browser previews the desired snapshot immediately in `preview.ts`.
It requires an acknowledged revision before requesting a download and
checks it again before handing the file to the browser.

The export endpoint checks that revision against a single SQLite snapshot.
`documents.py` assembles a format-independent manuscript for all renderers
and generates the attachment in memory. The preview and manuscript use
included, transcribed segments in source order, filtered to reviewed by
default. Only missing or null corrections fall back to machine text.
Optional time ranges retain the original recording offsets. Excluded
segments also stay out of the warning counts.

## Project storage API

At backend startup, SQLite initializes `data/projects.sqlite3`. The
`projects` table stores an ID, title, creation and update timestamps,
revision, media ID, default provider and JSON segments. Segment records
include bounds, inclusion, provider override, optional original transcript
metadata, corrected text and review state.
Files remain in `data/media`. Each update is transactional and checks the
revision before committing. The ignored `data/` directory also covers SQLite
journal and sidecar files. The frontend saves project changes through this API.

React keeps the active project in memory while the backend persists it. Vite
proxies browser requests to one FastAPI process on loopback. The backend owns
the files and inference work.

## Media preparation

Prepare accepts WAV, MP3, M4A, AAC, FLAC, OGG, MP4, MKV, WebM, and MOV.
FFprobe validates the actual container and streams. A project import prepares
a 16 kHz mono PCM WAV from the first audio track, preserving the source-relative
offset and duration. The preview uses the untouched original when its format
is browser-compatible and a separate playback file otherwise.

Open Prepare without a project or enable **Standalone converter mode** to
extract WAV, MP3, M4A, or FLAC. YouTube import accepts individual HTTPS video
links. Only import media you have permission to download. The importer uses
a single combined audio/video stream when offered. Playlist, livestream, and
sign-in workflows are outside this phase. [yt-dlp documentation](https://github.com/yt-dlp/yt-dlp#usage-and-options)

Local uploads allow up to 5 GiB and YouTube imports up to 1 GiB.
Both have a four-hour limit. Successful imports and outputs
remain in the ignored `data/media/` directory under generated IDs, even
after the browser draft ends. Failed work is cleaned up, and the backend
checks for abandoned staging folders at startup. Keep completed media you
need before manually cleaning up the storage directory.

Two media operations can run at once. The backend resolves storage relative
to the code, discovers tools on PATH and passes argument lists to subprocesses.
It prefers the current interpreter's yt-dlp module and falls back to a PATH
executable. Temporary work lives in data/media/.staging on the same filesystem.
Startup cleanup targets work directories older than 24 hours.

## Segment a recording

Open Segment after preparing a project recording. Click the waveform or its
time ruler to seek. Use the playback toolbar to play, skip five seconds, change
speed, expand the source video, or zoom around the playhead. Split at Playhead
adds a boundary inside the current segment.

Drag on the waveform or choose **Select by time** to mark one or more ranges.
Overlapping or touching selections combine. **Include Selected** and
**Exclude Selected** change only the marked audio. Both preserve existing
cuts and leave all other inclusion decisions alone. To start with no included
audio on a fresh recording, exclude the initial segment first.

Click a segment row to seek to its start or click the waveform to seek within
a segment. Edit shared boundaries with the upper handles or enter times as
HH:MM:SS.mmm. Moving a boundary updates both neighbors. **Split by Duration**
divides the selected included segment into whole-minute and second intervals
and keeps any shorter final piece. Undo and redo treat the split as one edit.
The recording and prepared WAV stay intact.

Segments and selections belong to the current draft and media ID. Importing a
replacement starts with one included segment on the new timeline. This state
is restored when the project is reopened. Selections are temporary. Exclusion marks are used for editing decisions;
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

The source player seeks within the selected segment and offers playback speed
control. The original transcript remains separate from human corrections.
Editing moves a transcript to in review, and a user can mark it reviewed or
restore the original after confirmation. Successful re-transcription replaces
the original and clears the correction. Failed requests keep the previous
text and review state. Changing a boundary invalidates
that segment's result. Replacing the recording starts a new review list.
Completed results are restored on reopening. Active requests are not persisted.

## Transcription engine

FFmpeg seeks within the prepared PCM WAV and writes only the requested
samples to a temporary WAV, at the same bit depth and sample rate. The
server removes the temporary clip when the request finishes. Run the
backend with one process to reuse the local model and enforce one local
transcription at a time. Gemini has two independent request slots. The API
returns 429 when the relevant slots are occupied or Gemini reports quota
exhaustion. Invalid ranges return 422 and unprepared media returns 409.

Hohe and SaarAI default to non-overlapping 20-second inference chunks
inside each requested segment. Each provider reads that segment into
RAM as float32 audio before decoding, requiring about 64 KB per second for
the waveform alone. For long recordings, use smaller user-defined ranges
when runtime, memory or retries matter. Very short clips may have too few
samples for the feature extractor.

Gemini uploads the extracted clip in SDK-managed chunks and waits
synchronously for one transcript per request.
Google documents an eight-hour model limit in verbatim mode and recommends
background processing for multi-hour recordings. This endpoint stays
synchronous. Smaller ranges keep requests within practical network,
quota, and timeout constraints. [Gemini transcription guide](https://aistudio.google.com/docs/transcribe)

## Gemini credentials

`providers/credentials.py` serializes native credential operations with
a process-local lock. Each new Gemini provider and connection probe resolves
the stored application key first, then `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
An unreadable store allows environment fallback. A rejected key never triggers
a retry under another identity. Existing in-flight clients keep their key.

The application directly selects a platform-specific backend from the pinned
[keyring package](https://keyring.readthedocs.io/en/latest/). It bypasses
plugin selection and chained backends, rejects property overrides, checks
backend availability and verifies changes by reading the entry back.
Windows uses the pinned backend's single-target CredWrite helper with
local-machine persistence to avoid copying a replaced secret to a second
target. Review this private helper when upgrading keyring.

`app/cloud.py` uses the existing local-only dependency and sync handlers.
Secrets remain separate from response schemas, project storage and exports.
Validation errors discard the submitted input. The metadata probe sends the
key in a header over HTTPS with redirects disabled, a 5-second connect
timeout and a 10-second read timeout. Only a matching model name is accepted.
The API exposes fixed messages and discards remote response details.


## Model management

The registry in `backend/app/providers/__init__.py` pairs each provider
class with its display name, type and immutable capability metadata.
Project and transcription schemas share its `ProviderName` type.
`create_provider()` constructs the selected class on demand.
`GET /providers` uses `list_providers()` to read class constants
(`MODEL_ID` and optional `MODEL_REVISION`) without constructing providers,
checking credentials, selecting devices, accessing the model cache or
contacting external services. Settings groups registry entries by type and
offers implemented capabilities only. Review uses the same display names
with online/offline labels and falls back to stable IDs during outages.
The UI keeps settings drafts separate from status responses. While a local
operation runs it checks all local providers, matches the operation ID and
refreshes once more after completion to pick up model switches. Navigating
away cancels polling without cancelling backend work.

### Local lifecycle

`app/lifecycle.py` runs management operations on one background thread.
The API reserves the same nonblocking local slot used before segment
extraction, including during explicit downloads. Conflicting work is
rejected before submission. Gemini keeps independent admission slots.
The worker publishes the terminal result and releases admission together
under a short lock. Run one backend process. Operations are in memory and
cannot resume automatically after restart.

`LocalCTCProvider` uses one required-file list for cache inspection,
explicit downloads and automatic acquisition during loading. The Hub cache
lookup uses the exact revision and never fetches metadata. A complete cache
skips the download helper entirely. File presence and nonzero size cannot
guarantee content integrity. Status runs in a synchronous FastAPI handler
and reads the published model identity without waiting for inference.

The existing local lock protects downloads, switching, unloading and
the full decode, including calls outside the API. Preload and transcription
reuse the same instance only when model ID, revision and resolved device
match. An unavailable device fails before eviction. A switch releases the
old model before loading its replacement, so a failed load leaves an empty
slot for retry. Unload drops model and processor references, cleans the
decoder and asks CUDA or MPS to release unused cache. Allocator or driver
memory can remain. No operation deletes model files.

### Inference and caching

The existing SQLite database has a separate `inference_settings` table
keyed by provider ID. Missing rows use the immutable defaults from
`providers/inference.py`. The settings API shares the local admission slot
for writes. Reads stay available. Each preload or transcription takes one
validated snapshot under the local lock. Changes apply at the next use.
An explicit device on a successful API preload also updates that provider's
saved preference. Reset deletes the row without touching projects or files.

The saved device takes precedence over `STT_DEVICE`, then automatic selection.
An explicit `auto` skips the environment. Device changes reload weights only
if the resolved hardware changes. Chunk duration, batch size and beam width
apply in the loop. Alpha and beta changes call the existing decoder's
`reset_params`. Switching strategy or toggling KenLM replaces the decoder
while retaining the processor and acoustic model. Greedy decoding takes the
highest-scoring token per frame and uses the pinned CTC tokenizer to collapse
repetitions and blanks. It has no beam width or language-model weights.

Both providers default to CTC beam search with width 100. SaarAI loads its
saved four-gram decoder and UTF-8 unigrams with alpha 0.5 and beta 1.5 from
the pinned `language_model/attrs.json`. Hohe builds a five-gram KenLM decoder
with alpha 0.3 and beta 0.5 and removes control markers from text.
Without KenLM, SaarAI uses its saved alphabet and Hohe uses the ordered
tokenizer vocabulary. The pinned download manifest and dependency requirements
remain the same in all modes. No settings change model weights or revisions.

### Batched acoustic inference

The default batch size of 1 keeps the original single-waveform processor
call and decodes the full row of logits. Sizes 2 and 4 group consecutive
chunks within one segment. Each group makes one forward pass, including
the last group if it contains fewer chunks. Decoding runs separately in
input order with the same frozen settings. Hohe cleans the assembled text.
The admission slot and inference lock cover the entire request as before.

Both pinned models use Wav2Vec2-BERT CTC with a SeamlessM4T feature
extractor. The processor pads the batch on the right and returns stacked
features shaped `[batch, feature_frames, 160]` plus a feature attention
mask. The model receives that mask. Each row's mask sum passes through
Transformers' `_get_feat_extract_output_lengths`, the same conversion the
CTC head uses for loss lengths. Both current adapters have one convolution
with kernel 3, padding 1 and stride 2. For example, 25 valid stacked frames
yield 13 valid logit frames. Slice the time axis before greedy argmax or
beam decoding. Logit vocabulary sizes are 416 for Hohe and 411 for SaarAI.
Recheck this helper and the mask convention when upgrading Transformers.

Only the current batch's features and logits are needed. The complete input
waveform still resides in host memory. Larger groups may improve device
utilization, but padding costs work and peak memory rises with batch size
and chunk duration. Short segments may see no gain. Numerical differences
can change token choices. There is no cross-request batching or automatic
tuning. Allocation failures follow the existing eviction and cleanup path.

### Pinned revisions and cache reuse

- SaarAI/Amharic-ASR-v3 at 38d52c07a96e101b049c592b92c46876739c338c
- snapwre/hohe-asr-amharic at 217712df448adc0956b2d1b3f13bc30466c8733b

The first run downloads missing files for the pinned model revisions into
the Hugging Face cache.
After both models are cached, set `$env:HF_HUB_OFFLINE = "1"` before running
the commands again to verify offline operation. Automatic selection chooses CUDA,
then MPS, then CPU based on availability. One local model and its resources stay
loaded per process until the next provider or device switch. Run repeated
calls in one Python process to exercise reuse. Enable Python INFO logging
to see the device, whether the model was reused, model load time, inference
and decoding time, and total request time. The result's
`processing_seconds` covers inference and decoding.

See [setup and device checks](SETUP.md) and the [API contracts](API.md).
