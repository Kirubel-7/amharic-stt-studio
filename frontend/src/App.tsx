import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router'
import {
  ArrowDownToLine, ArrowRight, AudioLines, ChevronRight, FileAudio,
  FolderOpen, ListChecks, Pencil, Plus, RefreshCw, Scissors, Search, Server,
} from 'lucide-react'
import { healthLabel, useBackendHealth } from './health'
import type { Health } from './health'
import { formatDuration, formatSize } from './media'
import type { Media, Preparation } from './media'
import { Prepare } from './Prepare'
import { ExportWorkspace } from './ExportWorkspace'
import { ReviewWorkspace } from './ReviewWorkspace'
import { createReviewStore } from './reviewStore'
import { SegmentWorkspace } from './SegmentWorkspace'
import { createSegmentDraft } from './segments'
import type { SegmentDraft } from './segments'
import { transcribe } from './transcription'
import { discover, type Model } from './providers'
import { ModelSettings } from './ModelSettings'
import { Badge, Button, Dialog, EmptyState, Input, Progress } from './ui'
import { cleanupMedia, deleteProject, storageUsage, createProject as createRemoteProject, createSaveQueue, getMedia, getProject, hasSpeech, listProjects, projectContent, projectProgress, saveProject } from './projects'
import type { ProjectRecord } from './projects'

type Project = { id: string; title: string; createdAt: Date; progress: ReturnType<typeof projectProgress> }

const steps = [
  { path: 'prepare', label: 'Prepare', title: 'Prepare Media', icon: FileAudio },
  { path: 'segment', label: 'Segment', title: 'Segment Audio', icon: Scissors },
  { path: 'review', label: 'Transcribe & Review', title: 'Transcribe & Review', icon: ListChecks },
  { path: 'export', label: 'Export', title: 'Export', icon: ArrowDownToLine, description: 'Open a project to prepare a document.' },
]

function HealthBadge({ health }: { health: Health }) {
  return (
    <span role="status">
      <Badge tone={health === 'online' ? 'success' : health === 'offline' ? 'warning' : 'neutral'}>
        <span className="status-dot" /> {healthLabel[health]}
      </Badge>
    </span>
  )
}

