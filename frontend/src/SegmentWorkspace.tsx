import { useEffect, useId, useRef, useState } from 'react'
import { TimestampInput } from './TimestampInput'
import type { FormEvent } from 'react'
import { Link } from 'react-router'
import {
  AudioLines, Check, ChevronDown, FastForward, MousePointer2, Pause, Play, Redo2,
  Rewind, ScanLine, Scissors, Undo2, Video, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { formatDuration, playbackUrl } from './media'
import type { Preparation } from './media'
import {
  adjustSegment, applyRanges, commitSegments, createSegmentDraft, normalizeRanges,
  parseTimestamp, redoSegments, splitAt, timestamp, timestampRangeError, undoSegments, validRange,
} from './segments'
import type { SegmentDraft, TimeRange } from './segments'
import { Badge, Button, Dialog, EmptyState, Progress } from './ui'
import { Waveform } from './Waveform'
import type { Peaks } from './Waveform'

export function SegmentWorkspace({ preparation, saved, onChange }: {
  preparation?: Preparation; saved?: SegmentDraft; onChange: (draft: SegmentDraft) => void
}) {
  const media = preparation?.media
  if (!media || preparation.conversion?.output !== 'speech') {
    return <main id="main" tabIndex={-1} className="content">
      <div className="page-heading"><h1>Segment Audio</h1></div>
      <section className="panel"><EmptyState icon={<Scissors size={25} />} title="Prepare a recording first"
        description="Import a project recording and prepare its audio to open the timeline.">
        <Link to="/workspace/prepare" className="button button-primary">Go to Prepare</Link>
      </EmptyState></section>
    </main>
  }
  const duration = Math.max(1, Math.round(media.duration_seconds * 1000))
  const matching = saved?.mediaId === media.id ? saved : undefined
  return <SegmentEditor key={media.id} duration={duration}
    draft={matching ?? createSegmentDraft(media.id, duration)} onChange={onChange}
    replaced={!!saved && !matching} isVideo={media.playback_kind === 'video'} />
}

function SegmentEditor({ draft, duration, isVideo, replaced, onChange }: {
  draft: SegmentDraft; duration: number; isVideo: boolean; replaced: boolean
  onChange: (draft: SegmentDraft) => void
}) {
  const player = useRef<HTMLMediaElement | null>(null)
  const [position, setPosition] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [videoOpen, setVideoOpen] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [speed, setSpeed] = useState(1)
  const [selecting, setSelecting] = useState(false)
  const [selectionIndex, setSelectionIndex] = useState(0)
  const [addByTime, setAddByTime] = useState(false)
  const [confirmKeep, setConfirmKeep] = useState(false)
  const [message, setMessage] = useState('')
  const [playbackError, setPlaybackError] = useState('')
  const [peakResult, setPeakResult] = useState<{ peaks?: Peaks; error?: string }>()
  const [peakAttempt, setPeakAttempt] = useState(0)
  const { mediaId, segments, selections } = draft
  const included = segments.filter((segment) => segment.included)
  const includedMs = included.reduce((sum, segment) => sum + segment.endMs - segment.startMs, 0)
  const selected = segments.find(({ id }) => id === draft.selectedId)
  const currentRangeIndex = Math.min(selectionIndex, selections.length - 1)
  const chosenRange = selections[currentRangeIndex]
  const canSplit = segments.some((segment) => segment.startMs < position && position < segment.endMs)
  const maxZoom = Math.max(32, 2 ** Math.ceil(Math.log2(duration / 15000)))

  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const response = await fetch(`/api/media/${mediaId}/waveform`, { signal: controller.signal })
        if (!response.ok) {
          const body: { detail?: string } | null = await response.json().catch(() => null)
          throw new Error(body?.detail ?? 'Could not load the waveform. Check that the local backend is running.')
        }
        const body: { interval_ms: number; peaks: string } = await response.json()
        if (!Number.isInteger(body.interval_ms) || body.interval_ms <= 0 || !body.peaks) {
          throw new Error('The waveform response was invalid.')
        }
        const decoded = atob(body.peaks)
        const samples = Int8Array.from(decoded, (char) => char.charCodeAt(0))
        if (!controller.signal.aborted) setPeakResult({ peaks: { intervalMs: body.interval_ms, samples } })
      } catch (error) {
        if (!controller.signal.aborted) setPeakResult({ error: error instanceof Error ? error.message : 'Could not load waveform.' })
      }
    }
    void load()
    return () => controller.abort()
  }, [mediaId, peakAttempt])

  function seek(ms: number) {
    const element = player.current
    const target = Math.max(0, Math.min(duration, ms))
    if (element) {
      element.currentTime = Math.min(Number.isFinite(element.duration) ? element.duration : Infinity, target / 1000)
      setPosition(Math.min(duration, Math.round(element.currentTime * 1000)))
    }
  }

  async function togglePlayback() {
    const element = player.current
    if (!element) return
    if (!element.paused) element.pause()
    else {
      setPlaybackError('')
      try { await element.play() }
      catch { setPlaybackError('Playback could not start. Check the media connection and try again.') }
    }
  }

  function addRange(range: TimeRange) {
    if (!validRange(range.startMs, range.endMs, duration)) {
      setMessage('Enter a start and end on the timeline, with the end after the start.')
      return
    }
    const combined = normalizeRanges([...selections, range], duration)
    setSelectionIndex(combined.findIndex((entry) => entry.startMs <= range.startMs && entry.endMs >= range.endMs))
    onChange({ ...draft, selections: combined })
    setMessage('')
    setAddByTime(false)
  }

  function editRange(index: number, range: TimeRange) {
    if (!validRange(range.startMs, range.endMs, duration)) {
      setMessage('A selection must stay inside the recording and have a positive length.')
      return
    }
    const combined = normalizeRanges(selections.map((entry, i) => i === index ? range : entry), duration)
    setSelectionIndex(combined.findIndex((entry) => entry.startMs <= range.startMs && entry.endMs >= range.endMs))
    onChange({ ...draft, selections: combined })
    setMessage('')
  }

  function editSegment(id: string, range: TimeRange) {
    const next = adjustSegment(segments, id, range.startMs, range.endMs)
    const unchanged = selected?.id === id && selected.startMs === range.startMs && selected.endMs === range.endMs
    if (next === segments && !unchanged) {
      setMessage('This boundary must leave both neighboring segments with positive lengths.')
      return
    }
    setMessage('')
    onChange(commitSegments(draft, next))
  }

  function markSelections(mode: 'keep' | 'exclude') {
    onChange({ ...commitSegments(draft, applyRanges(segments, selections, mode)), selections: [] })
    setConfirmKeep(false)
    setMessage('')
  }

  const playerProps = {
    preload: 'metadata' as const, src: playbackUrl(mediaId),
    onPlay: () => setPlaying(true), onPause: () => setPlaying(false), onEnded: () => setPlaying(false),
    onTimeUpdate: () => setPosition(Math.min(duration, Math.round((player.current?.currentTime ?? 0) * 1000))),
    onError: () => { setPlaying(false); setPlaybackError('The source preview could not be loaded. Check the local backend.') },
  }

  return <main id="main" tabIndex={-1} className="content segment-content">
    <div className="page-heading segment-heading">
      <div><h1>Segment Audio</h1><p>Split at the playhead or select ranges to keep or exclude.</p></div>
    </div>
    {replaced && <p className="panel prepare-notice" role="status">This project has a new recording. Its timeline starts with one included segment.</p>}
    <section className="panel segment-panel" aria-label="Playback">
      <div className="segment-toolbar">
        <div className="segment-controls">
          {isVideo && <Button aria-expanded={videoOpen} onClick={() => setVideoOpen(!videoOpen)}>
            <Video size={16} /> Video <ChevronDown size={14} />
          </Button>}
          <Button aria-label="Rewind 5 seconds" onClick={() => seek(position - 5000)}><Rewind size={15} /></Button>
          <Button primary aria-label={playing ? 'Pause' : 'Play'} onClick={() => void togglePlayback()}>
            {playing ? <Pause size={16} /> : <Play size={16} />}
          </Button>
          <Button aria-label="Forward 5 seconds" onClick={() => seek(position + 5000)}><FastForward size={15} /></Button>
          <span className="segment-time"><strong data-testid="playback-time">{timestamp(position)}</strong> / {timestamp(duration)}</span>
        </div>
        <div className="segment-controls">
          <label className="segment-speed">Speed <select aria-label="Playback speed" value={speed} onChange={(event) => {
            const rate = Number(event.target.value)
            setSpeed(rate)
            if (player.current) player.current.playbackRate = rate
          }}>
            {[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
          </select></label>
          <div className="segment-controls zoom-controls" aria-label="Waveform zoom">
            <Button aria-label="Zoom out" disabled={zoom === 1} onClick={() => setZoom(Math.max(1, zoom / 2))}><ZoomOut size={15} /></Button>
            <Button aria-label="Fit to recording" disabled={zoom === 1} onClick={() => setZoom(1)}><ScanLine size={15} /></Button>
            <Button aria-label="Zoom in" disabled={zoom >= maxZoom} onClick={() => setZoom(Math.min(maxZoom, zoom * 2))}><ZoomIn size={15} /></Button>
          </div>
          <Button disabled={!canSplit} onClick={() => onChange(commitSegments(draft, splitAt(segments, position)))}>
            <Scissors size={15} /> Split at Playhead
          </Button>
          <Button aria-label="Undo segmentation" disabled={!draft.past.length} onClick={() => { setMessage(''); onChange(undoSegments(draft)) }}><Undo2 size={15} /></Button>
          <Button aria-label="Redo segmentation" disabled={!draft.future.length} onClick={() => { setMessage(''); onChange(redoSegments(draft)) }}><Redo2 size={15} /></Button>
        </div>
      </div>
      {isVideo ? <video {...playerProps} ref={(element) => { player.current = element }}
        className={videoOpen ? 'segment-video' : 'hidden'} playsInline aria-label="Segment video preview" />
        : <audio {...playerProps} ref={(element) => { player.current = element }} hidden />}
      {playbackError && <p role="alert" className="prepare-error">{playbackError}</p>}
    </section>

    <section className="panel segment-panel" aria-label="Timeline">
      <div className="segment-toolbar segment-legend">
        <div className="segment-controls">
          <span><i className="legend-included" /> Included</span>
          <span><i className="legend-excluded" /> Excluded</span>
          <span><i className="legend-selection" /> Selected range</span>
        </div>
        <div className="segment-controls">
          {selecting && <Button onClick={() => setAddByTime(!addByTime)}>Add by time</Button>}
          <Button aria-pressed={selecting} primary={selecting} onClick={() => {
            setSelecting(!selecting)
            if (selecting) setAddByTime(false)
          }}><MousePointer2 size={15} /> Select Ranges</Button>
        </div>
      </div>
      {selecting && <p className="segment-hint">Drag across the waveform to add a range. Drag again to add another; overlapping ranges are combined.</p>}
      {addByTime && <RangeFields duration={duration} label="New range" range={{ startMs: position, endMs: Math.min(position + 5000, duration) }} save={addRange} />}
      {!peakResult && <div className="segment-wave-status" role="status"><AudioLines size={15} /> Loading waveform <Progress label="Loading waveform" /></div>}
      {peakResult?.error && <div className="segment-wave-status"><span role="alert">{peakResult.error}</span>
        <Button onClick={() => { setPeakResult(undefined); setPeakAttempt((count) => count + 1) }}>Retry waveform</Button>
      </div>}
      <Waveform duration={duration} position={position} peaks={peakResult?.peaks} segments={segments} selections={selections}
        selectedId={draft.selectedId} selectionIndex={currentRangeIndex} zoom={zoom} selecting={selecting}
        seek={seek} addRange={addRange} updateRange={editRange} updateSegment={editSegment} />
      {message && <p role="alert" className="prepare-error">{message}</p>}
      {!!selections.length && <div className="selection-panel">
        <div className="segment-toolbar">
          <strong>{selections.length} {selections.length === 1 ? 'range' : 'ranges'} selected · {formatDuration(selections.reduce((total, range) => total + range.endMs - range.startMs, 0) / 1000)}</strong>
          <div className="segment-controls">
            <Button primary onClick={() => setConfirmKeep(true)}><Check size={15} /> Keep Selected</Button>
            <Button onClick={() => markSelections('exclude')}>Exclude Selected</Button>
            <Button onClick={() => { setMessage(''); onChange({ ...draft, selections: [] }) }}>Clear Selections</Button>
          </div>
        </div>
        <div className="segment-controls">
          <label>Range <select aria-label="Selected range" value={currentRangeIndex} onChange={(event) => setSelectionIndex(Number(event.target.value))}>
            {selections.map((_, index) => <option key={index} value={index}>Range {index + 1}</option>)}
          </select></label>
          {chosenRange && <RangeFields duration={duration} key={`${chosenRange.startMs}-${chosenRange.endMs}`} label="Selection"
            range={chosenRange} save={(range) => editRange(currentRangeIndex, range)} />}
          <Button aria-label="Remove selected range" onClick={() => {
            setMessage('')
            onChange({ ...draft, selections: selections.filter((_, index) => index !== currentRangeIndex) })
          }}><X size={15} /> Remove Range</Button>
        </div>
      </div>}
    </section>

    <section className="panel segment-list" aria-labelledby="segments-title">
      <div className="segment-toolbar list-heading">
        <div><h2 id="segments-title">Segments</h2>
          <p>{included.length} included · {segments.length - included.length} excluded · {formatDuration(includedMs / 1000)} included</p></div>
        {included.length !== segments.length && <Button onClick={() => onChange(commitSegments(draft,
          segments.map((segment) => segment.included ? segment : { ...segment, included: true })))}>
          Keep All
        </Button>}
      </div>
      <ul>
        {segments.map((segment, index) => <li key={segment.id} className={`segment-row ${segment.id === selected?.id ? 'segment-row-active' : ''}`}>
          <button type="button" className="segment-row-select" aria-pressed={segment.id === selected?.id}
            onClick={() => { onChange({ ...draft, selectedId: segment.id }); setMessage(''); seek(segment.startMs) }}>
            <strong>Segment {index + 1}</strong>
            <span className="segment-time">{timestamp(segment.startMs)} – {timestamp(segment.endMs)}</span>
            <Badge tone={segment.included ? 'success' : 'neutral'}>{segment.included ? 'Included' : 'Excluded'}</Badge>
          </button>
          {!segment.included && <Button aria-label={`Restore segment ${index + 1}`} onClick={() => onChange(commitSegments(draft,
            segments.map((entry) => entry.id === segment.id ? { ...entry, included: true } : entry)))}>
            Restore
          </Button>}
        </li>)}
      </ul>
      {selected && <div className="segment-editor-row">
        <RangeFields duration={duration} key={`${selected.id}-${selected.startMs}-${selected.endMs}`} label="Segment"
          range={selected} lockStart={selected.startMs === 0} lockEnd={selected.endMs === duration}
          save={(range) => editSegment(selected.id, range)} />
        {selected.included && <Button onClick={() => onChange(commitSegments(draft,
          segments.map((entry) => entry.id === selected.id ? { ...entry, included: false } : entry)))}>
          Exclude Segment
        </Button>}
      </div>}
    </section>

    {confirmKeep && <Dialog title="Keep selected ranges?" onClose={() => setConfirmKeep(false)}>
      <p className="dialog-description">Selected ranges become included. Everything outside them becomes excluded, including currently included audio. You can restore those ranges or undo this change.</p>
      <div className="dialog-actions"><Button onClick={() => setConfirmKeep(false)}>Cancel</Button>
        <Button primary onClick={() => markSelections('keep')}>Keep Selected</Button></div>
    </Dialog>}
  </main>
}

function RangeFields({ duration, label, range, save, lockStart, lockEnd }: {
  duration: number; label: string; range: TimeRange; save: (range: TimeRange) => void; lockStart?: boolean; lockEnd?: boolean
}) {
  const [start, setStart] = useState(timestamp(range.startMs))
  const [end, setEnd] = useState(timestamp(range.endMs))
  const [startError, setStartError] = useState('')
  const [endError, setEndError] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const errorId = useId()
  const error = startError || endError || timestampRangeError(start, end, duration)
  const visibleError = (submitted || startError || endError) && error
  function submit(event: FormEvent) {
    event.preventDefault()
    setSubmitted(true)
    if (error) return
    save({ startMs: parseTimestamp(start), endMs: parseTimestamp(end) })
  }
  return <form className="time-fields" onSubmit={submit}>
    <label>Start <TimestampInput label={`${label} start`} disabled={lockStart} value={start}
      errorId={visibleError && !endError ? errorId : undefined}
      onEdit={(value, error) => { setStart(value); setStartError(error) }} /></label>
    <label>End <TimestampInput label={`${label} end`} disabled={lockEnd} value={end}
      errorId={visibleError && !startError ? errorId : undefined}
      onEdit={(value, error) => { setEnd(value); setEndError(error) }} /></label>
    <Button type="submit" disabled={!!lockStart && !!lockEnd}>{label === 'New range' ? 'Add Range' : 'Apply Bounds'}</Button>
    {visibleError && <p id={errorId} role="alert" className="prepare-error basis-full">{error}</p>}
  </form>
}
