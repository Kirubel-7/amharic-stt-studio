# Local API

## Projects

Project storage is available through loopback-only endpoints.

- `POST /projects` creates a project and returns HTTP 201.
- `GET /projects` lists projects, newest update first.
- `GET /projects/{id}` retrieves a project.
- `PUT /projects/{id}` replaces its content using the supplied `revision`.
- `GET /projects/{id}/export?revision=N` downloads the saved revision using
  its format and a UTF-8 attachment filename. A stale revision returns 409,
  a missing project returns 404 and an empty selection returns 422.

Create and update accept an optional `document` object. Omitting it on
update preserves existing settings. Older projects use the project title
and the following defaults (shown for a project named Interview).

```json
{"title":"Interview","author":"","inclusion":"reviewed","timestamps":false,"format":"txt"}
```

The document title is required inside this object. Title and author can
each contain up to 200 characters. A blank title falls back to the project
title and a blank author is omitted. Use `reviewed` or `all` for inclusion
and `txt`, `md` or `docx` for UTF-8 plain text, UTF-8 Markdown or Word.

Create and update bodies have `title`, optional `media_id`, optional
`default_provider` (gemini, saarai or hohe, default saarai), and a
`segments` array. Updates additionally require the current integer
`revision`. A successful update increments the revision. A stale revision
returns 409, a missing project or media returns 404, and malformed input
returns 422. The response includes the UUID `id`, UTC `created_at` and
`updated_at`, revision and the content fields.

Each segment has a unique string `id`, integer `start_ms` and `end_ms`,
boolean `included`, optional provider override `provider`, and optional
`transcript`. Optional `corrected_text` holds human edits separately from
the original transcript text. Optional `review_state` is `transcribed`,
`in_review`, or `reviewed`. Both are null without a transcript. Older
records without these fields are interpreted as uncorrected and transcribed.
Segments must be ordered, non-overlapping and within the
associated media duration. A transcript contains the transcription endpoint's
response fields and must match the project media, segment ID and boundaries.
Send a null transcript after changing its media or boundaries. Unknown
fields, including credentials, selections and request queues, are rejected.

```json
{"title":"Interview","media_id":null,"default_provider":"saarai","segments":[]}
```

Updates use the same shape with an additional field such as `"revision": 1`.
Clients must handle 409 explicitly and avoid silently overwriting newer data.

