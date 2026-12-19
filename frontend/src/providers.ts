import type { Provider } from './transcription'

export type Action = 'download' | 'preload' | 'unload'
type Capability = Action | 'device_selection' | 'advanced_inference' | 'connection_test' | 'api_key_configuration'
export type Model = {
  id: Provider; display_name: string; model_id: string; provider_type: 'local' | 'cloud'
  capabilities: Record<Capability, 'implemented' | 'planned' | 'unsupported'>
}
export const supports = (model: Model, capability: Capability) => model.capabilities[capability] === 'implemented'

type Operation = { id: string; action: Action; state: 'running' | 'failed' | 'succeeded'; error: string | null }
export type Status = {
  provider_id: Provider; download_state: 'missing' | 'incomplete' | 'ready' | 'unknown'
  cached_files: number | null; required_files: number; cache_error: string | null
  runtime_state: 'loaded' | 'unloaded'; active_model: { model_id: string; device: string } | null
  operation: Operation | null
}
export type Preferences = {
  device: string | null; chunk_seconds: number; batch_size: number; strategy: 'beam' | 'greedy'
  language_model: boolean; beam_width: number | null; alpha: number | null; beta: number | null
}
type Rule = { minimum?: number; maximum?: number; enum?: (number | string)[]; type: string; anyOf?: Rule[] }
export type Settings = {
  current: Preferences; defaults: Preferences; effective_device: string | null
  constraints: { parameters: Record<keyof Preferences, Rule> }
}
export type Config = {
  configured: boolean; credential_source: 'stored' | 'GEMINI_API_KEY' | 'GOOGLE_API_KEY' | 'none'
  secure_storage_available: boolean
}

const unavailable = 'Cannot reach the local backend. Check that Studio is running and try again.'
const invalid = 'Unexpected backend response. Refresh and try again.'
const connectionErrors: Record<number, string> = {
  400: 'Check the key and model name.', 401: 'Gemini rejected the key. Check or replace it.',
  403: 'Check key restrictions and Gemini API permissions.', 404: 'Model metadata unavailable. Transcription access is unknown.',
  409: 'No usable key. Unlock the credential store or configure a key.',
  429: 'Gemini quota or rate limit reached. Retry later.', 502: 'Could not verify model metadata. Check your connection.',
  504: 'Gemini timed out. Try again later.',
}

async function request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(25000)
  let response: Response
  try {
    response = await fetch('/api/providers' + path, {
      method, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: 'no-store', redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
    })
  } catch { throw new Error(unavailable) }
  // Never echo raw payloads, credential validation details or transport errors.
  if (!response.ok) {
    if (path.endsWith('/test-connection')) throw new Error(connectionErrors[response.status] ?? unavailable)
    if (response.status === 409) throw new Error('A local model is busy. Wait for transcription or model work to finish, then retry.')
    if (path.endsWith('/credentials')) throw new Error(response.status === 422
      ? 'Check the API key for spaces or invalid characters.' : 'Could not verify the change. Check the backend and unlock secure storage.')
    if (response.status === 422) throw new Error('Check the parameter ranges and decoding combination.')
    throw new Error(unavailable)
  }
  const data = await response.json().catch(() => null)
  if (!data || typeof data !== 'object') throw new Error(invalid)
  return data
}

export async function discover(signal?: AbortSignal): Promise<Model[]> {
  const models = await request('', 'GET', undefined, signal)
  if (!Array.isArray(models) || !models.length || models.some(m => !m?.display_name || !m.model_id ||
    typeof m.id !== 'string' || !/^[a-z0-9_-]+$/.test(m.id) || !['local', 'cloud'].includes(m.provider_type) ||
    !m.capabilities) || new Set(models.map(m => m.id)).size !== models.length) throw new Error(invalid)
  return models
}

export function labels(models: Model[]) {
  return Object.fromEntries(models.map(m => [m.id, m.display_name + (m.provider_type === 'local' ? ' — Offline' : ' — Online')]))
}

export async function startOperation(model: Model, action: Action): Promise<Operation> {
  if (!supports(model, action)) throw new Error('This action is unavailable.')
  const op = await request('/' + model.id + '/' + action, 'POST')
  if (!op.id || op.action !== action || op.state !== 'running') throw new Error(invalid)
  return op
}

async function readStatus(model: Model, signal: AbortSignal): Promise<Status> {
  const row = await request('/' + model.id + '/status', 'GET', undefined, signal)
  if (row.provider_id !== model.id || !['missing', 'incomplete', 'unknown', 'ready'].includes(row.download_state) ||
    !['loaded', 'unloaded'].includes(row.runtime_state) || (row.runtime_state === 'loaded' && !row.active_model?.device) ||
    (row.operation && (!row.operation.id || !['download', 'preload', 'unload'].includes(row.operation.action) ||
      !['running', 'failed', 'succeeded'].includes(row.operation.state)))) throw new Error(invalid)
  return row
}

