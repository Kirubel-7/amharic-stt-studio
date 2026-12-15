import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Link } from 'react-router'
import {
  ArrowDownToLine, ArrowRight, AudioLines, FileAudio, FolderOpen, Link2, Upload, Video,
} from 'lucide-react'
import {
  convertMedia, downloadUrl, formatDuration, formatSize, importYouTube, playbackUrl, uploadMedia,
} from './media'
import type { AudioFormat, Media, Output, Preparation } from './media'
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
  const [authorized, setAuthorized] = useState(false)
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const standalone = !activeId || standaloneSelected
  const key = standalone ? 'standalone' : activeId
  const { media, conversion, pending, error } = preparations[key] ?? empty
  const audio = media?.streams.find((stream) => stream.kind === 'audio')

  async function convert(source: Media, output: Output) {
    update(key, { pending: output === 'speech' ? 'Preparing transcription audio…' : 'Converting audio…', error: undefined })
    try {
      update(key, { conversion: await convertMedia(source.id, output) })
    } catch (error) {
      update(key, { error: error instanceof Error ? error.message : 'Audio preparation failed.' })
    } finally {
      update(key, { pending: undefined })
    }
  }

  async function importMedia(load: () => Promise<Media>, message: string) {
    if (pending) return
    update(key, { pending: message, error: undefined })
    try {
      const source = await load()
      update(key, { media: source, conversion: undefined })
      if (!standalone && source.streams.some((stream) => stream.kind === 'audio')) {
        await convert(source, 'speech')
      }
    } catch (error) {
      update(key, { error: error instanceof Error ? error.message : 'Media import failed.' })
    } finally {
      update(key, { pending: undefined })
    }
  }

  function importFile(file?: File) {
    if (file) void importMedia(() => uploadMedia(file), 'Importing and inspecting media…')
  }

  function submitUrl(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (authorized && url.trim()) void importMedia(() => importYouTube(url.trim()), 'Retrieving and inspecting YouTube media…')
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

      {(pending || error) && <div className="prepare-feedback">
        {pending && <div className="panel prepare-notice" role="status">
          <p>{pending}</p><Progress label={pending} />
        </div>}
        {error && <div className="prepare-error" role="alert">{error}</div>}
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
                    onChange={(event) => { setUrl(event.target.value); setAuthorized(false) }} disabled={!!pending} />
                </label>
                <Button type="submit" disabled={!!pending || !url.trim() || !authorized}>Fetch Media</Button>
              </div>
              {url.trim() && <label className="authorization">
                <input type="checkbox" checked={authorized} disabled={!!pending} onChange={(event) => setAuthorized(event.target.checked)} />
                I’m authorized to download this media.
              </label>}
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
                    if (media) void convert(media, format)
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
                {media && audio && !conversion && !pending &&
                  <Button onClick={() => void convert(media, 'speech')}>Retry audio preparation</Button>}
              </>
            )}
          </section>
        </div>

        <section className="panel prepare-card preview-card" aria-labelledby="preview-title">
          <div className="prepare-card-heading">
            <h2 id="preview-title">Imported media preview</h2>
            {media && <span className="media-duration">{formatDuration(media.duration_seconds)}</span>}
          </div>
          {media ? <MediaPreview key={media.id} media={media} /> :
            <EmptyState icon={<FileAudio size={25} />} title="No media imported" description="Browse for a file or fetch an authorized YouTube video to preview it here." />}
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