export function App() {
  const [projects, setProjects] = useState<Project[]>([])
  const [activeId, setActiveId] = useState<string>()
  const [preparations, setPreparations] = useState<Record<string, Preparation>>({})
  const [segmentation, setSegmentation] = useState<Record<string, SegmentDraft>>({})
  const [reviewStore] = useState(() => createReviewStore(transcribe))
  const review = useSyncExternalStore(reviewStore.subscribe, reviewStore.getSnapshot)
  const [saves] = useState(() => createSaveQueue(saveProject))
  const [, setSaveVersion] = useState(0)
  const [projectError, setProjectError] = useState('')
  const [deleting, setDeleting] = useState<Project>()
  const [removing, setRemoving] = useState(false)
  const loaded = useRef(new Set<string>())
  const active = projects.find((project) => project.id === activeId)
  const activePreparation = activeId ? preparations[activeId] : undefined
  const { health, retry } = useBackendHealth()
  const [models, setModels] = useState<Model[]>([])
  const [registryError, setRegistryError] = useState('')
  useEffect(() => {
    if (health !== 'online') return
    const controller = new AbortController()
    void discover(controller.signal).then(rows => {
      if (!controller.signal.aborted) { setModels(rows); setRegistryError('') }
    }).catch(() => {
      if (!controller.signal.aborted) setRegistryError('Could not load the provider registry. Check the backend again.')
    })
    return () => controller.abort()
  }, [health])
  const navigate = useNavigate()

  useEffect(() => saves.subscribe(() => setSaveVersion((version) => version + 1)), [saves])
  useEffect(() => {
    void listProjects().then((records) => setProjects((previous) => [
      ...previous,
      ...records.filter((record) => !previous.some((item) => item.id === record.id)).map((record) => ({
        id: record.id, title: record.title, createdAt: new Date(record.created_at), progress: projectProgress(record),
      })),
    ])).catch(() => setProjectError('Could not load projects. Check the backend connection.'))
  }, [])
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (saves.dirtyAny()) { event.preventDefault(); event.returnValue = '' }
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [saves])
  useLayoutEffect(() => {
    for (const project of projects) {
      if (!loaded.current.has(project.id)) continue
      const source = review.projects[project.id]
      const media = preparations[project.id]?.media
      const content = projectContent(project.title, media, source,
        saves.content(project.id)?.default_provider ?? 'saarai', saves.content(project.id)?.media_id ?? null)
      if (content) saves.update(project.id, { ...content, document: saves.content(project.id)?.document })
    }
  }, [projects, preparations, review, saves])

  async function restore(record: ProjectRecord) {
    const media = record.media_id ? await getMedia(record.media_id) : undefined
    const speech = media ? await hasSpeech(media.id) : false
    const segments = record.segments.map((segment) => ({ id: segment.id, mediaId: record.media_id!,
      startMs: segment.start_ms, endMs: segment.end_ms, included: segment.included }))
    if (media) {
      setPreparations((previous) => ({ ...previous, [record.id]: { media,
        conversion: speech ? { media_id: media.id, output: 'speech', format: 'wav', size_bytes: 0 } : undefined } }))
      setSegmentation((previous) => ({ ...previous, [record.id]: { mediaId: media.id, segments, selections: [], past: [], future: [] } }))
      reviewStore.restore(record.id, { mediaId: media.id, segments, defaultProvider: record.default_provider,
        overrides: Object.fromEntries(record.segments.map(segment => {
          // Older projects could retain a successful result after switching providers.
          const selected = segment.provider ?? record.default_provider
          return [segment.id, segment.transcript && segment.transcript.provider !== selected
            ? segment.transcript.provider : segment.provider ?? undefined]
        })),
        entries: Object.fromEntries(record.segments.filter(s => s.transcript || Object.keys(s.alternatives ?? {}).length).map((segment) =>
          [segment.id, { alternatives: segment.alternatives,
            result: segment.transcript ? { ...segment.transcript, projectId: record.id } : undefined,
            highlights: segment.highlights ?? [], correctedText: segment.corrected_text ?? null, reviewState: segment.review_state ?? 'transcribed' }])) })
    }
    saves.initialize(record)
    loaded.current.add(record.id)
  }

  function updatePreparation(key: string, changes: Partial<Preparation>) {
    if (key !== 'standalone' && changes.media) {
      const { id, duration_seconds } = changes.media
      reviewStore.setSource(key, id, createSegmentDraft(id, Math.max(1, Math.round(duration_seconds * 1000))).segments)
    }
    setPreparations((previous) => ({
      ...previous,
      [key]: { ...previous[key], ...changes },
    }))
  }

  const preparing = Object.values(preparations).some(item => item.pending)

  function forgetMedia(ids: string[], projectId?: string) {
    setPreparations(previous => {
      const next = { ...previous }
      if (projectId) delete next[projectId]
      for (const [key, item] of Object.entries(next)) {
        if (item.media && ids.includes(item.media.id)) delete next[key]
        else if (item.retry && typeof item.retry === 'object' && 'source' in item.retry &&
          ids.includes(item.retry.source.id)) next[key] = { ...item, retry: undefined, cancelled: false, error: undefined }
      }
      return next
    })
  }

  async function removeProject(id: string) {
    setRemoving(true)
    try {
      const result = await deleteProject(id)
      loaded.current.delete(id)
      saves.remove(id)
      reviewStore.remove(id)
      forgetMedia(result.removed, id)
      setSegmentation(previous => {
        const next = { ...previous }
        delete next[id]
        return next
      })
      setActiveId(current => current === id ? undefined : current)
      setProjects(previous => previous.filter(project => project.id !== id))
      setProjectError(result.failed ? 'Project deleted. Some files could not be removed. Retry cleanup in Settings.' : '')
    } catch {
      setProjectError('Could not confirm project deletion. Check the backend and reload the project list.')
    } finally {
      setRemoving(false)
      setDeleting(undefined)
    }
  }

  async function openProject(project: Project) {
    try {
      if (!loaded.current.has(project.id)) await restore(await getProject(project.id))
      setProjectError('')
      setActiveId(project.id)
      navigate('/workspace/prepare')
    } catch { setProjectError('Could not open this project or its media. Check the backend connection.') }
  }

  async function renameProject(id: string, title: string) {
    // Unopened projects need their saved content, but no media or model loading.
    if (!saves.content(id)) {
      const record = await getProject(id)
      if (!saves.content(id)) saves.initialize(record)
    }
    const content = saves.content(id)!
    saves.update(id, { ...content, title })
    setProjects(previous => previous.map(project => project.id === id ? { ...project, title } : project))
  }

  async function createProject(title: string) {
    try {
      const record = await createRemoteProject(title)
      const project = { id: record.id, title: record.title, createdAt: new Date(record.created_at), progress: projectProgress(record) }
      await restore(record)
      setProjects((previous) => [project, ...previous])
      setProjectError('')
      setActiveId(project.id)
      navigate('/workspace/prepare')
    } catch { setProjectError('Could not create the project. Check the backend connection and try again.') }
  }

  return (
    <>
      <a href="#main" className="skip-link">Skip to content</a>
      <header className="app-header">
        <div className="header-inner">
          <Link to="/projects" className="brand">
            <span className="brand-mark"><AudioLines size={18} /></span>
            <span>Amharic STT Studio</span>
          </Link>
          <nav className="main-nav" aria-label="Main navigation">
            <NavLink to="/projects">Projects</NavLink>
            <NavLink to="/workspace">Active workspace</NavLink>
            <NavLink to="/settings">Settings</NavLink>
          </nav>
          <div className="header-status">
            {activeId && saves.get(activeId) && <span role="status">{saves.get(activeId)?.state}
              {saves.get(activeId)?.state === 'Save failed' && <> — {saves.get(activeId)?.error}
                {!saves.get(activeId)?.conflict && <Button onClick={() => saves.retry(activeId)}>Retry</Button>}</>}
            </span>}
            {active && <Badge><FolderOpen size={13} /><span className="active-title" title={active.title}>Active: {active.title}</span></Badge>}
            <HealthBadge health={health} />
          </div>
        </div>
      </header>
      {projectError && <p role="alert" className="prepare-error">{projectError}</p>}
      {deleting && <Dialog title="Delete project?" onClose={() => { if (!removing) setDeleting(undefined) }}>
        <p className="dialog-description">Permanently delete <strong dir="auto">{deleting.title}</strong>, its segments,
          transcripts, corrections, saved settings and imported media used only by this project?
          Shared media and original files will stay on disk. This cannot be undone.</p>
        {preparations[deleting.id]?.pending || review.active?.projectId === deleting.id || saves.get(deleting.id)?.state === 'Saving'
          ? <p role="status">Finish or stop this project's active work before deleting it.</p>
          : <div className="dialog-actions">
            <Button disabled={removing} onClick={() => setDeleting(undefined)}>Cancel</Button>
            <Button disabled={removing} onClick={() => void removeProject(deleting.id)}>{removing ? 'Deleting...' : 'Delete permanently'}</Button>
          </div>}
      </Dialog>}
      <Routes>
        <Route path="/" element={<Navigate to="/projects" replace />} />
        <Route path="/projects" element={<Projects onRename={renameProject} saves={saves} projects={projects} activeId={activeId} preparations={preparations} onCreate={createProject} onOpen={openProject} onDelete={setDeleting} />} />
        <Route path="/workspace" element={<Navigate to="/workspace/prepare" replace />} />
        {steps.map((step) => (
          <Route key={step.path} path={`/workspace/${step.path}`} element={
            <Workspace active={active} step={step} media={activePreparation?.media}>
              {step.path === 'prepare'
                ? <Prepare activeId={activeId} preparations={preparations} update={updatePreparation} />
                : step.path === 'segment' ? <SegmentWorkspace
                  preparation={activePreparation}
                  saved={activeId ? segmentation[activeId] : undefined}
                  initialSegments={activeId ? review.projects[activeId]?.segments : undefined}
                  onChange={(draft) => {
                    if (!activeId || reviewStore.getSnapshot().projects[activeId]?.mediaId !== draft.mediaId) return
                    reviewStore.setSource(activeId, draft.mediaId, draft.segments)
                    setSegmentation((previous) => ({ ...previous, [activeId]: draft }))
                  }}
                /> : step.path === 'review'
                  ? <ReviewWorkspace projectTitle={active?.title ?? "Project"} projectId={activeId} preparation={activePreparation} store={reviewStore} models={models} />
                  : activeId ? <ExportWorkspace key={activeId} id={activeId} saves={saves} /> : undefined}
            </Workspace>
          } />
        ))}
        <Route path="/settings" element={<Settings health={health} retry={retry}>
          <MediaStorage online={health === 'online'} busy={preparing || saves.dirtyAny() || !!review.active} onRemoved={forgetMedia} />
          {registryError && <p role="alert" className="prepare-error">{registryError}</p>}
          <ModelSettings models={models} online={health === 'online' && !registryError} transcribing={!!review.active} />
        </Settings>} />
        <Route path="*" element={<Navigate to="/projects" replace />} />
      </Routes>
    </>
  )
}