export async function guidance(model: Model, signal: AbortSignal) {
  if (model.provider_type === 'cloud') {
    if (supports(model, 'api_key_configuration') && !(await configuration(model, undefined, signal)).configured) {
      return 'Configure a key or choose a local model before transcribing.'
    }
  } else {
    const status = await readStatus(model, signal)
    if (status.download_state === 'unknown') return 'Check local model dependencies and cache permissions.'
    if (status.download_state !== 'ready') return 'Missing model files download automatically on first use. You can also download them in Settings.'
  }
  return ''
}

// Serialize refreshes. Read every local provider once more after a transition,
// since an earlier sibling response may still describe the evicted model.
export function watchModels(models: Model[], update: (rows: Status[]) => void, fail: (message: string) => void,
  expected?: { provider: Provider; id: string }, delay = 1500) {
  const controller = new AbortController()
  const signal = controller.signal
  let timer: ReturnType<typeof setTimeout>
  let running = !!expected
  async function refresh() {
    try {
      const rows = await Promise.all(models.map(model => readStatus(model, signal)))
      if (signal.aborted) return
      if (expected && rows.find(r => r.provider_id === expected.provider)?.operation?.id !== expected.id) {
        fail('The operation changed or the backend restarted. Refresh before retrying.')
        return
      }
      const active = rows.some(row => row.operation?.state === 'running')
      if (running && !active) {
        running = false
        timer = setTimeout(refresh, 0)
        return
      }
      running = active
      update(rows)
      if (active) timer = setTimeout(refresh, delay)
    } catch (error) {
      if (!signal.aborted) fail((error as Error).message)
    }
  }
  void refresh()
  return () => { controller.abort(); clearTimeout(timer) }
}

export function rule(settings: Settings, key: keyof Preferences) {
  const field = settings.constraints.parameters[key]
  return field.anyOf?.find(r => r.type !== 'null') ?? field
}

export function validate(values: Preferences, settings: Settings) {
  for (const key of ['chunk_seconds', 'batch_size', 'beam_width', 'alpha', 'beta'] as const) {
    if (key === 'beam_width' && values.strategy === 'greedy') continue
    if ((key === 'alpha' || key === 'beta') && !values.language_model) continue
    const value = values[key]
    const { minimum, maximum, enum: choices, type } = rule(settings, key)
    if (value == null || !Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value))
      || (minimum != null && value < minimum) || (maximum != null && value > maximum)
      || (choices && !choices.includes(value))) return 'Check ' + key.replace('_', ' ') + ' against the allowed values.'
  }
  if (values.strategy === 'greedy' && (values.language_model || values.beam_width !== null)) return 'Greedy decoding cannot use beam search or a language model.'
  if (!values.language_model && (values.alpha !== null || values.beta !== null)) return 'Alpha and beta require a language model.'
  return ''
}

export async function preferences(id: Provider, change?: Preferences | 'reset', signal?: AbortSignal): Promise<Settings> {
  const reset = change === 'reset'
  const data = await request('/' + id + '/settings' + (reset ? '/reset' : ''), reset ? 'POST' : change ? 'PUT' : 'GET',
    reset ? undefined : change, signal)
  if (data.provider_id !== id || !data.current || !data.defaults || !data.constraints?.parameters ||
    ['device', 'strategy', 'batch_size', 'chunk_seconds', 'language_model', 'beam_width', 'alpha', 'beta']
      .some(key => !data.constraints.parameters[key] || !(key in data.current) || !(key in data.defaults))) throw new Error(invalid)
  return data
}

export async function configuration(model: Model, key?: string | null, signal?: AbortSignal): Promise<Config> {
  const data = key === undefined ? await request('/' + model.id + '/config', 'GET', undefined, signal)
    : await request('/' + model.id + '/credentials', key === null ? 'DELETE' : 'PUT', key === null ? undefined : { api_key: key })
  const { configured, credential_source, secure_storage_available } = data
  if (data.model_id !== model.model_id || typeof configured !== 'boolean' || typeof secure_storage_available !== 'boolean' ||
    !['stored', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'none'].includes(credential_source) ||
    configured !== (credential_source !== 'none') ||
    (typeof key === 'string' && credential_source !== 'stored') || (key === null && credential_source === 'stored')) throw new Error(invalid)
  return { configured, credential_source, secure_storage_available }
}

export async function saveCredential(model: Model, input: HTMLInputElement) {
  const key = input.value.trim()
  if (!/^[!-~]{1,512}$/.test(key)) throw new Error('Check the API key for spaces or invalid characters.')
  const result = await configuration(model, key)
  input.value = ''
  return result
}

export async function testConnection(model: Model) {
  const data = await request('/' + model.id + '/test-connection', 'POST')
  if (data.model_id !== model.model_id || data.check !== 'model_metadata' || data.transcription_verified !== false) throw new Error(invalid)
  return 'Model metadata is accessible. Audio transcription was not tested.'
}
