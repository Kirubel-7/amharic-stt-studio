import { useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router'
import {
  ArrowDownToLine, ArrowRight, AudioLines, ChevronRight, FileAudio,
  FolderOpen, ListChecks, Plus, RefreshCw, Scissors, Search, Server, Settings2,
} from 'lucide-react'
import { healthLabel, useBackendHealth } from './health'
import type { Health } from './health'
import { formatDuration } from './media'
import type { Media, Preparation } from './media'
import { Prepare } from './Prepare'
import { ReviewWorkspace } from './ReviewWorkspace'
import { createReviewStore } from './reviewStore'
import { SegmentWorkspace } from './SegmentWorkspace'
import { createSegmentDraft } from './segments'
import type { SegmentDraft } from './segments'
import { transcribe } from './transcription'
import { Badge, Button, Dialog, EmptyState, Input, Progress } from './ui'

type Project = { id: string; title: string; createdAt: Date }

const steps = [
  { path: 'prepare', label: 'Prepare', title: 'Prepare Media', icon: FileAudio },
  { path: 'segment', label: 'Segment', title: 'Segment Audio', icon: Scissors },
  { path: 'review', label: 'Transcribe & Review', title: 'Transcribe & Review', icon: ListChecks },
  { path: 'export', label: 'Export', title: 'Export', icon: ArrowDownToLine, description: 'Transcript preview and file export will be available here.' },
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
  const active = projects.find((project) => project.id === activeId)
  const activePreparation = activeId ? preparations[activeId] : undefined
  const { health, retry } = useBackendHealth()
  const navigate = useNavigate()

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

  function openProject(project: Project) {
    setActiveId(project.id)
    navigate('/workspace/prepare')
  }

  function createProject(title: string) {
    const project = { id: crypto.randomUUID(), title, createdAt: new Date() }
    setProjects((previous) => [project, ...previous])
    openProject(project)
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
            {active && <Badge><FolderOpen size={13} /><span className="active-title" title={active.title}>Active: {active.title}</span></Badge>}
            <HealthBadge health={health} />
          </div>
        </div>
      </header>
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
                  ? <ReviewWorkspace projectId={activeId} preparation={activePreparation} store={reviewStore} />
                  : undefined}
            </Workspace>
          } />
        ))}
        <Route path="/settings" element={<Settings health={health} retry={retry} />} />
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
        <span>{projects.length} {projects.length === 1 ? 'project' : 'projects'} in this session</span>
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
                <EmptyState icon={<FolderOpen size={25} />} title="No projects yet" description="Create a project to open a workspace for this session.">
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
          <p className="dialog-description">Projects created here last until you reload or close this tab.</p>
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

function Settings({ health, retry }: { health: Health; retry: () => void }) {
  return (
    <main id="main" tabIndex={-1} className="content settings">
      <div className="page-heading"><div><h1>Settings</h1><p>Check the connection to your local backend.</p></div></div>
      <section className="panel settings-card">
        <div className="settings-heading">
          <Server size={20} />
          <h2>Local backend</h2>
          <HealthBadge health={health} />
        </div>
        {health === 'checking' && <Progress label="Checking backend connection" />}
        {health === 'online' && <p>The health check passed.</p>}
        {health === 'offline' && <p role="alert">Start FastAPI on port 8000, then check again. You can keep using Projects and the workspace while it is offline.</p>}
        <Button onClick={retry} disabled={health === 'checking'}><RefreshCw size={15} /> Check again</Button>
      </section>
      <section className="panel settings-card">
        <div className="settings-heading"><Settings2 size={20} /><h2>Provider and device settings</h2></div>
        <p>Configuration controls will be available here in a later phase.</p>
      </section>
    </main>
  )
}