function ProjectProgress({ progress, preparation }: {
  progress: ReturnType<typeof projectProgress>
  preparation?: Preparation
}) {
  const { mediaId, segmented, included, transcription, review } = progress
  const local = preparation?.media?.id === mediaId
  const [check, setCheck] = useState<{ id: string; prepared?: boolean }>()
  useEffect(() => {
    if (!mediaId || local) return
    let cancelled = false
    void hasSpeech(mediaId).then(prepared => {
      if (!cancelled) setCheck({ id: mediaId, prepared })
    }).catch(() => {
      if (!cancelled) setCheck({ id: mediaId })
    })
    return () => { cancelled = true }
  }, [mediaId, local])

  if (!mediaId) return preparation?.pending ? 'Preparing media' : 'Not started'
  if (!local && check?.id !== mediaId) return 'Checking audio?'
  const prepared = local ? preparation?.conversion?.output === 'speech' : check?.prepared
  if (prepared === undefined) return 'Audio status unavailable'
  if (!prepared) return 'Media preparation needed'
  if (!included) return 'No included segments'

  return <div className="table-progress">
    <div>{segmented ? `${included} included ${included === 1 ? 'segment' : 'segments'}` : 'Media prepared'}</div>
    <div>Transcribed {transcription}%</div>
    <Progress value={transcription} label="Transcription progress" />
    <div>Reviewed {review}%</div>
    <Progress value={review} label="Human review progress" />
  </div>
}

