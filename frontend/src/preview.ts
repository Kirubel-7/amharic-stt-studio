import type { ProjectContent, DocumentSettings } from './projects'
import { timestamp } from './segments.ts'

export function preview(project: ProjectContent, settings: DocumentSettings) {
  const eligible = project.segments.filter(segment => segment.included)
  const ready = eligible.filter(segment => segment.transcript)
  const sections = ready.filter(segment => settings.inclusion === 'all' || segment.review_state === 'reviewed')
    .sort((a, b) => a.start_ms - b.start_ms)
    .map(segment => ({
      id: segment.id,
      label: settings.timestamps ? timestamp(segment.start_ms) + ' – ' + timestamp(segment.end_ms) : '',
      text: segment.corrected_text ?? segment.transcript!.text,
    }))
  return { title: settings.title.trim() || project.title, author: settings.author.trim(), sections,
    unreviewed: ready.filter(segment => segment.review_state !== 'reviewed').length,
    missing: eligible.length - ready.length }
}
