import type { Media } from './media'
import type { Provider, Transcript } from './transcription'
import { savedReview } from './reviewStore.ts'
import type { ProjectReview, ReviewEntry, SavedReview } from './reviewStore'

export type StoredSegment = Omit<SavedReview, 'transcript'> & {
  id: string; start_ms: number; end_ms: number; included: boolean; provider: Provider | null
  transcript: Transcript | null; alternatives?: ReviewEntry['alternatives']
}
export type DocumentSettings = { title: string; author: string; inclusion: 'reviewed' | 'all'; timestamps: boolean; format: 'txt' | 'md' | 'docx' | 'pdf'; pdf_font_size?: number; pdf_line_spacing?: number }
export type ProjectRecord = { id: string; title: string; created_at: string; updated_at: string; revision: number; media_id: string | null; default_provider: Provider; segments: StoredSegment[]; document?: DocumentSettings }
export type ProjectContent = Pick<ProjectRecord, 'title' | 'media_id' | 'default_provider' | 'segments' | 'document'>
export type SaveState = 'Saving' | 'Saved' | 'Save failed'

// Review and preparation state can arrive in separate React renders during
// loading and media replacement. Never persist either half of that transition.
export function projectContent(title: string, media: Media | undefined, source: ProjectReview | undefined,
  fallbackProvider: Provider, previousMediaId: string | null = null): ProjectContent | undefined {
  if (!media && !source) {
    if (previousMediaId) return undefined
    return { title, media_id: null, default_provider: fallbackProvider, segments: [] }
  }
  if (!media || !source || source.mediaId !== media.id) return undefined
  return {
    title, media_id: media.id, default_provider: source.defaultProvider,
    segments: source.segments.map((segment) => {
      const entry = source.entries[segment.id]
      return { id: segment.id, start_ms: segment.startMs, end_ms: segment.endMs, included: segment.included,
        provider: source.overrides[segment.id] ?? null, alternatives: entry?.alternatives ?? {},
        ...(savedReview(entry) ?? { transcript: null, highlights: [], corrected_text: null, review_state: null }) }
    }),
  }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options)
  if (!response.ok) throw new Error(response.status === 409 ? 'This project was changed elsewhere. Your unsaved changes are still here.' : `Request failed (${response.status}).`)
  return response.json() as Promise<T>
}
type CleanupResult = { removed: string[]; failed: number }
export const deleteProject = (id: string) => request<CleanupResult>(`/api/projects/${id}`, { method: 'DELETE' })
export const storageUsage = () => request<{ total_bytes: number; unused_bytes: number; failed: number }>('/api/projects/storage/media')
export const cleanupMedia = () => request<CleanupResult>('/api/projects/storage/media/cleanup', { method: 'POST' })
export const listProjects = () => request<ProjectRecord[]>('/api/projects')
export const getProject = (id: string) => request<ProjectRecord>(`/api/projects/${id}`)
export const createProject = (title: string) => request<ProjectRecord>('/api/projects', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
})
export const getMedia = (id: string) => request<Media>(`/api/media/${id}`)
export async function hasSpeech(id: string) {
  const response = await fetch(`/api/media/${id}/download/speech`, { method: 'HEAD' })
  if (response.status === 404) return false
  if (!response.ok) throw new Error('Could not check prepared audio.')
  return true
}

export function projectProgress(project: ProjectContent) {
  const included = project.segments.filter(segment => segment.included)
  // Only the selected provider occupies transcript. Alternatives are inactive.
  const transcribed = included.filter(segment => segment.transcript)
  const reviewed = transcribed.filter(segment => segment.review_state === 'reviewed')
  function percent(count: number) {
    if (!count) return 0
    if (count === included.length) return 100
    return Math.min(99, Math.max(1, Math.round(count * 100 / included.length)))
  }
  return {
    mediaId: project.media_id,
    segmented: project.segments.length > 1,
    included: included.length,
    transcription: percent(transcribed.length),
    review: percent(reviewed.length),
  }
}

export function createSaveQueue(send: (id: string, revision: number, content: ProjectContent) => Promise<ProjectRecord>) {
  type Item = { progress: ReturnType<typeof projectProgress>; revision: number; desired: ProjectContent; saved: string; running: boolean; failed: boolean; conflict: boolean; state: SaveState; error?: string }
  const items = new Map<string, Item>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((listener) => listener())
  async function flush(id: string, item: Item) {
    if (item.running || item.failed || JSON.stringify(item.desired) === item.saved) return
    item.running = true
    item.state = 'Saving'
    notify()
    const content = item.desired
    const sent = JSON.stringify(content)
    try {
      const result = await send(id, item.revision, content)
      if (items.get(id) !== item) return
      item.revision = result.revision
      item.progress = projectProgress(result)
      item.saved = sent
      item.running = false
      if (JSON.stringify(item.desired) === item.saved) item.state = 'Saved'
      else void flush(id, item)
    } catch (error) {
      item.running = false
      item.failed = true
      item.conflict = error instanceof Error && error.message.startsWith('This project was changed elsewhere')
      item.error = error instanceof Error ? error.message : 'Save failed.'
      item.state = 'Save failed'
    }
    notify()
  }
  return {
    remove(id: string) { items.delete(id); notify() },
    initialize(record: ProjectRecord) {
      const content = { title: record.title, media_id: record.media_id, default_provider: record.default_provider, segments: record.segments, document: record.document }
      items.set(record.id, { progress: projectProgress(record), revision: record.revision, desired: content, saved: JSON.stringify(content), running: false, failed: false, conflict: false, state: 'Saved' })
      notify()
    },
    update(id: string, content: ProjectContent) {
      const item = items.get(id)
      if (!item || JSON.stringify(content) === JSON.stringify(item.desired)) return
      item.desired = content
      if (!item.failed) { item.state = 'Saving'; void flush(id, item) }
      notify()
    },
    retry(id: string) {
      const item = items.get(id)
      if (item && !item.conflict) { item.failed = false; item.error = undefined; void flush(id, item) }
    },
    get(id: string) { const item = items.get(id); return item && { state: item.state, error: item.error, conflict: item.conflict } },
    progress(id: string) { return items.get(id)?.progress },
    content(id: string) { return items.get(id)?.desired },
    exportRevision(id: string) {
      const item = items.get(id)
      return item?.state === 'Saved' && !this.dirty(id) ? item.revision : undefined
    },
    dirty(id: string) { const item = items.get(id); return !!item && (item.running || item.failed || JSON.stringify(item.desired) !== item.saved) },
    dirtyAny() { return [...items.keys()].some((id) => this.dirty(id)) },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}
export const saveProject = (id: string, revision: number, content: ProjectContent) =>
  request<ProjectRecord>(`/api/projects/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...content, revision }) })