function ProjectName({ project, onRename }: {
  project: Project
  onRename: (id: string, title: string) => Promise<void>
}) {
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  function close() {
    setDraft(undefined)
    setError('')
  }

  if (draft === undefined) return <div className="flex items-center gap-2">
    <span dir="auto">{project.title}</span>
    <button type="button" className="cursor-pointer rounded p-1 text-studio-muted hover:bg-studio-canvas"
      title="Rename project" aria-label={`Rename ${project.title}`} onClick={() => setDraft(project.title)}>
      <Pencil size={15} />
    </button>
  </div>

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const title = draft?.trim()
    if (!title || saving) return
    if (title === project.title) return close()
    setSaving(true)
    try {
      await onRename(project.id, title)
      close()
    } catch {
      setError('Could not load the project. Try again.')
    } finally { setSaving(false) }
  }

  return <form onSubmit={submit} className="flex flex-wrap gap-2"
    onKeyDown={event => { if (event.key === 'Escape' && !saving) close() }}>
    <Input autoFocus required maxLength={100} aria-label="Project name" dir="auto" value={draft}
      disabled={saving} onFocus={event => event.target.select()} onChange={event => setDraft(event.target.value)} />
    <Button primary type="submit" disabled={saving || !draft.trim()}>Save</Button>
    <Button disabled={saving} onClick={close}>Cancel</Button>
    {error && <span role="alert" className="prepare-error">{error}</span>}
  </form>
}

