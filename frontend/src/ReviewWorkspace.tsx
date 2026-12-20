import { TranscriptEditor } from './TranscriptEditor'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router'
import { AudioLines, ListChecks, RotateCcw, Square, Zap } from 'lucide-react'
import type { Preparation } from './media'
import { reviewStatus } from './reviewStore'
import type { Batch, ReviewStore } from './reviewStore'
import { SegmentPlayback } from './SegmentPlayback'
import { timestamp } from './segments'
import { providerIds } from './transcription'
import { guidance, labels, type Model } from './providers'
import type { Provider } from './transcription'
import { Badge, Button, Dialog, EmptyState, Progress } from './ui'

const statusLabels = {
  pending: 'Pending', queued: 'Queued', transcribing: 'Transcribing', transcribed: 'Transcribed', failed: 'Failed',
  in_review: 'In review', reviewed: 'Reviewed',
}

export function ReviewWorkspace({ projectTitle, projectId, preparation, store, models }: {
  projectTitle: string; projectId?: string; preparation?: Preparation; store: ReviewStore; models: Model[]
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const project = projectId ? snapshot.projects[projectId] : undefined
  const media = preparation?.media
  if (!projectId || !project || !media || project.mediaId !== media.id || preparation?.conversion?.output !== 'speech') {
    return <main id="main" className="content">
      <div className="page-heading"><h1>Transcribe &amp; Review</h1></div>
      <section className="panel">
        <EmptyState icon={<ListChecks size={25} />} title="Prepare a project recording first"
          description="Import a recording and prepare its audio before transcribing segments.">
          <Link to="/workspace/prepare" className="button button-primary">Go to Prepare</Link>
        </EmptyState>
      </section>
    </main>
  }
  return <ReviewEditor projectTitle={projectTitle} key={`${projectId}/${media.id}`} store={store} projectId={projectId}
    snapshot={snapshot} video={media.playback_kind === 'video'} models={models} />
}

function ReviewEditor({ projectTitle, store, projectId, snapshot, video, models }: {
  projectTitle: string; models: Model[]
  store: ReviewStore; projectId: string; snapshot: ReturnType<ReviewStore['getSnapshot']>; video: boolean
}) {
  const [viewId, setViewId] = useState<string>()
  const [checked, setChecked] = useState<string[]>([])
  const [confirm, setConfirm] = useState<string[]>()
  const [showOriginal, setShowOriginal] = useState(false)
  const [confirmRestore, setConfirmRestore] = useState(false)
  const project = snapshot.projects[projectId]
  const active = snapshot.active?.projectId === projectId ? snapshot.active : undefined
  const included = project.segments.filter(({ included }) => included)
  const selected = included.find(({ id }) => id === viewId) ?? included[0]
  const entry = selected ? project.entries[selected.id] : undefined
  const provider = selected ? project.overrides[selected.id] ?? project.defaultProvider : project.defaultProvider
  const status = reviewStatus(entry)
  const selectedIds = included.filter(({ id }) => checked.includes(id)).map(({ id }) => id)
  const pendingIds = included.filter(({ id }) => reviewStatus(project.entries[id]) === 'pending').map(({ id }) => id)
  const completed = included.filter(({ id }) => project.entries[id]?.result).length
  const reviewed = included.filter(({ id }) => project.entries[id]?.result && project.entries[id]?.reviewState === 'reviewed').length
  const selectedIndex = included.indexOf(selected)
  const busy = !!snapshot.active
  const providerLabels = models.length ? labels(models) : Object.fromEntries(providerIds.map(id => [id, id]))
  const model = models.find(item => item.id === provider)
  const [notice, setNotice] = useState<{ model: Model; text: string }>()
  useEffect(() => {
    if (!model || busy) return
    const controller = new AbortController()
    void guidance(model, controller.signal).then(text => {
      if (!controller.signal.aborted) setNotice({ model, text })
    }).catch(() => {
      if (!controller.signal.aborted) setNotice({ model, text: 'Provider status unavailable. Check your backend connection.' })
    })
    return () => controller.abort()
  }, [model, busy])

  function submit(ids: string[]) {
    if (!ids.length || busy) return
    if (ids.some((id) => project.entries[id]?.result)) setConfirm(ids)
    else void store.start(projectId, ids)
  }

  return <main id="main" tabIndex={-1} className="content segment-content">
    <div className="page-heading segment-heading">
      <div><h1>Transcribe &amp; Review</h1><p>Transcribe included segments and check the output against the source.</p></div>
    </div>
    {active ? <BatchStatus batch={active} stop={() => store.stop(projectId)} /> :
      snapshot.active && <p className="panel prepare-notice" role="status">Another project is transcribing. You can review existing results while it finishes.</p>}
    {!active && project.lastBatch && <BatchStatus batch={project.lastBatch} />}
    {!selected ? <section className="panel">
      <EmptyState icon={<ListChecks size={25} />} title="No included segments"
        description="Restore or keep a range in Segment to make it available for transcription.">
        <Link to="/workspace/segment" className="button">Go to Segment</Link>
      </EmptyState>
    </section> : <div className="review-grid">
      <aside className="panel review-sidebar" aria-label="Included segments">
        <div className="review-list-heading">
          <h2>Segments</h2><p>{completed} of {included.length} transcribed · {reviewed} of {included.length} reviewed</p>
          <Progress value={included.length ? reviewed * 100 / included.length : 0} label="Reviewed segments" />
        </div>
        <ul className="review-list">
          {included.map((segment, index) => {
            const state = reviewStatus(project.entries[segment.id])
            return <li key={segment.id} className={segment.id === selected.id ? 'review-row-active' : ''}>
              <input type="checkbox" checked={checked.includes(segment.id)} aria-label={`Select segment ${index + 1} for batch`}
                onChange={(event) => setChecked(event.target.checked
                  ? [...checked, segment.id] : checked.filter((id) => id !== segment.id))} />
              <button type="button" aria-pressed={segment.id === selected.id} onClick={() => setViewId(segment.id)}>
                <span><strong>Segment {index + 1}</strong> <Badge tone={state === 'failed' ? 'warning' : state === 'reviewed' ? 'success' : 'neutral'}>{statusLabels[state]}</Badge></span>
                {project.entries[segment.id]?.result && ['failed', 'queued', 'transcribing'].includes(state) &&
                  <span>Review: {statusLabels[project.entries[segment.id].reviewState ?? 'transcribed']}</span>}
                <span className="segment-time">{timestamp(segment.startMs)} – {timestamp(segment.endMs)}</span>
                <span className="segment-time">Duration {timestamp(segment.endMs - segment.startMs)}</span>
              </button>
            </li>
          })}
        </ul>
        <div className="review-batch-actions">
          <Button primary disabled={busy || !selectedIds.length} onClick={() => submit(selectedIds)}>
            <Zap size={15} /> Transcribe Selected{selectedIds.length > 0 && ` (${selectedIds.length})`}
          </Button>
          <Button disabled={busy || !pendingIds.length} onClick={() => submit(pendingIds)}>Transcribe All Pending</Button>
        </div>
      </aside>
      <div className="review-detail">
        <div className="segment-toolbar">
          <Button disabled={selectedIndex <= 0} onClick={() => { setViewId(included[selectedIndex - 1].id); setShowOriginal(false) }}>Previous segment</Button>
          <Button disabled={selectedIndex >= included.length - 1} onClick={() => { setViewId(included[selectedIndex + 1].id); setShowOriginal(false) }}>Next segment</Button>
        </div>
        <section className="panel review-card review-providers" aria-label="Transcription provider">
          <div className="review-provider-field">
            <label className="field-label" htmlFor="project-provider">Project provider</label>
            <select className="control" disabled={busy} id="project-provider" value={project.defaultProvider}
              onChange={(event) => store.setDefault(projectId, event.target.value as Provider)}>
              {Object.entries(providerLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
            </select>
          </div>
          <div className="review-provider-field">
            <label className="field-label" htmlFor="segment-provider">Segment provider</label>
            <select className="control" disabled={!!entry?.job} id="segment-provider" value={project.overrides[selected.id] ?? ''}
              onChange={(event) => store.setOverride(projectId, selected.id, (event.target.value || undefined) as Provider | undefined)}>
              <option value="">Use project provider</option>
              {Object.entries(providerLabels).map(([value, label]) => <option key={value} value={value}>{label}{entry?.alternatives?.[value as Provider] || entry?.result?.provider === value ? " (saved)" : ""}</option>)}
            </select>
          </div>
          <Button primary className="review-submit" disabled={busy} onClick={() => submit([selected.id])}>
            {entry?.result || status === 'failed' ? <RotateCcw size={15} /> : <Zap size={15} />}
            {status === 'failed' ? 'Retry Segment' : entry?.result ? 'Re-transcribe' : 'Transcribe Segment'}
          </Button>
        </section>
        {!busy && !entry?.error && notice && notice.model === model && notice.text &&
          <p role="status">{notice.text} <Link className="underline" to="/settings">Manage models</Link></p>}
        <SegmentPlayback filename={`${projectTitle} - Segment ${selectedIndex + 1}.wav`} key={`${selected.id}/${selected.startMs}/${selected.endMs}`} segment={selected} video={video} />
        <section className="panel review-card" aria-labelledby="review-transcript">
          <div className="segment-toolbar">
            <h2 id="review-transcript">Segment {included.indexOf(selected) + 1} transcript</h2>
            <span className="segment-time">{timestamp(selected.startMs)} – {timestamp(selected.endMs)}</span>
          </div>
          {entry?.error && <p className="prepare-error" role="alert">{entry.error}{' '}
            <Link className="underline" to="/settings">Check model files, device or credentials in Settings</Link>
          </p>}
          {entry?.outdated && status === 'pending' && <p className="review-result-meta" role="status">This segment changed. Transcribe the updated range to see its transcript.</p>}
          {entry?.result ? <>
            <p className="review-result-meta">
              {entry.error || entry.job ? 'Previous transcript · ' : 'Machine-generated · '}
              {providerLabels[entry.result.provider]} · {entry.result.model}
            </p>
            <div className="segment-toolbar">
              <Button aria-pressed={showOriginal} onClick={() => setShowOriginal(!showOriginal)}>
                {showOriginal ? 'Edit transcript' : 'View original AI transcript'}
              </Button>
              <Button disabled={!!entry.job || entry.correctedText == null} onClick={() => setConfirmRestore(true)}>Restore Original</Button>
              <Button primary disabled={!!entry.job || entry.reviewState === 'reviewed'} onClick={() => store.markReviewed(projectId, selected.id)}>Mark as Reviewed</Button>
            </div>
            {showOriginal
              ? <div className="review-transcript" lang="am" dir="auto">{entry.result.text}</div>
              : <TranscriptEditor key={`${selected.id}/${provider}`} disabled={!!entry.job} marks={entry.highlights ?? []}
                text={entry.correctedText ?? entry.result.text}
                highlight={(start, end) => store.highlight(projectId, selected.id, start, end)}
                remove={index => store.removeHighlight(projectId, selected.id, index)}
                edit={(text, caret) => store.edit(projectId, selected.id, text, caret)} />}
            <p className="review-result-meta">Audio {entry.result.duration_seconds.toFixed(3)} s · Processing {entry.result.processing_seconds.toFixed(2)} s
              {entry.result.input_tokens != null && ` · Input tokens ${entry.result.input_tokens.toLocaleString()}`}
              {entry.result.output_tokens != null && ` · Output tokens ${entry.result.output_tokens.toLocaleString()}`}
            </p>
          </> : <EmptyState icon={<AudioLines size={23} />} title={
            status === 'queued' ? 'Waiting to transcribe' : status === 'transcribing' ? 'Transcribing this segment' : 'No transcript yet'
          } description={entry?.job ? providerLabels[entry.job.request.provider] :
            status === 'failed' ? 'Retry this segment or choose a different provider.' : `Ready to use ${providerLabels[provider]}.`} />}
        </section>
      </div>
    </div>}
    {confirm && <Dialog title="Replace existing transcripts?" onClose={() => setConfirm(undefined)}>
      <p className="dialog-description">Successful requests replace only the selected providers? transcripts, corrections and highlights. Failed requests keep the previous text and review state.</p>
      <div className="dialog-actions">
        <Button onClick={() => setConfirm(undefined)}>Cancel</Button>
        <Button primary onClick={() => { void store.start(projectId, confirm, true); setConfirm(undefined) }}>Confirm Re-transcription</Button>
      </div>
    </Dialog>}
    {confirmRestore && selected && <Dialog title="Restore original transcript?" onClose={() => setConfirmRestore(false)}>
      <p className="dialog-description">Your corrections for this segment will be replaced by the original AI transcript.</p>
      <div className="dialog-actions">
        <Button onClick={() => setConfirmRestore(false)}>Cancel</Button>
        <Button primary onClick={() => { store.restoreOriginal(projectId, selected.id); setConfirmRestore(false); setShowOriginal(false) }}>Restore Original</Button>
      </div>
    </Dialog>}
  </main>
}

function BatchStatus({ batch, stop }: { batch: Batch; stop?: () => void }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (batch.finishedAt !== undefined) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [batch.startedAt, batch.finishedAt])
  const complete = batch.finishedAt !== undefined
  const elapsed = Math.max(0, (batch.finishedAt ?? now) - batch.startedAt)
  return <section className="panel review-card review-run" aria-label="Transcription batch">
    <div className="segment-toolbar">
      <div role="status">
        <strong>{complete ? 'Batch finished' : batch.stopping ? 'Stopping after the current request' : 'Transcription in progress'}</strong>
        <p>{batch.succeeded} of {batch.total} completed · {batch.failed} failed
          {batch.skipped > 0 && ` · ${batch.skipped} skipped`} · {Math.floor(elapsed / 1000)} s elapsed</p>
      </div>
      {stop && <Button disabled={batch.stopping} onClick={stop}><Square size={14} /> Stop After Current</Button>}
    </div>
    {!complete && <Progress label="Transcription in progress" />}
  </section>
}
