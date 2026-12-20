import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent } from 'react'
import { formatDuration } from './media'
import type { Segment, TimeRange } from './segments'
import { adjustSegment } from './segments'

export type Peaks = { intervalMs: number; samples: Int8Array }
type Drag =
  | { kind: 'new'; anchor: number }
  | { kind: 'selection'; index: number; edge: 'startMs' | 'endMs' }
  | { kind: 'segment'; id: string; edge: 'startMs' | 'endMs' }

const percent = (time: number, duration: number) => `${100 * time / duration}%`
const rangeStyle = (range: TimeRange, duration: number): CSSProperties => ({
  left: percent(range.startMs, duration), width: percent(range.endMs - range.startMs, duration),
})

export function Waveform({
  duration, position, peaks, segments, selections, selectedId, selectionIndex,
  zoom, seek, addRange, updateRange, updateSegment,
}: {
  duration: number; position: number; peaks?: Peaks; segments: Segment[]; selections: TimeRange[]
  selectedId?: string; selectionIndex: number; zoom: number
  seek: (ms: number) => void; addRange: (range: TimeRange) => void
  updateRange: (index: number, range: TimeRange) => void
  updateSegment: (id: string, range: TimeRange) => void
}) {
  const viewport = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<Drag | null>(null)
  const originX = useRef(0)
  const [preview, setPreview] = useState<{ drag: Drag; ms: number }>()
  const [width, setWidth] = useState(1)
  const [offset, setOffset] = useState(0)
  const previousZoom = useRef(zoom)
  const playhead = useRef(position)
  const trackWidth = width * zoom

  useEffect(() => {
    const element = viewport.current
    if (!element) return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth || 1))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => { playhead.current = position }, [position])

  useEffect(() => {
    if (!viewport.current || previousZoom.current === zoom) return
    previousZoom.current = zoom
    viewport.current.scrollLeft = zoom === 1 ? 0
      : Math.max(0, trackWidth * playhead.current / duration - width / 2)
  }, [duration, trackWidth, width, zoom])

  useEffect(() => {
    const element = canvas.current
    const context = element?.getContext('2d')
    if (!element || !context) return
    const dpr = window.devicePixelRatio || 1
    const height = element.clientHeight
    element.width = width * dpr
    element.height = height * dpr
    context.scale(dpr, dpr)
    if (!peaks) return
    const midpoint = height / 2
    const amplitude = midpoint * 0.88 / 128
    context.strokeStyle = '#315d56'
    context.lineWidth = 1
    context.beginPath()
    const binsPerPixel = duration / (trackWidth * peaks.intervalMs)
    const lastBin = peaks.samples.length / 2 - 1
    for (let x = 0; x < width; x += 2) {
      const first = Math.floor((offset + x) * binsPerPixel)
      const last = Math.min(lastBin, Math.max(first, Math.ceil((offset + x + 2) * binsPerPixel) - 1))
      if (first > last) break
      let min = 0, max = 0
      for (let bin = first; bin <= last; bin++) {
        min = Math.min(min, peaks.samples[bin * 2])
        max = Math.max(max, peaks.samples[bin * 2 + 1])
      }
      context.moveTo(x + 0.5, midpoint - Math.max(0.5, max * amplitude))
      context.lineTo(x + 0.5, midpoint - Math.min(-0.5, min * amplitude))
    }
    context.stroke()
  }, [duration, offset, peaks, trackWidth, width])

  function pointerTime(event: PointerEvent) {
    const left = track.current?.getBoundingClientRect().left ?? 0
    return Math.round(Math.min(1, Math.max(0, (event.clientX - left) / trackWidth)) * duration)
  }

  function begin(event: PointerEvent, operation: Drag) {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    track.current?.focus({ preventScroll: true })
    track.current?.setPointerCapture(event.pointerId)
    originX.current = event.clientX
    drag.current = operation
    setPreview({ drag: operation, ms: pointerTime(event) })
  }

  function rangeAt(operation: Drag, ms: number): TimeRange | undefined {
    if (operation.kind === 'new') return { startMs: Math.min(operation.anchor, ms), endMs: Math.max(operation.anchor, ms) }
    const range = operation.kind === 'selection' ? selections[operation.index] : segments.find(({ id }) => id === operation.id)
    return range ? { ...range, [operation.edge]: ms } : undefined
  }

  const provisional = preview && rangeAt(preview.drag, preview.ms)
  const visualSegments = provisional && preview?.drag.kind === 'segment'
    ? adjustSegment(segments, preview.drag.id, provisional.startMs, provisional.endMs) : segments
  const visualSelections = provisional && preview?.drag.kind === 'selection'
    ? selections.map((range, index) => preview.drag.kind === 'selection' && preview.drag.index === index ? provisional : range)
    : selections
  const tickTarget = duration * 100 / trackWidth
  const tickUnit = 10 ** Math.floor(Math.log10(tickTarget))
  const tickStep = Math.max(1000, ([1, 2, 5, 10].find((unit) => unit * tickUnit >= tickTarget) ?? 10) * tickUnit)
  const ticks: number[] = []
  for (let tick = Math.ceil(offset / trackWidth * duration / tickStep) * tickStep;
    tick <= Math.min(duration, (offset + width) / trackWidth * duration); tick += tickStep) ticks.push(tick)

  function handle(edge: 'startMs' | 'endMs', time: number, kind: 'segment' | 'selection') {
    return <span className={`wave-handle wave-handle-${kind}`} style={{ left: percent(time, duration) }}
      aria-hidden="true" title={`Drag ${kind} ${edge === 'startMs' ? 'start' : 'end'}`}
      data-boundary={kind} data-edge={edge} />
  }

  const selected = visualSegments.find(({ id }) => id === selectedId)
  const chosenRange = visualSelections[selectionIndex]
  return <div ref={viewport} className="wave-viewport" onScroll={(event) => setOffset(event.currentTarget.scrollLeft)}>
    <div ref={track} className="wave-track" style={{ width: trackWidth }}
      tabIndex={0} role="group" aria-label="Waveform timeline"
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          seek(position + (event.key === 'ArrowLeft' ? -1000 : 1000))
        }
      }}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return
        const boundary = (event.target as HTMLElement).dataset
        const edge = boundary.edge === 'startMs' ? 'startMs' : 'endMs'
        if (boundary.boundary === 'segment' && selected) {
          begin(event, { kind: 'segment', id: selected.id, edge })
        } else if (boundary.boundary === 'selection' && chosenRange) {
          begin(event, { kind: 'selection', index: selectionIndex, edge })
        } else if (event.clientY - event.currentTarget.getBoundingClientRect().top >= 30) {
          begin(event, { kind: 'new', anchor: pointerTime(event) })
        } else seek(pointerTime(event))
      }}
      onPointerMove={(event) => {
        if (event.isPrimary && drag.current) setPreview({ drag: drag.current, ms: pointerTime(event) })
      }}
      onPointerUp={(event) => {
        if (!event.isPrimary) return
        const operation = drag.current
        drag.current = null
        setPreview(undefined)
        if (!operation) return
        const ms = pointerTime(event)
        // A click anywhere in a handle's hit area must not shift a boundary.
        if (Math.abs(event.clientX - originX.current) < 3) {
          if (operation.kind === 'new') seek(ms)
          return
        }
        const range = rangeAt(operation, ms)
        if (!range) return
        if (operation.kind === 'new') {
          if (range.endMs === range.startMs) seek(ms)
          else addRange(range)
        } else if (operation.kind === 'selection') updateRange(operation.index, range)
        else updateSegment(operation.id, range)
      }}
      onLostPointerCapture={() => { drag.current = null; setPreview(undefined) }}>
      {ticks.map((tick) => <span className="wave-tick" key={tick} style={{ left: percent(tick, duration) }}>
        {formatDuration(tick / 1000)}
      </span>)}
      {visualSegments.map((segment, index) => <div key={segment.id}
        className={`wave-region ${segment.included ? 'wave-included' : 'wave-excluded'} ${segment.id === selectedId ? 'wave-active' : ''}`}
        style={rangeStyle(segment, duration)}>
        <span>{segment.included ? `Segment ${index + 1}` : 'Excluded'}</span>
      </div>)}
      {visualSelections.map((range, index) => <div className="wave-range" key={index} style={rangeStyle(range, duration)} />)}
      {provisional && preview?.drag.kind === 'new' && <div className="wave-range" style={rangeStyle(provisional, duration)} />}
      <canvas ref={canvas} className="wave-canvas" style={{ left: offset, width }} aria-hidden="true" />
      {selected && selected.startMs > 0 && handle('startMs', selected.startMs, 'segment')}
      {selected && selected.endMs < duration && handle('endMs', selected.endMs, 'segment')}
      {chosenRange && handle('startMs', chosenRange.startMs, 'selection')}
      {chosenRange && handle('endMs', chosenRange.endMs, 'selection')}
      <span className="wave-playhead" style={{ left: percent(position, duration) }} aria-hidden="true" />
    </div>
  </div>
}
