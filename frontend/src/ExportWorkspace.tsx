import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import { Button, Input } from './ui'
import type { createSaveQueue, DocumentSettings } from './projects'
import { preview } from './preview'

async function fetchExport(id: string, revision: number, format: string, signal?: AbortSignal) {
  const response = await fetch(`/api/projects/${id}/export?revision=${revision}`, { signal })
  if (response.status === 409) throw new Error('Project changed elsewhere. Refresh and reopen it before downloading.')
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw new Error(typeof detail?.detail === 'string' ? detail.detail : 'Could not export this document. Try again.')
  }
  const name = decodeURIComponent(response.headers.get('Content-Disposition')?.split("UTF-8''")[1] ?? 'Transcript.' + format)
  return { blob: await response.blob(), name, skipped: Number(response.headers.get('X-PDF-Skipped-Characters')) }
}

export function ExportWorkspace({ id, saves }: { id: string; saves: ReturnType<typeof createSaveQueue> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const project = saves.content(id)!
  const settings: DocumentSettings = project.document ?? {
    title: project.title, author: '', inclusion: 'reviewed', timestamps: false, format: 'txt',
  }
  const doc = preview(project, settings)
  const revision = saves.exportRevision(id)
  const pdf = settings.format === 'pdf' && doc.sections.length > 0
  const [previewFile, setPreviewFile] = useState<{ id: string; revision: number; url: string; name: string; skipped: number }>()
  const ready = pdf && previewFile?.id === id && previewFile.revision === revision ? previewFile : undefined

  useEffect(() => {
    if (!pdf || !revision) return
    const controller = new AbortController()
    let url = ''
    fetchExport(id, revision, 'pdf', controller.signal).then(({ blob, name, skipped }) => {
      if (controller.signal.aborted) return
      setError('')
      url = URL.createObjectURL(blob)
      setPreviewFile({ id, revision, url, name, skipped })
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'PDF preview failed.')
    })
    return () => {
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id, pdf, revision])

  function change(values: Partial<DocumentSettings>) {
    setError('')
    saves.update(id, { ...project, document: { ...settings, ...values } })
  }
  async function download() {
    if (!revision || saves.exportRevision(id) !== revision) return
    setBusy(true)
    setError('')
    try {
      const file = ready ?? await fetchExport(id, revision, settings.format)
      if (saves.exportRevision(id) !== revision) throw new Error('Document changed. Wait for saving to finish and try again.')
      const link = document.createElement('a')
      link.href = 'url' in file ? file.url : URL.createObjectURL(file.blob)
      link.download = file.name
      link.click()
      if (!ready) window.setTimeout(() => URL.revokeObjectURL(link.href), 30000)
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
          <option value="txt">TXT</option><option value="md">Markdown</option><option value="docx">DOCX</option><option value="pdf">PDF</option>
        </select></label>
        {settings.format === 'pdf' && <>
          <label>Body font size<select className="control" value={settings.pdf_font_size ?? 12}
            onChange={e => change({ pdf_font_size: Number(e.target.value) })}>
            {[10, 11, 12, 13, 14, 16, 18].map(size => <option key={size} value={size}>{size} pt</option>)}
          </select></label>
          <label>Line spacing<select className="control" value={settings.pdf_line_spacing ?? 1.5}
            onChange={e => change({ pdf_line_spacing: Number(e.target.value) })}>
            {[1.25, 1.5, 1.75, 2].map(space => <option key={space}>{space}</option>)}
          </select></label>
        </>}
        <strong>{doc.sections.length} segments included</strong>
        <p className="text-xs">{doc.unreviewed} unreviewed · {doc.missing} untranscribed</p>
        {!!doc.unreviewed && <p className="prepare-notice">Unreviewed transcripts are {settings.inclusion === 'all' ? 'included' : 'omitted'}.</p>}
        {!!doc.missing && <p className="prepare-notice">Segments without transcripts are omitted.</p>}
        {ready && ready.skipped > 0 && <p className="prepare-notice" role="status">
          The PDF skipped {ready.skipped} unsupported {ready.skipped === 1 ? 'character' : 'characters'}. Your saved transcript is unchanged.
        </p>}
        <Button primary disabled={!revision || !doc.sections.length || busy || (pdf && !ready)} onClick={() => void download()}>
          <Download size={16} /> {busy ? 'Preparing…' : 'Download'}
        </Button>
        {!revision && <p role="status">Download is available after your changes are saved.</p>}
        {error && <p role="alert" className="prepare-error">{error}</p>}
      </section>
      <section className="panel review-card" aria-label="Document preview">
        <h2>Document preview</h2>
        {pdf ? ready
          ? <iframe title="PDF preview" className="h-[75vh] w-full rounded-md" src={ready.url + '#view=FitH'} />
          : !error && <p role="status">Preparing PDF preview?</p>
          : <article className="export-paper" lang="am">
          <h3>{doc.title}</h3>
          {doc.author && <p>{doc.author}</p>}
          {!doc.sections.length && <p>{doc.unreviewed ? 'Mark a segment as reviewed or choose All transcribed.' : 'Transcribe an included segment to preview it here.'}</p>}
          {doc.sections.map(section => <div key={section.id}>
            {section.label && <div className="segment-time">{section.label}</div>}
            <div className="whitespace-pre-wrap">{section.text}</div>
          </div>)}
        </article>}
      </section>
    </div>
  </main>
}
