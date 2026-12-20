import { useEffect, useId, useRef, useState } from 'react'
import { TimestampInput } from './TimestampInput'
import type { FormEvent } from 'react'
import { Link } from 'react-router'
import {
  AudioLines, Check, ChevronDown, FastForward, Pause, Play, Redo2,
  Rewind, ScanLine, Scissors, Undo2, Video, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { formatDuration, playbackUrl } from './media'
import type { Preparation } from './media'
import {
  adjustSegment, applyRanges, commitSegments, createSegmentDraft, normalizeRanges,
  intervalMs, maxSegments, parseTimestamp, redoSegments, splitAt, splitByDuration, timestamp, timestampRangeError, undoSegments, validRange,
} from './segments'
import type { Segment, SegmentDraft, TimeRange } from './segments'
import { Badge, Button, Dialog, EmptyState, Progress } from './ui'
import { Waveform } from './Waveform'
import type { Peaks } from './Waveform'

export function SegmentWorkspace({ preparation, saved, initialSegments, onChange }: {
  preparation?: Preparation; saved?: SegmentDraft; initialSegments?: Segment[]; onChange: (draft: SegmentDraft) => void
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
  const draft = matching ?? (initialSegments?.[0]?.mediaId === media.id
    ? { mediaId: media.id, segments: initialSegments, selections: [], past: [], future: [] }
    : createSegmentDraft(media.id, duration))
  return <SegmentEditor key={media.id} duration={duration}
    draft={draft} onChange={onChange}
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
  const [selectionIndex, setSelectionIndex] = useState(0)
  const [addByTime, setAddByTime] = useState(false)
  const [durationOpen, setDurationOpen] = useState(false)
  const [message, setMessage] = useState('')
  const [playbackError, setPlaybackError] = useState('')
  const [peakResult, setPeakResult] = useState<{ peaks?: Peaks; error?: string }>()
  const [peakAttempt, setPeakAttempt] = useState(0)
  const { mediaId, segments, selections } = draft
  const included = segments.filter((segment) => segment.included)
  const includedMs = included.reduce((sum, segment) => sum + segment.endMs - segment.startMs, 0)
  const selectedIndex = segments.length === 1 ? 0 : segments.findIndex(({ id }) => id === draft.selectedId)
  const selected = segments[selectedIndex]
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

  function markSelections(mode: 'include' | 'exclude') {
    const next = applyRanges(segments, selections, mode)
    if (next.length > maxSegments) {
      setMessage('This edit would exceed the 10,000 segment limit. Select fewer ranges.')
      return
    }
    onChange({ ...commitSegments(draft, next), selections: [] })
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
      <div><h1>Segment Audio</h1><p>Click to seek. Drag to select audio, then choose Include or Exclude.</p></div>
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
          <Button disabled={!canSplit || segments.length >= maxSegments} onClick={() => onChange(commitSegments(draft, splitAt(segments, position)))}>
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
          <Button aria-expanded={addByTime} onClick={() => setAddByTime(!addByTime)}>
            {addByTime ? 'Cancel range' : 'Select by time'}
          </Button>
        </div>
      </div>
      <p className="segment-hint">Drag again to add a range. Touching or overlapping ranges combine. Selecting alone leaves segments unchanged.</p>
      {addByTime && <RangeFields duration={duration} label="New range" range={{ startMs: position === duration ? Math.max(0, duration - 5000) : position, endMs: Math.min(position + 5000, duration) }} save={addRange} />}
      {!peakResult && <div className="segment-wave-status" role="status"><AudioLines size={15} /> Loading waveform <Progress label="Loading waveform" /></div>}
      {peakResult?.error && <div className="segment-wave-status"><span role="alert">{peakResult.error}</span>
        <Button onClick={() => { setPeakResult(undefined); setPeakAttempt((count) => count + 1) }}>Retry waveform</Button>
      </div>}
      <Waveform duration={duration} position={position} peaks={peakResult?.peaks} segments={segments} selections={selections}
        selectedId={selected?.id} selectionIndex={currentRangeIndex} zoom={zoom}
        seek={(ms) => {
          seek(ms)
          const target = segments.find(segment => segment.startMs <= ms && ms < segment.endMs)
          if (target && target.id !== selected?.id) onChange({ ...draft, selectedId: target.id })
        }} addRange={addRange} updateRange={editRange} updateSegment={editSegment} />
      {message && <p role="alert" className="prepare-error">{message}</p>}
      {!!selections.length && <div className="selection-panel">
        <div className="segment-toolbar">
          <strong>{selections.length} {selections.length === 1 ? 'range' : 'ranges'} selected · {formatDuration(selections.reduce((total, range) => total + range.endMs - range.startMs, 0) / 1000)}</strong>
          <div className="segment-controls">
            <Button primary disabled={included.length === segments.length} onClick={() => markSelections('include')}><Check size={15} /> Include Selected</Button>
            <Button disabled={!included.length} onClick={() => markSelections('exclude')}>Exclude Selected</Button>
            <Button onClick={() => { setMessage(''); onChange({ ...draft, selections: [] }) }}>Clear Selections</Button>
          </div>
        </div>
        {segments.length === 1 && included.length === 1 && <p className="segment-hint">All audio is already included. To keep only these ranges, exclude the full recording in the segment list first.</p>}
        <div className="segment-controls">
          {selections.length > 1 && <label>Range <select aria-label="Selected range" value={currentRangeIndex} onChange={(event) => setSelectionIndex(Number(event.target.value))}>
            {selections.map((_, index) => <option key={index} value={index}>Range {index + 1}</option>)}
          </select></label>}
          {chosenRange && <RangeFields duration={duration} key={`${chosenRange.startMs}-${chosenRange.endMs}`} label="Selection"
            range={chosenRange} save={(range) => editRange(currentRangeIndex, range)} />}
          {selections.length > 1 && <Button aria-label="Remove selected range" onClick={() => {
            setMessage('')
            onChange({ ...draft, selections: selections.filter((_, index) => index !== currentRangeIndex) })
          }}><X size={15} /> Remove Range</Button>}
        </div>
      </div>}
    </section>

    <section className="panel segment-list" aria-labelledby="segments-title">
      <div className="segment-toolbar list-heading">
        <div><h2 id="segments-title">Segments</h2>
          <p>{included.length} included · {segments.length - included.length} excluded · {formatDuration(includedMs / 1000)} included</p></div>
        <div className="segment-controls">
          {included.length !== segments.length && <Button onClick={() => onChange(commitSegments(draft,
            segments.map(segment => segment.included ? segment : { ...segment, included: true })))}>
            Include All
          </Button>}
          <Button disabled={!selected?.included} onClick={() => setDurationOpen(true)}>
            <Scissors size={15} /> Split by Duration
          </Button>
        </div>
      </div>
      {selected ? <div className="segment-editor-row">
        <strong className="text-sm">Segment {selectedIndex + 1}</strong>
        {segments.length > 1 && <RangeFields duration={duration} key={`${selected.id}-${selected.startMs}-${selected.endMs}`} label="Segment"
          range={selected} lockStart={selected.startMs === 0} lockEnd={selected.endMs === duration}
          save={(range) => editSegment(selected.id, range)} />}
        <span className="segment-hint">{selected.included ? 'Split by Duration affects this segment only.' : 'Include this segment to split it by duration.'}</span>
      </div> : <p className="segment-hint p-3">Select a segment below to edit its boundaries or split it by duration.</p>}
      <ul>
        {segments.map((segment, index) => <li key={segment.id} className={`segment-row ${segment.id === selected?.id ? 'segment-row-active' : ''}`}>
          <button type="button" className="segment-row-select" aria-pressed={segment.id === selected?.id}
            onClick={() => { onChange({ ...draft, selectedId: segment.id }); setMessage(''); seek(segment.startMs) }}>
            <strong>Segment {index + 1}</strong>
            <span className="segment-time">{timestamp(segment.startMs)} – {timestamp(segment.endMs)}</span>
            <Badge tone={segment.included ? 'success' : 'neutral'}>{segment.included ? 'Included' : 'Excluded'}</Badge>
          </button>
          <Button aria-label={`${segment.included ? 'Exclude' : 'Include'} segment ${index + 1}`}
            onClick={() => onChange(commitSegments(draft, segments.map(entry =>
              entry.id === segment.id ? { ...entry, included: !entry.included } : entry)))}>
            {segment.included ? 'Exclude' : 'Include'}
          </Button>
        </li>)}
      </ul>
    </section>

    {durationOpen && selected?.included && <DurationDialog number={selectedIndex + 1}
      length={selected.endMs - selected.startMs} count={segments.length}
      close={() => setDurationOpen(false)} split={interval => {
        const next = splitByDuration(segments, selected.id, interval)
        onChange({ ...commitSegments(draft, next), selectedId: selected.id })
        setDurationOpen(false)
        setMessage('')
      }} />}
  </main>
}

function DurationDialog({ number, length, count, close, split }: {
  number: number; length: number; count: number; close: () => void; split: (interval: number) => void
}) {
  const [minutes, setMinutes] = useState('1')
  const [seconds, setSeconds] = useState('0')
  const interval = intervalMs(minutes, seconds)
  const pieces = Math.ceil(length / interval)
  const remainder = length % interval
  const error = !interval ? 'Enter whole minutes and 0 to 59 seconds. The total must be positive.'
    : pieces < 2 ? 'Choose an interval shorter than this segment.'
    : count + pieces - 1 > maxSegments ? 'Choose a longer interval to stay within 10,000 segments.' : ''
  return <Dialog title="Split by Duration" onClose={close}>
    <form onSubmit={event => { event.preventDefault(); if (!error) split(interval) }}>
      <p className="dialog-description">Segment {number} lasts {timestamp(length)}. Only this segment will be split.</p>
      <div className="time-fields">
        <label>Minutes<input autoFocus required className="control" type="number" min="0" step="1"
          value={minutes} onChange={event => setMinutes(event.target.value)} /></label>
        <label>Seconds<input required className="control" type="number" min="0" max="59" step="1"
          value={seconds} onChange={event => setSeconds(event.target.value)} /></label>
      </div>
      <p className="dialog-description" role="status">{error || `Creates ${pieces} segments.${remainder ? ` Final segment: ${timestamp(remainder)}.` : ''}`}</p>
      <div className="dialog-actions"><Button onClick={close}>Cancel</Button>
        <Button primary type="submit" disabled={!!error}>Split segment</Button></div>
    </form>
  </Dialog>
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
    <Button type="submit" disabled={!!lockStart && !!lockEnd}>{label === 'New range' ? 'Select Range' : label === 'Selection' ? 'Update Selection' : 'Apply Boundaries'}</Button>
    {visibleError && <p id={errorId} role="alert" className="prepare-error basis-full">{error}</p>}
  </form>
}
