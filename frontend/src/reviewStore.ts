import type { Segment } from './segments'
import type { Provider, Transcript, TranscriptionRequest } from './transcription'

type Job = { request: TranscriptionRequest; state: 'queued' | 'transcribing' }
type SavedTranscript = Transcript & { projectId: string }
export type ReviewState = 'transcribed' | 'in_review' | 'reviewed'

export type Highlight = { start: number; end: number }

// A textarea edit replaces one span. Anchor the diff at the resulting caret
// so repeated characters don't shift the edit into an adjacent marker.
function afterEdit(entry: ReviewEntry, text: string, caret?: number) {
  const before = (entry.correctedText ?? entry.result!.text).replace(/\r\n?/g, '\n')
  const marks = entry.highlights ?? []
  if (!marks.length || before === text) return marks
  let end = before.length
  const delta = text.length - end
  while (end > 0 && end + delta > (caret ?? 0) && before[end - 1] === text[end + delta - 1]) end--
  let start = 0
  while (start < Math.min(end, end + delta) && before[start] === text[start]) start++
  while (end > start && end + delta > start && before[end - 1] === text[end + delta - 1]) end--
  return marks.flatMap(mark => {
    if (mark.end <= start) return [mark]
    if (mark.start >= end) return [{ start: mark.start + delta, end: mark.end + delta }]
    return []
  })
}

export type SavedReview = {
  transcript: Transcript
  highlights?: Highlight[]
  corrected_text?: string | null
  review_state?: ReviewState | null
}

export function savedReview(entry?: ReviewEntry): SavedReview | undefined {
  if (!entry?.result) return
  const { media_id, segment_id, start_ms, end_ms, provider, model, text, duration_seconds,
    processing_seconds, input_tokens, output_tokens } = entry.result
  const transcript = { media_id, segment_id, start_ms, end_ms, provider, model, text,
    duration_seconds, processing_seconds, input_tokens, output_tokens }
  return { transcript, highlights: entry.highlights ?? [], corrected_text: entry.correctedText ?? null,
    review_state: entry.reviewState ?? 'transcribed' }
}

// The active result stays in the existing editor/export fields. Only inactive
// successes live in alternatives, with at most one per provider.
function selectProvider(projectId: string, entry: ReviewEntry, provider: Provider): ReviewEntry {
  if (entry.result?.provider === provider) return entry
  const alternatives = { ...entry.alternatives }
  const current = savedReview(entry)
  if (current) alternatives[current.transcript.provider] = current
  const saved = alternatives[provider]
  delete alternatives[provider]
  if (!saved) return { alternatives }
  return { alternatives, result: { ...saved.transcript, projectId }, highlights: saved.highlights ?? [],
    correctedText: saved.corrected_text ?? null, reviewState: saved.review_state ?? 'transcribed' }
}

export type ReviewEntry = {
  alternatives?: Partial<Record<Provider, SavedReview>>
  highlights?: Highlight[]
  result?: SavedTranscript
  error?: string
  job?: Job
  outdated?: boolean
  correctedText?: string | null
  reviewState?: ReviewState
}

export type Batch = {
  projectId: string
  mediaId: string
  startedAt: number
  finishedAt?: number
  total: number
  succeeded: number
  failed: number
  skipped: number
  stopping: boolean
}

export type ProjectReview = {
  mediaId: string
  segments: Segment[]
  defaultProvider: Provider
  overrides: Record<string, Provider | undefined>
  entries: Record<string, ReviewEntry>
  lastBatch?: Batch
}

export function reviewStatus(entry: ReviewEntry | undefined) {
  return entry?.job?.state ?? (entry?.error ? 'failed' : entry?.result ? entry.reviewState ?? 'transcribed' : 'pending')
}

