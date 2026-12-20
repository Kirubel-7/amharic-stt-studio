import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router'
import {
  ArrowDownToLine, ArrowRight, AudioLines, FileAudio, FolderOpen, Link2, Upload, Video,
} from 'lucide-react'
import {
  cancelMedia, convertMedia, downloadUrl, formatDuration, formatSize, importYouTube, playbackUrl, uploadMedia,
} from './media'
import type { AudioFormat, Media, MediaAction, Preparation } from './media'
import { Badge, Button, EmptyState, Input, Progress } from './ui'

const formats: AudioFormat[] = ['wav', 'mp3', 'm4a', 'flac']
const extensions = '.wav,.mp3,.m4a,.aac,.flac,.ogg,.mp4,.mkv,.webm,.mov'
const empty: Preparation = {}

export function Prepare({ activeId, preparations, update }: {
  activeId?: string
  preparations: Record<string, Preparation>
  update: (key: string, changes: Partial<Preparation>) => void
}) {
  const [standaloneSelected, setStandalone] = useState(false)
  const [format, setFormat] = useState<AudioFormat>('wav')
  const [url, setUrl] = useState('')
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const standalone = !activeId || standaloneSelected
  const key = standalone ? 'standalone' : activeId
  const { media, conversion, pending, percent, error, cancel, cancelled, retry } = preparations[key] ?? empty
  const audio = media?.streams.find((stream) => stream.kind === 'audio')

  async function run(action: MediaAction) {
    if (pending) return
    const controller = new AbortController()
    const attempt = { token: crypto.randomUUID(), signal: controller.signal }
    let cancellation: Promise<boolean> | undefined
    let retryAction = action
    function stop() {
      if (attempt.signal.aborted) return
      update(key, { pending: 'Cancelling...', percent: undefined, cancel: undefined })
      controller.abort()
      cancellation = cancelMedia(attempt.token).then(() => true, () => false)
    }
    function report(pending: string, percent?: number) {
      if (!attempt.signal.aborted) update(key, { pending, percent })
    }
    update(key, { cancel: stop, retry: undefined, cancelled: false, error: undefined, percent: undefined,
      pending: typeof action === 'string' ? 'Downloading YouTube media...' : 'Checking local file...' })
    try {
      if (typeof retryAction === 'string' || retryAction instanceof File) {
        const source = typeof retryAction === 'string'
          ? await importYouTube(retryAction, report, attempt)
          : await uploadMedia(retryAction, report, attempt)
        attempt.signal.throwIfAborted()
        if (standalone || !source.streams.some(stream => stream.kind === 'audio')) {
          update(key, { media: source, conversion: undefined })
          return
        }
        retryAction = { source, output: 'speech', importing: true }
      }
      const { source, output, importing } = retryAction
      report(output === 'speech' ? 'Converting audio for transcription...' : 'Converting audio...')
      const converted = await convertMedia(source.id, output, attempt)
      attempt.signal.throwIfAborted()
      update(key, importing ? { media: source, conversion: converted } : { conversion: converted })
    } catch (error) {
      if (cancellation) {
        const confirmed = await cancellation
        update(key, { cancelled: confirmed, retry: retryAction,
          error: confirmed ? undefined : 'Could not confirm cancellation. The backend may still be working.' })
      } else {
        update(key, { retry: retryAction, error: error instanceof Error ? error.message : 'Media preparation failed.' })
      }
    } finally {
      update(key, { cancel: undefined, percent: undefined, pending: undefined })
    }
  }

  function importFile(file?: File) {
    if (file) void run(file)
  }

  function submitUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const videoUrl = url.trim()
    if (videoUrl) void run(videoUrl)
  }

  return (
    <main id="main" tabIndex={-1} className="content">
      <div className="page-heading">
        <div>
          <h1>Prepare Media</h1>
          <p>{standalone ? 'Import a recording and convert its audio.' : 'Import and preview a recording before segmenting.'}</p>
        </div>
        {activeId ? (
          <label className="prepare-mode">
            <input type="checkbox" checked={standalone} onChange={(event) => setStandalone(event.target.checked)} />
            Standalone converter mode
          </label>
        ) : <Link className="button" to="/projects"><FolderOpen size={15} /> Open a project</Link>}
      </div>

      {(pending || error || cancelled) && <div className="prepare-feedback">
        {pending && <div className="panel prepare-notice" role="status">
          <p>{pending}{percent != null && ` ${percent}%`}</p><Progress value={percent} label={pending} />
          {cancel && <Button onClick={cancel}>Cancel</Button>}
        </div>}
        {(error || cancelled) && <div className={error ? 'prepare-error' : 'panel prepare-notice'} role={error ? 'alert' : 'status'}>
          <p>{error || 'Media preparation cancelled.'}</p>
          {retry && <Button onClick={() => void run(retry)}>Retry</Button>}
        </div>}
      </div>}

      <div className="prepare-grid">
        <div className="prepare-column">
          <section className="panel prepare-card" aria-labelledby="source-title">
            <h2 id="source-title">Media source</h2>
            <div className={`drop-zone ${dragging && !pending ? 'drop-active' : ''}`}
              onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false)
              }}
              onDrop={(event) => {
                event.preventDefault()
                setDragging(false)
                importFile(event.dataTransfer.files[0])
              }}>
              <Upload size={24} aria-hidden="true" />
              <strong>Drop an audio or video file here</strong>
              <p>WAV, MP3, M4A, AAC, FLAC, OGG, MP4, MKV, WebM, MOV</p>
              <input type="file" accept={extensions} ref={fileInput} hidden onChange={(event) => {
                importFile(event.currentTarget.files?.[0])
                event.currentTarget.value = ''
              }} />
              <Button disabled={!!pending} onClick={() => fileInput.current?.click()}><FolderOpen size={15} /> Browse local file</Button>
            </div>
            <div className="source-divider">or import from YouTube</div>
            <form onSubmit={submitUrl}>
              <label className="field-label" htmlFor="video-url">YouTube video URL</label>
              <div className="url-row">
                <label className="url-control">
                  <Link2 size={16} aria-hidden="true" />
                  <Input id="video-url" type="url" required placeholder="https://www.youtube.com/watch?v=…" value={url}
                    onChange={(event) => setUrl(event.target.value)} disabled={!!pending} />
                </label>
                <Button type="submit" disabled={!!pending || !url.trim()}>Fetch Media</Button>
              </div>
            </form>
          </section>

          <section className="panel prepare-card" aria-labelledby="audio-title">
            <div className="prepare-card-heading">
              <h2 id="audio-title">{standalone ? 'Audio extraction & conversion' : 'Transcription audio'}</h2>
              {media && <Badge tone={audio ? 'success' : 'warning'}>{audio ? 'Audio track detected' : 'No audio track'}</Badge>}
            </div>
            {standalone ? (
              <>
                <label className="field-label" htmlFor="audio-format">Output audio format</label>
                <select id="audio-format" className="control audio-format" value={format} disabled={!!pending}
                  onChange={(event) => setFormat(event.target.value as AudioFormat)}>
                  {formats.map((value) => <option value={value} key={value}>{value.toUpperCase()}</option>)}
                </select>
                <div className="prepare-actions">
                  <Button primary disabled={!media || !audio || !!pending} onClick={() => {
                    if (media) void run({ source: media, output: format })
                  }}><AudioLines size={16} /> Extract &amp; Convert</Button>
                  {conversion && <a className="button" href={downloadUrl(conversion)}>
                    <ArrowDownToLine size={16} /> Download {conversion.format.toUpperCase()}
                  </a>}
                </div>
              </>
            ) : (
              <>
                <p>{!media ? 'Audio is prepared automatically after import.' : !audio
                  ? 'Import a recording with audio to prepare it for transcription.' : conversion
                    ? '16 kHz mono PCM WAV is ready on the source timeline.' : 'Audio is prepared as 16 kHz mono PCM WAV.'}</p>
                {media && audio && !conversion && !pending && !retry &&
                  <Button onClick={() => void run({ source: media, output: 'speech' })}>Retry audio preparation</Button>}
              </>
            )}
          </section>
        </div>

        <section className="panel prepare-card preview-card" aria-labelledby="preview-title">
          <div className="prepare-card-heading">
            <h2 id="preview-title">Imported media preview</h2>
            {media && <span className="media-duration">{!pending && !error && !cancelled && 'Ready · '}{formatDuration(media.duration_seconds)}</span>}
          </div>
          {media ? <MediaPreview key={media.id} media={media} /> :
            <EmptyState icon={<FileAudio size={25} />} title="No media imported" description="Browse for a file or fetch a YouTube video to preview it here." />}
          {!standalone && media && <div className="preview-footer">
            <span>{conversion ? 'Ready for segmentation' : 'Audio preparation required'}</span>
            {conversion && <Link className="button button-primary" to="/workspace/segment">Proceed to Segment <ArrowRight size={16} /></Link>}
          </div>}
        </section>
      </div>
    </main>
  )
}