function Projects({ onRename, saves, projects, activeId, preparations, onCreate, onOpen, onDelete }: {
  saves: ReturnType<typeof createSaveQueue>
  projects: Project[]
  activeId?: string
  preparations: Record<string, Preparation>
  onRename: (id: string, title: string) => Promise<void>
  onCreate: (title: string) => void
  onOpen: (project: Project) => void
  onDelete: (project: Project) => void
}) {
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const filtered = projects.filter(({ title }) => title.toLowerCase().includes(query.trim().toLowerCase()))
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (name.trim()) onCreate(name.trim())
  }
  function openDialog() {
    setName('')
    setCreating(true)
  }

  return (
    <main id="main" tabIndex={-1} className="content">
      <div className="page-heading">
        <div>
          <h1>Projects</h1>
          <p>Open a transcription project or start a new workspace.</p>
        </div>
        <Button primary onClick={openDialog}><Plus size={17} /> New Project</Button>
      </div>
      <div className="project-toolbar">
        <label className="search">
          <Search size={16} aria-hidden="true" />
          <span className="sr-only">Filter projects by title</span>
          <Input type="search" placeholder="Filter projects by title…" value={query} onChange={(event) => setQuery(event.target.value)} />
        </label>
        <span>{projects.length} {projects.length === 1 ? 'project' : 'projects'}</span>
      </div>
      <div className="panel table-panel">
        <table>
          <thead><tr><th>Project</th><th>Duration</th><th>Progress</th><th>Last modified</th><th>Action</th></tr></thead>
          <tbody>
            {filtered.map((project) => (
              <tr key={project.id}>
                <th scope="row" className="project-name">
                  <ProjectName project={project} onRename={onRename} />
                  {saves.get(project.id)?.state === 'Save failed' && <div role="alert" className="prepare-error">
                    {saves.get(project.id)?.error}
                    {!saves.get(project.id)?.conflict && <Button onClick={() => saves.retry(project.id)}>Retry</Button>}
                  </div>}
                </th>
                <td>{preparations[project.id]?.media ? formatDuration(preparations[project.id].media!.duration_seconds) : '—'}</td>
                <td><ProjectProgress progress={saves.progress(project.id) ?? project.progress}
                  preparation={preparations[project.id]} /></td>
                <td>{project.createdAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</td>
                <td><div className="flex justify-end gap-2">
                  <Button disabled={saves.get(project.id)?.state === 'Saving' && !preparations[project.id]} onClick={() => onOpen(project)}>{activeId === project.id ? 'Resume' : 'Open'}<ArrowRight size={14} /></Button>
                  <Button aria-label={`Delete ${project.title}`} onClick={() => onDelete(project)}>Delete</Button>
                </div></td>
              </tr>
            ))}
            {!filtered.length && <tr><td colSpan={5}>
              {projects.length === 0 ? (
                <EmptyState icon={<FolderOpen size={25} />} title="No projects yet" description="Create a project to open a workspace.">
                  <Button primary onClick={openDialog}><Plus size={16} /> New Project</Button>
                </EmptyState>
              ) : (
                <EmptyState icon={<Search size={24} />} title="No matching projects" description="Try searching for a different project title.">
                  <Button onClick={() => setQuery('')}>Clear filter</Button>
                </EmptyState>
              )}
            </td></tr>}
          </tbody>
        </table>
      </div>
      {creating && <Dialog title="New Project" onClose={() => setCreating(false)}>
        <form onSubmit={submit}>
          <p className="dialog-description">Projects are saved on this computer.</p>
          <label className="field-label" htmlFor="project-title">Project title</label>
          <Input id="project-title" autoFocus required maxLength={100} value={name} onChange={(event) => setName(event.target.value)} placeholder="Enter a project title" dir="auto" />
          <div className="dialog-actions">
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button primary type="submit" disabled={!name.trim()}>Create project</Button>
          </div>
        </form>
      </Dialog>}
    </main>
  )
}