export function createReviewStore(send: (request: TranscriptionRequest) => Promise<Transcript>) {
  let snapshot: { projects: Record<string, ProjectReview>; active?: Batch } = { projects: {} }
  const listeners = new Set<() => void>()
  // Undo/redo returns the exact arrays kept by the segment draft. Keep completed
  // work only as long as those edits remain reachable, never resume old jobs.
  const history = new WeakMap<Segment[], { projectId: string; project: ProjectReview }>()

  function publish(next: typeof snapshot) {
    snapshot = next
    for (const notify of listeners) notify()
  }

  function update(projectId: string, changes: Partial<ProjectReview>) {
    publish({ ...snapshot, projects: { ...snapshot.projects, [projectId]: { ...snapshot.projects[projectId], ...changes } } })
  }

  function updateEntry(projectId: string, id: string, changes: Partial<ReviewEntry>) {
    const { entries } = snapshot.projects[projectId]
    update(projectId, { entries: { ...entries, [id]: { ...entries[id], ...changes } } })
  }

  function setSource(projectId: string, mediaId: string, segments: Segment[]) {
    const current = snapshot.projects[projectId]
    if (current?.mediaId !== mediaId) {
      update(projectId, { mediaId, segments, defaultProvider: current?.defaultProvider ?? 'saarai',
        entries: {}, overrides: {}, lastBatch: undefined })
      return
    }
    if (current.segments === segments) return
    history.set(current.segments, { projectId, project: current })
    const priorDraft = history.get(segments)
    const restored = priorDraft?.projectId === projectId ? priorDraft.project : undefined
    const prior = new Map(current.segments.map((segment) => [segment.id, segment]))
    const entries: Record<string, ReviewEntry> = {}
    const overrides: ProjectReview['overrides'] = {}
    for (const segment of segments) {
      const previous = prior.get(segment.id)
      const entry = current.entries[segment.id]
      const saved = restored?.entries[segment.id]
      if (current.overrides[segment.id]) overrides[segment.id] = current.overrides[segment.id]
      if (entry && previous?.startMs === segment.startMs && previous.endMs === segment.endMs) {
        entries[segment.id] = segment.included ? entry : { ...entry, job: undefined }
      } else if (saved && restored?.mediaId === mediaId &&
        (saved.result || saved.alternatives)) {
        overrides[segment.id] ??= restored.overrides[segment.id]
        entries[segment.id] = selectProvider(projectId, { ...saved, job: undefined },
          overrides[segment.id] ?? current.defaultProvider)
      } else if (entry?.result || entry?.alternatives || entry?.job || entry?.outdated) {
        entries[segment.id] = { outdated: true }
      }
    }
    update(projectId, { segments, entries, overrides })
  }

  async function start(projectId: string, ids: string[], replace = false) {
    const project = snapshot.projects[projectId]
    if (!project || snapshot.active) return
    const selected = new Set(ids)
    const segments = project.segments.filter(({ id, included }) => included && selected.has(id))
    if (!segments.length || (!replace && segments.some(({ id }) => project.entries[id]?.result))) return

    const requests = segments.map((segment): TranscriptionRequest => ({
      media_id: project.mediaId, segment_id: segment.id,
      start_ms: segment.startMs, end_ms: segment.endMs,
      provider: project.overrides[segment.id] ?? project.defaultProvider,
    }))
    let batch: Batch = { projectId, mediaId: project.mediaId, startedAt: Date.now(), total: requests.length,
      succeeded: 0, failed: 0, skipped: 0, stopping: false }
    const entries = { ...project.entries }
    for (const request of requests) {
      entries[request.segment_id] = { ...entries[request.segment_id], job: { request, state: 'queued' } }
    }
    publish({ ...snapshot, active: batch, projects: { ...snapshot.projects, [projectId]: { ...project, entries } } })

    const stillCurrent = (request: TranscriptionRequest) =>
      snapshot.projects[projectId].entries[request.segment_id]?.job?.request === request

    for (const request of requests) {
      batch = snapshot.active!
      const id = request.segment_id
      if (batch.stopping || !stillCurrent(request)) {
        if (stillCurrent(request)) updateEntry(projectId, id, { job: undefined })
        batch = { ...batch, skipped: batch.skipped + 1 }
        publish({ ...snapshot, active: batch })
        continue
      }
      updateEntry(projectId, id, { job: { request, state: 'transcribing' } })

      let result: Transcript | undefined
      let error: string | undefined
      try { result = await send(request) }
      catch (failure) { error = failure instanceof Error ? failure.message : 'Could not transcribe this segment. Try again.' }
      batch = snapshot.active!
      if (!stillCurrent(request)) batch = { ...batch, skipped: batch.skipped + 1 }
      else if (result) {
        updateEntry(projectId, id, { job: undefined, error: undefined, outdated: false, result: { ...result, projectId },
          highlights: [], correctedText: null, reviewState: 'transcribed' })
        batch = { ...batch, succeeded: batch.succeeded + 1 }
      } else {
        updateEntry(projectId, id, { job: undefined, error })
        batch = { ...batch, failed: batch.failed + 1 }
      }
      publish({ ...snapshot, active: batch })
    }
    const current = snapshot.projects[projectId]
    publish({ projects: current.mediaId === batch.mediaId ? {
      ...snapshot.projects, [projectId]: { ...current, lastBatch: { ...batch, finishedAt: Date.now() } },
    } : snapshot.projects })
  }

  return {
    getSnapshot: () => snapshot,
    remove(projectId: string) {
      const projects = { ...snapshot.projects }
      delete projects[projectId]
      publish({ ...snapshot, projects })
    },
    restore(projectId: string, project: ProjectReview) {
      publish({ ...snapshot, projects: { ...snapshot.projects, [projectId]: project } })
    },
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    setSource,
    highlight(projectId: string, id: string, start: number, end: number) {
      const entry = snapshot.projects[projectId]?.entries[id]
      if (!entry?.result || entry.job || start >= end) return
      const highlights = []
      for (const mark of entry.highlights ?? []) {
        if (mark.end <= start || mark.start >= end) highlights.push(mark)
        else {
          start = Math.min(start, mark.start)
          end = Math.max(end, mark.end)
        }
      }
      highlights.push({ start, end })
      highlights.sort((a, b) => a.start - b.start)
      updateEntry(projectId, id, { highlights })
    },
    removeHighlight(projectId: string, id: string, index: number) {
      const entry = snapshot.projects[projectId]?.entries[id]
      if (!entry?.highlights || entry.job) return
      updateEntry(projectId, id, { highlights: entry.highlights.filter((_, i) => i !== index) })
    },
    edit(projectId: string, id: string, text: string, caret?: number) {
      const entry = snapshot.projects[projectId]?.entries[id]
      if (!entry?.result || entry.job) return
      updateEntry(projectId, id, { highlights: afterEdit(entry, text, caret), correctedText: text, reviewState: 'in_review' })
    },
    markReviewed(projectId: string, id: string) {
      const entry = snapshot.projects[projectId]?.entries[id]
      if (!entry?.result || entry.job) return
      updateEntry(projectId, id, { reviewState: 'reviewed' })
    },
    restoreOriginal(projectId: string, id: string) {
      const entry = snapshot.projects[projectId]?.entries[id]
      if (!entry?.result || entry.job) return
      updateEntry(projectId, id, { highlights: afterEdit(entry, entry.result.text), correctedText: null, reviewState: 'in_review' })
    },
    setDefault(projectId: string, provider: Provider) {
      if (snapshot.active?.projectId === projectId) return
      const project = snapshot.projects[projectId]
      const entries = { ...project.entries }
      for (const [id, entry] of Object.entries(entries)) {
        if (!project.overrides[id]) entries[id] = selectProvider(projectId, entry, provider)
      }
      update(projectId, { defaultProvider: provider, entries })
    },
    setOverride(projectId: string, id: string, provider: Provider | undefined) {
      const project = snapshot.projects[projectId]
      if (project.entries[id]?.job) return
      const entry = selectProvider(projectId, project.entries[id] ?? {}, provider ?? project.defaultProvider)
      update(projectId, { overrides: { ...project.overrides, [id]: provider },
        entries: { ...project.entries, [id]: entry } })
    },
    start,
    stop(projectId: string) {
      if (snapshot.active?.projectId === projectId) {
        publish({ ...snapshot, active: { ...snapshot.active, stopping: true } })
      }
    },
  }
}

export type ReviewStore = ReturnType<typeof createReviewStore>
