import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router'
import {
  ArrowDownToLine, ArrowRight, AudioLines, ChevronRight, FileAudio,
  FolderOpen, ListChecks, Plus, RefreshCw, Scissors, Search, Server,
} from 'lucide-react'
import { healthLabel, useBackendHealth } from './health'
import type { Health } from './health'
import { formatDuration } from './media'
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
import { createProject as createRemoteProject, createSaveQueue, getMedia, getProject, hasSpeech, listProjects, projectContent, saveProject } from './projects'
import type { ProjectRecord } from './projects'

type Project = { id: string; title: string; createdAt: Date }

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
        id: record.id, title: record.title, createdAt: new Date(record.created_at),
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
        overrides: Object.fromEntries(record.segments.filter((segment) => segment.provider).map((segment) => [segment.id, segment.provider!])),
        entries: Object.fromEntries(record.segments.filter((segment) => segment.transcript).map((segment) =>
          [segment.id, { result: { ...segment.transcript!, projectId: record.id },
            correctedText: segment.corrected_text ?? null, reviewState: segment.review_state ?? 'transcribed' }])) })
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

  async function openProject(project: Project) {
    try {
      if (!loaded.current.has(project.id)) await restore(await getProject(project.id))
      setProjectError('')
      setActiveId(project.id)
      navigate('/workspace/prepare')
    } catch { setProjectError('Could not open this project or its media. Check the backend connection.') }
  }

  async function createProject(title: string) {
    try {
      const record = await createRemoteProject(title)
      const project = { id: record.id, title: record.title, createdAt: new Date(record.created_at) }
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
      <Routes>
        <Route path="/" element={<Navigate to="/projects" replace />} />
        <Route path="/projects" element={<Projects projects={projects} activeId={activeId} preparations={preparations} onCreate={createProject} onOpen={openProject} />} />
        <Route path="/workspace" element={<Navigate to="/workspace/prepare" replace />} />
        {steps.map((step) => (
          <Route key={step.path} path={`/workspace/${step.path}`} element={
            <Workspace active={active} step={step} media={activePreparation?.media}>
              {step.path === 'prepare'
                ? <Prepare activeId={activeId} preparations={preparations} update={updatePreparation} />
                : step.path === 'segment' ? <SegmentWorkspace
                  preparation={activePreparation}
                  saved={activeId ? segmentation[activeId] : undefined}
                  onChange={(draft) => {
                    if (!activeId || reviewStore.getSnapshot().projects[activeId]?.mediaId !== draft.mediaId) return
                    reviewStore.setSource(activeId, draft.mediaId, draft.segments)
                    setSegmentation((previous) => ({ ...previous, [activeId]: draft }))
                  }}
                /> : step.path === 'review'
                  ? <ReviewWorkspace projectId={activeId} preparation={activePreparation} store={reviewStore} models={models} />
                  : activeId ? <ExportWorkspace key={activeId} id={activeId} saves={saves} /> : undefined}
            </Workspace>
          } />
        ))}
        <Route path="/settings" element={<Settings health={health} retry={retry}>
          {registryError && <p role="alert" className="prepare-error">{registryError}</p>}
          <ModelSettings models={models} online={health === 'online' && !registryError} transcribing={!!review.active} />
        </Settings>} />
        <Route path="*" element={<Navigate to="/projects" replace />} />
      </Routes>
    </>
  )
}

function Projects({ projects, activeId, preparations, onCreate, onOpen }: {
  projects: Project[]
  activeId?: string
  preparations: Record<string, Preparation>
  onCreate: (title: string) => void
  onOpen: (project: Project) => void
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
                <th scope="row" className="project-name" dir="auto">{project.title}</th>
                <td>{preparations[project.id]?.media ? formatDuration(preparations[project.id].media!.duration_seconds) : '—'}</td>
                <td><div className="table-progress">Not started <Progress value={0} label="Review progress" /></div></td>
                <td>{project.createdAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</td>
                <td><Button onClick={() => onOpen(project)}>{activeId === project.id ? 'Resume' : 'Open'}<ArrowRight size={14} /></Button></td>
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