function MediaPreview({ media }: { media: Media }) {
  const [playbackError, setPlaybackError] = useState(false)
  const player = {
    controls: true, preload: 'metadata', src: playbackUrl(media.id),
    'aria-label': `Play ${media.name}`, onError: () => setPlaybackError(true),
  }
  return (
    <>
      {media.playback_kind === 'video' ? <video {...player} playsInline /> :
        <div className="audio-preview"><AudioLines size={34} aria-hidden="true" /><audio {...player} /></div>}
      {playbackError && <p role="alert" className="prepare-error">Playback is unavailable. Check the backend and reopen Prepare to retry.</p>}
      <div className="media-info">
        <h3 dir="auto">{media.name}</h3>
        <p>{media.format.toUpperCase()} · {formatSize(media.size_bytes)}</p>
        <ul>
          {media.streams.map((stream) => (
            <li key={stream.index}>
              {stream.kind === 'video' ? <Video size={15} /> : <AudioLines size={15} />}
              <span>{stream.kind === 'video' ? 'Video' : 'Audio'} · {stream.codec.toUpperCase()}
                {stream.width && stream.height ? ` · ${stream.width} × ${stream.height}` : ''}
                {stream.sample_rate ? ` · ${stream.sample_rate / 1000} kHz` : ''}
                {stream.channels ? ` · ${stream.channels === 1 ? 'mono' : `${stream.channels} channels`}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </>
  )
}
