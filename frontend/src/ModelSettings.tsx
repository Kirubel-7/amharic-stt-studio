import { useEffect, useMemo, useRef, useState } from 'react'
import { Cloud, Download, HardDrive, Play, RefreshCw, Square } from 'lucide-react'
import { configuration, saveCredential, startOperation, supports, testConnection, watchModels } from './providers'
import type { Action, Config, Model, Status } from './providers'
import { Badge, Button, Progress } from './ui'
import { InferenceForm } from './InferenceForm'

const actions = { download: 'Download', preload: 'Preload', unload: 'Unload' }
const working = { download: 'Downloading', preload: 'Preloading', unload: 'Unloading' }
const availability = { ready: 'Downloaded', incomplete: 'Incomplete', missing: 'Not downloaded', unknown: 'Cache unknown' }

export function ModelSettings({ models, online, transcribing }: {
  models: Model[]; online: boolean; transcribing: boolean
}) {
  const local = useMemo(() => models.filter(m => m.provider_type === 'local'), [models])
  const cloud = models.filter(m => m.provider_type === 'cloud')
  const [rows, setRows] = useState<Status[]>([])
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [pending, setPending] = useState('')
  const expected = useRef<{ provider: Model['id']; id: string } | undefined>(undefined)
  const [refresh, setRefresh] = useState(0)
  const [saving, setSaving] = useState(false)
  const busy = !online || !!pending || !!error || saving || transcribing || rows.length !== local.length ||
    rows.some(r => r.operation?.state === 'running')

  useEffect(() => {
    if (!online || !local.length || pending) return
    return watchModels(local, next => {
      setRows(next)
      setError('')
      if (!next.some(row => row.operation?.state === 'running')) expected.current = undefined
    }, setError, expected.current)
  }, [local, refresh, online, pending, transcribing])

  async function start(model: Model, action: Action) {
    if (busy) return
    setPending(model.id)
    setActionError('')
    try {
      const operation = await startOperation(model, action)
      expected.current = { provider: model.id, id: operation.id }
    } catch (failure) {
      setActionError((failure as Error).message)
      expected.current = undefined
    } finally {
      setRows([])
      setRefresh(n => n + 1)
      setPending('')
    }
  }

  if (!models.length) return online ? <p role="status">Loading providers…</p> : null
  return <>
    {local.length > 0 && <section aria-label="Local Models">
      <div className="settings-heading mt-7 mb-3">
        <HardDrive size={18} /><h2>Local Models</h2>
        <Button className="ml-auto" disabled={!online || !!pending} onClick={() => {
          expected.current = undefined; setRefresh(n => n + 1); setActionError(''); setRows([]); setError('')
        }}><RefreshCw size={14} /> Refresh status</Button>
      </div>
      <p className="mb-3">Models load automatically on first use. Preloading a model replaces the one currently in memory.</p>
      {transcribing && <p role="status">Model changes are paused while transcription is active.</p>}
      {(error || actionError) && <p role="alert" className="prepare-error mb-3">{error || actionError}</p>}
      {local.map(model => {
        const row = rows.find(r => r.provider_id === model.id)
        const loaded = row?.runtime_state === 'loaded'
        const op = row?.operation
        const failed = op?.state === 'failed'
        return <article className="panel settings-card" key={model.id} aria-label={model.display_name}>
          <div className="model-line">
            <Identity model={model} />
            {row && !error && online && <div className="model-actions">
              <Badge tone={row.download_state === 'ready' ? 'success' : 'neutral'}>{availability[row.download_state]}</Badge>
              <Badge tone={loaded ? 'success' : 'neutral'}>{loaded ? 'Loaded · ' + row.active_model?.device.toUpperCase() : 'Unloaded'}</Badge>
            </div>}
          </div>
          {row && online && !error ? <>
            <div className="model-line">
              <p>{row.cached_files !== null && <>{row.cached_files} of {row.required_files} files cached</>}{row.cache_error}</p>
              <div className="model-actions">
                {supports(model, 'download') && row.download_state !== 'ready' &&
                  <Button disabled={busy} onClick={() => start(model, 'download')}><Download size={14} />Download</Button>}
                {supports(model, 'preload') &&
                  <Button disabled={busy} onClick={() => start(model, 'preload')}><Play size={14} />Preload</Button>}
                {supports(model, 'unload') && loaded &&
                  <Button disabled={busy} onClick={() => start(model, 'unload')}><Square size={14} />Unload</Button>}
              </div>
            </div>
            {op?.state === 'running' && <div role="status"><p>{working[op.action]}…</p>
              <Progress label={working[op.action]} /></div>}
            {failed && <div className="model-line"><p role="alert" className="prepare-error">{actions[op.action]} failed. {op.error}</p>
              {supports(model, op.action) && <Button disabled={busy} onClick={() => start(model, op.action)}>Retry {op.action}</Button>}
            </div>}
          </> : <p role="status">{error || !online ? 'Status unavailable' : pending === model.id ? 'Starting operation…' : 'Checking status…'}</p>}
          {(supports(model, 'advanced_inference') || supports(model, 'device_selection')) &&
            <InferenceForm model={model} busy={busy} onSaving={setSaving} />}
        </article>
      })}
    </section>}
    {cloud.length > 0 && <section aria-label="Cloud Models">
      <div className="settings-heading mt-7 mb-3"><Cloud size={18} /><h2>Cloud Models</h2></div>
      {cloud.map(model => <article key={model.id} className="panel settings-card" aria-label={model.display_name}>
        <Identity model={model} />
        {(supports(model, 'api_key_configuration') || supports(model, 'connection_test')) &&
          <CloudSettings model={model} online={online} />}
      </article>)}
    </section>}
  </>
}

