export type TimeRange = { startMs: number; endMs: number }
export type Segment = TimeRange & { id: string; mediaId: string; included: boolean }
export type SegmentDraft = {
  mediaId: string
  segments: Segment[]
  selections: TimeRange[]
  selectedId?: string
  past: Segment[][]
  future: Segment[][]
}

export function createSegmentDraft(mediaId: string, durationMs: number): SegmentDraft {
  return {
    mediaId, selections: [], past: [], future: [],
    segments: [{ id: `${mediaId}:initial`, mediaId, startMs: 0, endMs: durationMs, included: true }],
  }
}

export function validRange(startMs: number, endMs: number, durationMs: number): boolean {
  return Number.isInteger(startMs) && Number.isInteger(endMs)
    && startMs >= 0 && startMs < endMs && endMs <= durationMs
}

export function normalizeRanges(ranges: TimeRange[], durationMs: number): TimeRange[] {
  const sorted = ranges.filter(({ startMs, endMs }) => validRange(startMs, endMs, durationMs))
    .sort((a, b) => a.startMs - b.startMs)
  const combined: TimeRange[] = []
  for (const range of sorted) {
    const last = combined.at(-1)
    if (last && range.startMs <= last.endMs) last.endMs = Math.max(last.endMs, range.endMs)
    else combined.push({ ...range })
  }
  return combined
}

// Matches the project API's segment limit.
export const maxSegments = 10000

export function intervalMs(minutes: string, seconds: string): number {
  if (!/^\d+$/.test(minutes) || !/^\d+$/.test(seconds) || Number(seconds) >= 60) return NaN
  const ms = (Number(minutes) * 60 + Number(seconds)) * 1000
  return Number.isSafeInteger(ms) && ms > 0 ? ms : NaN
}

export function splitByDuration(segments: Segment[], id: string, interval: number): Segment[] {
  const index = segments.findIndex(segment => segment.id === id)
  const selected = segments[index]
  if (!selected?.included || !Number.isSafeInteger(interval) || interval <= 0) return segments
  const count = Math.ceil((selected.endMs - selected.startMs) / interval)
  if (count < 2 || segments.length + count - 1 > maxSegments) return segments
  const pieces = Array.from({ length: count }, (_, i) => {
    const startMs = selected.startMs + i * interval
    return { ...selected, id: i === 0 ? selected.id : crypto.randomUUID(),
      startMs, endMs: Math.min(startMs + interval, selected.endMs) }
  })
  return [...segments.slice(0, index), ...pieces, ...segments.slice(index + 1)]
}

export function splitAt(segments: Segment[], position: number): Segment[] {
  if (!Number.isInteger(position)) return segments
  const index = segments.findIndex((segment) => segment.startMs < position && position < segment.endMs)
  if (index < 0) return segments
  const segment = segments[index]
  return [
    ...segments.slice(0, index),
    { ...segment, endMs: position },
    { ...segment, startMs: position, id: crypto.randomUUID() },
    ...segments.slice(index + 1),
  ]
}

export function adjustSegment(segments: Segment[], id: string, startMs: number, endMs: number): Segment[] {
  const index = segments.findIndex((segment) => segment.id === id)
  if (index < 0) return segments
  const current = segments[index]
  const before = segments[index - 1]
  const after = segments[index + 1]
  if (!validRange(startMs, endMs, segments[segments.length - 1].endMs)
    || (before ? startMs <= before.startMs : startMs !== current.startMs)
    || (after ? endMs >= after.endMs : endMs !== current.endMs)
    || (startMs === current.startMs && endMs === current.endMs)) return segments
  return segments.map((segment, i) => {
    if (i === index - 1) return { ...segment, endMs: startMs }
    if (i === index + 1) return { ...segment, startMs: endMs }
    return i === index ? { ...segment, startMs, endMs } : segment
  })
}

export function applyRanges(segments: Segment[], ranges: TimeRange[], mode: 'include' | 'keep' | 'exclude'): Segment[] {
  const normalized = normalizeRanges(ranges, segments.at(-1)?.endMs ?? 0)
  if (!normalized.length) return segments
  const target = mode !== 'exclude'
  let first = 0
  return segments.flatMap((segment) => {
    while (first < normalized.length && normalized[first].endMs <= segment.startMs) first++
    if (segment.included === target || first === normalized.length || normalized[first].startMs >= segment.endMs) {
      return [segment]
    }
    const pieces: Segment[] = []
    function add(startMs: number, endMs: number, inside: boolean) {
      if (startMs >= endMs) return
      const included = inside ? target : segment.included
      const last = pieces.at(-1)
      if (last?.included === included) last.endMs = endMs
      else pieces.push({ ...segment, startMs, endMs, included, id: pieces.length ? crypto.randomUUID() : segment.id })
    }
    let cursor = segment.startMs
    for (let i = first; i < normalized.length && normalized[i].startMs < segment.endMs; i++) {
      const start = Math.max(cursor, normalized[i].startMs)
      const end = Math.min(segment.endMs, normalized[i].endMs)
      add(cursor, start, false)
      add(start, end, true)
      cursor = end
    }
    add(cursor, segment.endMs, false)
    return pieces
  })
}

export function commitSegments(draft: SegmentDraft, segments: Segment[]): SegmentDraft {
  if (segments.length > maxSegments || segments === draft.segments) return draft
  if (draft.segments.length === segments.length && draft.segments.every((before, i) => {
    const after = segments[i]
    return before.id === after.id && before.startMs === after.startMs
      && before.endMs === after.endMs && before.included === after.included
  })) return draft
  return { ...draft, segments, past: [...draft.past.slice(-49), draft.segments], future: [] }
}

export function undoSegments(draft: SegmentDraft): SegmentDraft {
  const previous = draft.past.at(-1)
  if (!previous) return draft
  const selectedId = previous.find(segment => segment.id === draft.selectedId)?.id
  return { ...draft, selectedId, segments: previous, past: draft.past.slice(0, -1), future: [draft.segments, ...draft.future] }
}

export function redoSegments(draft: SegmentDraft): SegmentDraft {
  const next = draft.future[0]
  return next ? { ...draft, segments: next, past: [...draft.past, draft.segments], future: draft.future.slice(1) } : draft
}

export function timestamp(ms: number): string {
  const wholeSeconds = Math.floor(ms / 1000)
  const parts = [Math.floor(wholeSeconds / 3600), Math.floor(wholeSeconds / 60) % 60, wholeSeconds % 60]
  return `${parts.map((part) => String(part).padStart(2, '0')).join(':')}.${String(ms % 1000).padStart(3, '0')}`
}

export function parseTimestamp(value: string): number {
  const match = /^(\d{2}):([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(value)
  return match ? Number(match[1]) * 3600000 + Number(match[2]) * 60000
    + Number(match[3]) * 1000 + Number(match[4]) : NaN
}

export function timestampRangeError(start: string, end: string, duration: number): string {
  const startMs = parseTimestamp(start)
  const endMs = parseTimestamp(end)
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
    return 'Enter both times as HH:MM:SS.mmm. Minutes and seconds must be 00–59, milliseconds 000–999.'
  }
  if (startMs > duration || endMs > duration) return `Times cannot exceed the recording duration of ${timestamp(duration)}.`
  if (startMs >= endMs) return 'Start time must be earlier than end time.'
  return ''
}
