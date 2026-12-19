import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { preferences, rule, supports, validate } from './providers'
import type { Model, Preferences, Settings } from './providers'
import { Badge, Button, Input } from './ui'

type Props = { model: Model; busy: boolean; onSaving: (saving: boolean) => void }

export function InferenceForm({ model, busy, onSaving }: Props) {
  const [saved, setSaved] = useState<Settings>()
  const [draft, setDraft] = useState<Preferences>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [attempt, setAttempt] = useState(0)
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(saved?.current)
  const id = model.id

  useEffect(() => {
    const controller = new AbortController()
    void preferences(id, undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) { setSaved(result); setDraft(result.current); setError('') }
    }).catch(failure => { if (!controller.signal.aborted) setError(failure.message) })
    return () => controller.abort()
  }, [id, attempt])

  useEffect(() => {
    if (!dirty) return
    function leave(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = '' }
    function navigate(e: MouseEvent) {
      const link = e.target instanceof Element && e.target.closest('a')
      if (link && link.pathname !== location.pathname && !e.ctrlKey && !e.metaKey &&
        !window.confirm('Discard unsaved ' + model.display_name + ' settings?')) {
        e.preventDefault(); e.stopPropagation()
      }
    }
    window.addEventListener('beforeunload', leave)
    document.addEventListener('click', navigate, true)
    return () => {
      window.removeEventListener('beforeunload', leave)
      document.removeEventListener('click', navigate, true)
    }
  }, [dirty, model.display_name])

  if (!saved || !draft) return error ? <div className="model-line">
    <p className="prepare-error" role="alert">{error}</p><Button onClick={() => setAttempt(n => n + 1)}>Retry settings</Button>
  </div> : <p>Loading preferences…</p>

  const defaults = saved.defaults
  const validation = validate(draft, saved)
  function edit(changes: Partial<Preferences>) {
    setDraft(previous => previous && { ...previous, ...changes })
    setMessage(''); setError('')
  }

  async function commit(change: Preferences | 'reset') {
    if (busy || saving) return
    if (change === 'reset' && !window.confirm('Reset ' + model.display_name + ' to defaults? This also discards unsaved edits.')) return
    setSaving(true); onSaving(true); setMessage(''); setError('')
    try {
      const result = await preferences(id, change)
      setSaved(result); setDraft(result.current)
      setMessage(change === 'reset' ? 'Defaults restored.' : 'Changes saved.')
    } catch (failure) { setError((failure as Error).message) }
    finally { setSaving(false); onSaving(false) }
  }

  function numeric(key: 'chunk_seconds' | 'beam_width' | 'alpha' | 'beta', title: string, hint: string) {
    const r = rule(saved!, key)
    return <label>{title}
      <Input type="number" value={draft![key] ?? ''} min={r.minimum} max={r.maximum} step={r.type === 'integer' ? 1 : 'any'}
        onChange={e => edit({ [key]: e.target.value === '' ? null : e.target.valueAsNumber })} />
      <small>{hint} {r.minimum} to {r.maximum} · Default {defaults[key]}</small>
    </label>
  }

  const beam = draft.strategy === 'beam'
  return <details className="inference">
    <summary><ChevronDown size={15} /> Advanced inference
      {dirty ? <Badge tone="warning">Unsaved changes</Badge> :
        <span className="text-xs font-normal text-studio-muted">Device preference · {saved.current.device?.toUpperCase() ??
          'Inherit (' + (saved.effective_device?.toUpperCase() ?? 'invalid STT_DEVICE') + ')'}</span>}
    </summary>
    <fieldset disabled={saving} className="inference-grid">
      {supports(model, 'device_selection') && <label>Device preference
        <select className="control" value={draft.device ?? ''} onChange={e => edit({ device: e.target.value || null })}>
          <option value="">Inherit from environment</option>
          {rule(saved, 'device').enum?.map(value => <option key={value} value={value}>{String(value).toUpperCase()}</option>)}
        </select>
        <small>Inherit uses STT_DEVICE. Auto checks CUDA, MPS, then CPU.</small>
      </label>}
      {supports(model, 'advanced_inference') && <>
        {numeric('chunk_seconds', 'Chunk duration (seconds)', 'Audio per window.')}
        <label>Batch size
          <select className="control" value={draft.batch_size} onChange={e => edit({ batch_size: Number(e.target.value) })}>
            {rule(saved, 'batch_size').enum?.map(value => <option key={value} value={value}>{value}</option>)}
          </select><small>Chunks processed together. Default {defaults.batch_size}</small>
        </label>
        <label>Decoding strategy
          <select className="control" value={draft.strategy} onChange={e => edit(e.target.value === 'greedy'
            ? { strategy: 'greedy', language_model: false, beam_width: null, alpha: null, beta: null }
            : { strategy: 'beam', language_model: defaults.language_model, beam_width: defaults.beam_width,
              alpha: defaults.alpha, beta: defaults.beta })}>
            {rule(saved, 'strategy').enum?.map(value => <option key={value} value={value}>{value === 'beam' ? 'Beam search' : 'Greedy'}</option>)}
          </select><small>Greedy picks the top token. Beam search compares alternatives.</small>
        </label>
        {beam && <>
          {numeric('beam_width', 'Beam width', 'Number of candidates.')}
          <label><input type="checkbox" checked={draft.language_model} onChange={e => edit({
            language_model: e.target.checked, alpha: e.target.checked ? defaults.alpha : null,
            beta: e.target.checked ? defaults.beta : null,
          })} /> Use language model<small>Score word sequences with KenLM.</small></label>
          {draft.language_model && <>
            {numeric('alpha', 'Alpha', 'Language model weight.')}
            {numeric('beta', 'Beta', 'Word insertion bonus.')}
          </>}
        </>}
      </>}
    </fieldset>
    <p className="my-3 text-xs">Saved settings apply on the next preload or transcription. Larger chunks and batches may need more memory.</p>
    <div className="model-actions">
      <Button primary disabled={!dirty || busy || saving || !!validation} onClick={() => commit(draft)}>Save Changes</Button>
      <Button disabled={busy || saving} onClick={() => commit('reset')}>Reset to Defaults</Button>
      {dirty && <Button disabled={saving} onClick={() => edit(saved.current)}>Discard edits</Button>}
      {message && <p role="status">{message}</p>}
    </div>
    {(validation || error) && <p className="prepare-error" role="alert">{validation || error}</p>}
  </details>
}