function Identity({ model }: { model: Model }) {
  return <div className="min-w-0"><h3 className="text-base font-semibold">{model.display_name}</h3>
    <p className="text-xs break-all">{model.model_id}</p></div>
}

function CloudSettings({ model, online }: { model: Model; online: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  const [config, setConfig] = useState<Config>()
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [typing, setTyping] = useState(false)
  const [snapshot, setSnapshot] = useState<Model>()
  const ready = online && snapshot === model && !busy
  useEffect(() => {
    if (!online) return
    const controller = new AbortController()
    void configuration(model, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setSnapshot(model); setConfig(result); setError(''); setMessage('')
    }).catch(failure => {
      if (!controller.signal.aborted) { setError(failure.message); setConfig(undefined) }
    })
    return () => controller.abort()
  }, [model, attempt, online])

  async function run(action: 'save' | 'remove' | 'test') {
    if (!ready) return
    if (action === 'remove' && !window.confirm('Remove the stored key? Environment keys will remain available.')) return
    setBusy(action); setError(''); setMessage('')
    try {
      if (action === 'test') setMessage(await testConnection(model))
      else {
        const next = action === 'save' ? await saveCredential(model, input.current!) : await configuration(model, null)
        setConfig(next)
        if (action === 'remove' && input.current) input.current.value = ''
        setTyping(false)
        setMessage(action === 'save' ? 'Key saved securely.' : 'Stored key removed.' +
          (next.configured ? ' ' + next.credential_source + ' is now active.' : ''))
      }
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy('') }
  }

  const stored = config?.credential_source === 'stored'
  return <>
    {config && <>
      <div className="model-actions">
        <Badge tone={config.configured ? 'success' : 'warning'}>{config.configured ? 'Key configured' : 'No key configured'}</Badge>
        <span>Source · {stored ? 'System credential store' : config.credential_source}</span>
        <span>Secure storage · {config.secure_storage_available ? 'Available' : 'Unavailable'}</span>
      </div>
      {supports(model, 'api_key_configuration') && <>
        {config.secure_storage_available ? <div className="model-actions">
          <input ref={input} type="password" aria-label="New API key" autoComplete="off" spellCheck={false}
            className="control min-w-0 flex-1 basis-48" placeholder={stored ? 'New API key' : 'Enter API key'} maxLength={512}
            disabled={!ready} onChange={e => { setTyping(!!e.target.value.trim()); setMessage('') }} />
          <Button primary disabled={!ready || !typing} onClick={() => run('save')}>{stored ? 'Replace key' : 'Save key'}</Button>
          {stored && <Button disabled={!ready} onClick={() => run('remove')}>Remove stored key</Button>}
        </div> : <p>Unlock or enable your system credential store to save or remove a key, then refresh.</p>}
        <p className="text-xs">The stored key takes priority. Otherwise the backend uses GEMINI_API_KEY, then GOOGLE_API_KEY. Restart the backend after changing environment variables.</p>
      </>}
      {supports(model, 'connection_test') && <div className="model-actions">
        <Button disabled={!ready || !config.configured || typing} onClick={() => run('test')}>Test connection</Button>
        <p className="text-xs">Checks model metadata only. No audio is sent.</p>
      </div>}
    </>}
    {busy && <p role="status">{busy === 'test' ? 'Checking access…' : 'Updating credential…'}</p>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="prepare-error">{error}</p>}
    {(!config || !config.secure_storage_available || error) &&
      <Button disabled={!online || !!busy} onClick={() => setAttempt(n => n + 1)}>Refresh configuration</Button>}
  </>
}
