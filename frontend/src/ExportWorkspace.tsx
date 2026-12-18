import { useState } from 'react'
import { Download } from 'lucide-react'
import { Button, Input } from './ui'
import type { createSaveQueue, DocumentSettings } from './projects'
import { preview } from './preview'

export function ExportWorkspace({ id, saves }: { id: string; saves: ReturnType<typeof createSaveQueue> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const project = saves.content(id)!
  const settings: DocumentSettings = project.document ?? {
    title: project.title, author: '', inclusion: 'reviewed', timestamps: false, format: 'txt',
  }
  const doc = preview(project, settings)
  const revision = saves.exportRevision(id)
  function change(values: Partial<DocumentSettings>) {
    setError('')
    saves.update(id, { ...project, document: { ...settings, ...values } })
  }
  async function download() {
    if (!revision || saves.exportRevision(id) !== revision) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch(`/api/projects/${id}/export?revision=${revision}`)
      if (response.status === 409) throw new Error('Project changed elsewhere. Refresh and reopen it before downloading.')
      if (!response.ok) throw new Error('Could not export this document. Check your connection and try again.')
      const blob = await response.blob()
      if (saves.exportRevision(id) !== revision) throw new Error('Document changed. Wait for saving to finish and try again.')
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = decodeURIComponent(response.headers.get('Content-Disposition')?.split("UTF-8''")[1] ?? 'Transcript.' + settings.format)
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Download failed.')
    } finally { setBusy(false) }
  }
  return <main id="main" className="content segment-content">
    <div className="page-heading"><h1>Export transcript</h1></div>
    <div className="review-grid">
      <section className="panel review-card export-settings">
        <h2>Document settings</h2>
        <label>Document title<Input value={settings.title} maxLength={200} placeholder={project.title}
          onChange={e => change({ title: e.target.value })} /></label>
        <label>Author (optional)<Input value={settings.author} maxLength={200}
          onChange={e => change({ author: e.target.value })} /></label>
        <label>Segments<select className="control" value={settings.inclusion}
          onChange={e => change({ inclusion: e.target.value as DocumentSettings['inclusion'] })}>
          <option value="reviewed">Reviewed only</option><option value="all">All transcribed</option>
        </select></label>
        <label><input type="checkbox" checked={settings.timestamps}
          onChange={e => change({ timestamps: e.target.checked })} /> Include timestamps</label>
        <label>Format<select className="control" value={settings.format}
          onChange={e => change({ format: e.target.value as DocumentSettings['format'] })}>
          <option value="txt">TXT</option><option value="md">Markdown</option><option value="docx">DOCX</option>
        </select></label>
        <strong>{doc.sections.length} segments included</strong>
        <p className="text-xs">{doc.unreviewed} unreviewed · {doc.missing} untranscribed</p>
        {!!doc.unreviewed && <p className="prepare-notice">Unreviewed transcripts are {settings.inclusion === 'all' ? 'included' : 'omitted'}.</p>}
        {!!doc.missing && <p className="prepare-notice">Segments without transcripts are omitted.</p>}
        <Button primary disabled={!revision || !doc.sections.length || busy} onClick={() => void download()}>
          <Download size={16} /> {busy ? 'Preparing…' : 'Download'}
        </Button>
        {!revision && <p role="status">Download is available after your changes are saved.</p>}
        {error && <p role="alert" className="prepare-error">{error}</p>}
      </section>
      <section className="panel review-card" aria-label="Document preview">
        <h2>Document preview</h2>
        <article className="export-paper" lang="am">
          <h3>{doc.title}</h3>
          {doc.author && <p>{doc.author}</p>}
          {!doc.sections.length && <p>{doc.unreviewed ? 'Mark a segment as reviewed or choose All transcribed.' : 'Transcribe an included segment to preview it here.'}</p>}
          {doc.sections.map(section => <div key={section.id}>
            {section.label && <div className="segment-time">{section.label}</div>}
            <div className="whitespace-pre-wrap">{section.text}</div>
          </div>)}
        </article>
      </section>
    </div>
  </main>
}