Use http://127.0.0.1:8000 directly or the Vite proxy at /api. GET /health
returns {"status":"ok"}. Media and transcription routes require loopback
clients, hosts and local origins. Cross-site requests are rejected.
See [interactive schemas](http://127.0.0.1:8000/docs) while FastAPI runs.

## Media

| Method and path | Result |
| --- | --- |
| `POST /media/upload?filename=…` | Import an `application/octet-stream` file and return metadata |
| `POST /media/youtube` | Import a single video from the JSON field `url` |
| `GET /media/{id}` | Inspect media metadata and streams |
| `POST /media/{id}/convert/{output}` | Prepare `speech` or convert to `wav`, `mp3`, `m4a`, or `flac` |
| `GET /media/{id}/playback` | Stream a preview with byte-range support |
| `GET /media/{id}/download/{output}` | Download prepared or converted audio |
| `GET /media/{id}/waveform` | Get compact waveform peaks from the prepared speech WAV |

Upload and YouTube import return HTTP 201 with the same JSON as metadata.
Fields include id (UUID), name, source (local or youtube), duration_seconds,
size_bytes, format, streams, playback_kind, playback_mime and playback_uses_original.
Streams contain index, kind, codec and optional channels, sample_rate, width and
height. YouTube requires a single HTTPS video URL.

Conversion returns media_id, output, format and size_bytes. Prepare speech
before waveform or transcription requests. Waveform returns interval_ms (20)
and peaks (base64 signed 8-bit minimum/maximum pairs). Playback and download
also accept HEAD.

Example using a local WAV in a POSIX shell. Replace MEDIA_ID with the returned id.

```sh
curl --data-binary @sample.wav -H 'Content-Type: application/octet-stream' \
  'http://127.0.0.1:8000/media/upload?filename=sample.wav'
curl -X POST http://127.0.0.1:8000/media/MEDIA_ID/convert/speech
```

## Discover providers

`GET /providers` returns a JSON array with one entry each for `gemini`,
`hohe` and `saarai`. Use `id` in project and transcription requests.
`model_id` identifies the actual model. Cloud revisions are null for Gemini.
The endpoint accepts loopback requests only and requires no credentials.

Example array entry

```json
{
  "id": "gemini",
  "display_name": "Gemini",
  "model_id": "gemini-transcribe-1",
  "provider_type": "cloud",
  "model_revision": null,
  "capabilities": {
    "download": "unsupported",
    "preload": "unsupported",
    "unload": "unsupported",
    "device_selection": "unsupported",
    "api_key_configuration": "implemented",
    "connection_test": "planned",
    "advanced_inference": "unsupported"
  }
}
```

Each capability is `implemented` (available today), `planned` (intended
for future support) or `unsupported` (outside the provider's current plan).
Hohe and SaarAI implement download, preload, unload and device selection.
Both local providers also implement advanced inference settings. Gemini implements credential
configuration and a metadata connection test. Discovery remains static.

## Configure Gemini

These loopback-only routes apply to the backend OS account across all projects.
Send keys only in the JSON body. Never include credentials in URLs or logs.

| Method and path | Behavior |
| --- | --- |
| `GET /providers/gemini/config` | Read effective configuration without contacting Google. |
| `PUT /providers/gemini/credentials` | Save or replace the application key using the system credential store. |
| `DELETE /providers/gemini/credentials` | Remove only the stored application key. Safe to repeat when the store is accessible. |
| `POST /providers/gemini/test-connection` | Check metadata access using the effective credential. No body required. |

PUT accepts `{"api_key":"<key>"}` with no extra fields. The body limit is
4096 bytes. The trimmed key must contain 1–512 printable non-space ASCII
characters. Invalid input returns a sanitized 422. Saving does not test the key.
PUT and DELETE return 503 if the change cannot be verified. Unlock the store
and check configuration before retrying.

GET, PUT and DELETE return 200 with the same fields. For example, after
deleting a stored credential with an environment key still active,

```json
{
  "configured": true,
  "credential_source": "GEMINI_API_KEY",
  "secure_storage_available": true,
  "model_id": "gemini-transcribe-1",
  "provider_type": "cloud"
}
```

The source is `stored`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` or `none`, in priority
order. Availability reflects a successful store read. Writes can still be
denied. A configured key may be invalid or lack permissions.

Successful metadata check (200)

```json
{
  "model_id": "gemini-transcribe-1",
  "credential_source": "stored",
  "check": "model_metadata",
  "transcription_verified": false
}
```

The probe uses Google's [models.get](https://aistudio.google.com/api-reference/models/get-model).
It neither uploads audio nor runs inference. A 404 can mean the model is
unavailable through this metadata endpoint. It cannot establish whether
Interactions transcription would succeed. Missing credentials return 409,
rejected requests 400, invalid credentials 401, denied access 403, quota
limits 429, connectivity or unexpected responses 502 and timeouts 504.

## Manage local models

All routes require loopback access. Replace `hohe` with `saarai` for SaarAI.

| Request | Behavior |
| --- | --- |
| `GET /providers/hohe/status` | Inspect pinned files, active runtime and latest Hohe operation without loading or downloading. |
| `POST /providers/hohe/download` | Fetch missing or empty files into the Hugging Face cache. |
| `POST /providers/hohe/preload` | Ensure files exist and initialize or reuse the processor, decoder and acoustic model. |
| `POST /providers/hohe/unload` | Release Hohe if active. Leaves other providers and cached files alone. |

Preload accepts an optional JSON body such as `{"device":"cpu"}`.
Omit the device to use the saved preference, then `STT_DEVICE`, then `auto`. Explicit `auto`
chooses CUDA, MPS, then CPU. Explicit `cuda`, `mps` or `cpu` never falls back.
A successful preload with an explicit device saves that preference for
subsequent preloads and transcriptions. Failed loads leave preferences unchanged.

Every accepted POST returns 202 with an operation. For example,

```json
{"id":"0758bb51-0ba2-421b-bbda-16bea26a6517","action":"download","state":"running","error":null}
```

Poll the provider's status for the same ID until `succeeded` or `failed`.
On failure, follow `error` and retry the POST. Only the latest operation
per provider is retained, and a backend restart clears operation history.

```json
{
  "provider_id": "hohe",
  "download_state": "incomplete",
  "cached_files": 3,
  "required_files": 8,
  "cache_error": null,
  "runtime_state": "unloaded",
  "active_model": null,
  "operation": {
    "id": "0758bb51-0ba2-421b-bbda-16bea26a6517",
    "action": "download",
    "state": "running",
    "error": null
  }
}
```

Download state is `missing`, `incomplete`, `ready`, or `unknown` when the cache
cannot be inspected. Counts measure nonempty files, not bytes or time.
Runtime state is `loaded` or `unloaded` for the requested provider.
`active_model` reports the process-wide `model_id`, `revision` and actual
`device` even when a different provider is loaded. Initially `operation` is null.

Duplicate in-flight downloads return the same operation. Other conflicts
return 409. Local transcription returns 429 while a lifecycle operation holds
the slot. Cloud providers return 400, unknown IDs 404, invalid device names
422 and disallowed origins 403. Unavailable hardware fails the accepted
operation asynchronously. Worker startup failure returns 503.

## Local inference settings

Use `hohe` or `saarai` as the provider ID. These loopback-only routes
apply across projects. All three return 200 with the same response shape.

| Method and path | Behavior |
| --- | --- |
| `GET /providers/{provider_id}/settings` | Read current settings, defaults, effective device preference and constraints. |
| `PUT /providers/{provider_id}/settings` | Replace preferences. Omitted fields take provider defaults. |
| `POST /providers/{provider_id}/settings/reset` | Remove the saved row and restore defaults, including device inheritance. |

Example PUT body for Hohe

```json
{
  "device": "cpu",
  "chunk_seconds": 10,
  "batch_size": 1,
  "strategy": "beam",
  "language_model": true,
  "beam_width": 80,
  "alpha": 0.3,
  "beta": 0.5
}
```

| Field | Valid values | Default |
| --- | --- | --- |
| `device` | `null` inherits the environment. Explicit `auto`, `cpu`, `cuda`, `mps` override it. | `null` |
| `chunk_seconds` | Integer 5–30, non-overlapping windows | 20 |
| `batch_size` | Integer 1, 2 or 4 consecutive chunks per acoustic forward pass | 1 |
| `strategy` | `beam` or `greedy` | `beam` |
| `language_model` | Boolean. Must be false for greedy. | true |
| `beam_width` | Integer 2–200 for beam search | 100 |
| `alpha` | Language-model score weight, 0–2 | Hohe 0.3, SaarAI 0.5 |
| `beta` | Word insertion bonus, −2 to 3 | Hohe 0.5, SaarAI 1.5 |

Use `{"strategy":"greedy","language_model":false}` for greedy CTC, or
`{"language_model":false}` for beam search without KenLM. Omit inactive
parameters or pass null. Active beam and language-model parameters set to
null resolve to provider defaults. Unknown fields, incompatible combinations
and invalid ranges return 422. The request limit is 4096 bytes.

Responses contain `provider_id`, `current`, `defaults`, `effective_device` and
`constraints`. The latter includes JSON Schema properties under `parameters`,
plus `beam_only` and `requires_language_model` field lists. The effective
device is the resolved preference before hardware detection, or null for
an invalid environment value. Use `/status` for the actual loaded device.
Saving settings does not load, download or evict a model. Hardware checks
run on the next preload or transcription.

Writes return 409 during local lifecycle work or transcription. Storage
errors return 503. Gemini settings return 400 and unknown IDs return 404.

For example, send `{"batch_size":2}` to `PUT /providers/hohe/settings` to
use pairs of chunks with all other defaults. To retain custom choices, edit
the `current` object from GET and send that whole object as the PUT body.
The allowed values are in `constraints.parameters.batch_size.enum`.
Changes apply on the next transcription without reloading a compatible model.

Batching only groups chunks from the same segment. Larger batches may
improve throughput on some devices but use more memory. A partial final
batch runs at its actual size. Local inference allocation failures return
503. Reduce `batch_size` or `chunk_seconds` and retry. Studio never reduces
the setting automatically or retries a failed batch.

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
endpoint extraction. Local timing also excludes model loading.

Send JSON with a nonblank segment_id of at most 128 characters. Times are
integer milliseconds with 0 <= start_ms < end_ms within the prepared audio.
The transcription and YouTube JSON bodies are limited to 4096 bytes.

## Errors

Read the JSON detail field, which may be a message or a list of validation
issues. Correct the request before retrying a validation failure.

- 403 indicates a rejected host, client or origin. 404 indicates missing media or output.
- 408 indicates an interrupted upload, 413 an oversized request and 415 an incorrect upload content type.
- 409 requires speech preparation. 422 covers invalid fields, audio or ranges.
- 429 indicates busy transcription slots or Gemini quota limits. Wait before retrying.
- 502 covers provider or download failures. 503 includes busy media workers,
  missing tools, unavailable models and missing or denied credentials.
- 504 indicates a tool timeout. For 507 check storage permissions and free space.