function Workspace({ active, step, media, children }: {
  active?: Project; step: (typeof steps)[number]; media?: Media; children?: ReactNode
}) {
  const Icon = step.icon
  return (
    <>
      <div className="workspace-bar">
        <div className="workspace-inner">
          <div className="workspace-name">
            <FolderOpen size={16} /><span dir="auto">{active?.title ?? 'No active project'}</span>
            {media && <span className="media-duration">{formatDuration(media.duration_seconds)}</span>}
          </div>
          <nav aria-label="Workspace tasks" className="task-nav">
            {steps.map(({ path, label, icon: TaskIcon }, index) => (
              <span key={path} className="task-item">
                {index > 0 && <ChevronRight size={13} className="task-divider" aria-hidden="true" />}
                <NavLink to={`/workspace/${path}`}><TaskIcon size={15} />{label}</NavLink>
              </span>
            ))}
          </nav>
        </div>
      </div>
      {children ?? <main id="main" tabIndex={-1} className="content">
        <div className="page-heading"><div><h1>{step.title}</h1><p>{active ? 'Project workspace' : 'Open a project from Projects to associate it with this workspace.'}</p></div></div>
        <section className="panel">
          <EmptyState icon={<Icon size={25} />} title={`${step.label} tools`} description={step.description ?? 'Import a recording to prepare it for the workspace.'} />
        </section>
      </main>}
    </>
  )
}

function Settings({ health, retry, children }: { health: Health; retry: () => void; children: ReactNode }) {
  return (
    <main id="main" tabIndex={-1} className="content settings">
      <div className="page-heading"><div><h1>Settings</h1><p>Manage transcription models and preferences across all projects.</p></div></div>
      <section className="panel settings-card">
        <div className="settings-heading">
          <Server size={20} />
          <h2>Local backend</h2>
          <HealthBadge health={health} />
          <Button className="sm:ml-auto" onClick={retry} disabled={health === 'checking'}><RefreshCw size={15} /> Check again</Button>
        </div>
        {health === 'checking' && <Progress label="Checking backend connection" />}
        {health === 'offline' && <p role="alert">Start FastAPI on port 8000, then check again. You can keep using Projects and the workspace while it is offline.</p>}
      </section>
      {children}
    </main>
  )
}

function MediaStorage({ online, busy, onRemoved }: {
  online: boolean; busy: boolean; onRemoved: (ids: string[]) => void
}) {
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof storageUsage>>>()
  const [message, setMessage] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [cleaning, setCleaning] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!online) return
    let ignore = false
    void storageUsage().then(result => {
      if (!ignore) setUsage(result)
    }).catch(() => {
      if (!ignore) setMessage('Could not read media storage. Check the backend and try again.')
    })
    return () => { ignore = true }
  }, [online, busy, refresh])

  async function clean() {
    setCleaning(true)
    try {
      const result = await cleanupMedia()
      onRemoved(result.removed)
      setMessage(result.failed ? 'Some files could not be removed. Close open media and try again.' :
        `Removed ${result.removed.length} unused media imports.`)
    } catch {
      setMessage('Cleanup could not be confirmed. Check the backend and try again.')
    } finally {
      setRefresh(value => value + 1)
      setCleaning(false)
      setConfirming(false)
    }
  }

  return <section className="panel settings-card">
    <div className="settings-heading">
      <h2>Media storage</h2>
      <Button className="sm:ml-auto" disabled={!online || busy || !usage?.unused_bytes || cleaning}
        onClick={() => setConfirming(true)}>Clean up unused media</Button>
    </div>
    {online && usage && <p>{formatSize(usage.total_bytes)} used by imported media, previews and converted files.
      {' '}{formatSize(usage.unused_bytes)} unused.{usage.failed > 0 && ' Some files could not be measured.'}</p>}
    {busy && <p>Finish media work and save project changes before cleanup.</p>}
    {message && <p role="status">{message}</p>}
    {confirming && <Dialog title="Clean up unused media?" onClose={() => { if (!cleaning) setConfirming(false) }}>
      <p className="dialog-description">Permanently remove all app copies, previews and conversions unused by saved projects,
        including standalone imports and unused files from cancelled imports. Original files, models and provider settings
        will be kept. This cannot be undone.</p>
      <div className="dialog-actions">
        <Button disabled={cleaning} onClick={() => setConfirming(false)}>Cancel</Button>
        <Button disabled={cleaning || busy || !online} onClick={() => void clean()}>{cleaning ? 'Cleaning...' : 'Delete unused media'}</Button>
      </div>
    </Dialog>}
  </section>
}
