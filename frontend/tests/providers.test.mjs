import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { discover, labels, supports, guidance, watchModels, startOperation, preferences, validate, configuration, saveCredential, testConnection } from '../src/providers.ts'

const model = { id: 'hohe', model_id: 'repo/pinned', provider_type: 'local', display_name: 'Local test',
  capabilities: { download: 'implemented', preload: 'implemented', unload: 'implemented', connection_test: 'planned' } }
const other = { ...model, id: 'saarai' }
const cloud = { id: 'gemini', provider_type: 'cloud', display_name: 'Cloud test', model_id: 'remote',
  capabilities: { api_key_configuration: 'implemented', connection_test: 'implemented' } }
const status = (provider_id, operation = null, runtime_state = 'unloaded') =>
  ({ provider_id, operation, runtime_state, active_model: runtime_state === 'loaded' ? { device: 'cpu' } : null,
    download_state: 'ready', cached_files: 3, required_files: 3 })
const running = { id: 'job', action: 'preload', state: 'running' }
const json = (value, status = 200) => globalThis.Response.json(value, { status })

test('registry labels follow server names and types, and planned actions stay unavailable', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/providers')
    return json([model, cloud])
  })
  assert.deepEqual(labels(await discover()), { hohe: 'Local test — Offline', gemini: 'Cloud test — Online' })
  assert.equal(supports(model, 'connection_test'), false)
  await assert.rejects(startOperation(cloud, 'download'), /unavailable/)
})

test('review guidance keeps lazy loading available and explains missing credentials', async t => {
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/status')
    ? json({ ...status('hohe'), download_state: 'incomplete' })
    : json({ model_id: 'remote', credential_source: 'none', configured: false, secure_storage_available: false }))
  const signal = new globalThis.AbortController().signal
  assert.match(await guidance(model, signal), /automatically/)
  assert.match(await guidance(cloud, signal), /Configure a key/)
})

test('lifecycle requests check acknowledgement and busy conflicts', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.method, 'POST')
    return json({ ...running, action: url.split('/').pop() }, 202)
  })
  for (const action of ['download', 'preload', 'unload']) {
    assert.equal((await startOperation(model, action)).action, action)
    assert.equal(fetch.mock.calls.at(-1).arguments[0], '/api/providers/hohe/' + action)
  }
  fetch.mock.mockImplementation(async () => json({}, 409))
  await assert.rejects(startOperation(model, 'preload'), /busy/)
  fetch.mock.mockImplementation(async () => json({ ...running, state: 'failed' }))
  await assert.rejects(startOperation(model, 'preload'), /Unexpected/)
})

test('polling refreshes both models after switching and stops on success or failure', { timeout: 3000 }, async t => {
  let round = 0
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('hohe')) {
      round++
      return json(status('hohe', round === 1 ? running : { ...running, state: terminal }, 'loaded'))
    }
    return json(status('saarai', null, round < 3 ? 'loaded' : 'unloaded'))
  })
  let terminal
  for (terminal of ['succeeded', 'failed']) {
    round = 0
    const rows = await new Promise((resolve, reject) => {
      t.after(watchModels([model, other], data => {
        if (data[0].operation.state === terminal) resolve(data)
      }, reject, { provider: 'hohe', id: 'job' }, 1))
    })
    assert.equal(rows[1].runtime_state, 'unloaded')
    await wait(15)
    assert.equal(round, 3)
  }
})

test('disconnects and stale operations fail safely, manual refresh recovers, disposal ignores late responses', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('offline') })
  const watch = expected => new Promise((resolve, reject) => {
    t.after(watchModels([model], resolve, msg => reject(Error(msg)), expected))
  })
  await assert.rejects(watch(), /backend/)
  fetch.mock.mockImplementation(async () => json(status('hohe')))
  await assert.rejects(watch({ provider: 'hohe', id: 'lost' }), /restarted/)
  assert.equal((await watch())[0].runtime_state, 'unloaded')
  const update = t.mock.fn()
  const dispose = watchModels([model], update, update)
  dispose()
  await wait(5)
  assert.equal(update.mock.callCount(), 0)
})

test('preferences use supplied ranges, reject incompatible values and read saved and reset responses', async t => {
  const current = { chunk_seconds: 10, device: null, strategy: 'beam', language_model: true, batch_size: 2,
    beam_width: 10, alpha: 0.3, beta: 0.5 }
  const defaults = { ...current, batch_size: 1 }
  const settings = { current, defaults, provider_id: 'hohe', constraints: { parameters: {
    chunk_seconds: { type: 'integer', minimum: 5, maximum: 12 }, batch_size: { enum: [1, 2, 4] },
    beam_width: { anyOf: [{ type: 'integer', minimum: 2, maximum: 100 }] },
    alpha: { minimum: 0, maximum: 2 }, beta: { minimum: -2, maximum: 3 }, strategy: {}, device: {}, language_model: {},
  } } }
  assert.equal(validate(current, settings), '')
  for (const changes of [{ batch_size: 3 }, { chunk_seconds: 13 }, { strategy: 'greedy' }, { language_model: false },
    { beam_width: 1 }, { beta: -3 }, { alpha: 3 }, { chunk_seconds: null }]) {
    assert.ok(validate({ ...current, ...changes }, settings))
  }
  const fetch = t.mock.method(globalThis, 'fetch', async url => json(url.endsWith('/reset') ? { ...settings, current: defaults } : settings))
  await preferences('hohe')
  await preferences('hohe', current)
  assert.deepEqual((await preferences('hohe', 'reset')).current, defaults)
  assert.deepEqual(fetch.mock.calls.map(c => c.arguments[1].method), ['GET', 'PUT', 'POST'])
  assert.equal(fetch.mock.calls[2].arguments[0], '/api/providers/hohe/settings/reset')
})

test('keys only travel in the PUT body, errors are sanitized and deletion shows environment fallback', async t => {
  const secret = 'test-only-sensitive-input'
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(!url.includes(secret))
    return json({ model_id: 'remote', configured: true, credential_source: init.method === 'PUT' ? 'stored' : 'GOOGLE_API_KEY',
      secure_storage_available: true, api_key: secret })
  })
  const input = { value: secret }
  const stored = await saveCredential(cloud, input)
  assert.equal(input.value, '')
  assert.equal(stored.credential_source, 'stored')
  assert.ok(!JSON.stringify(stored).includes(secret))
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body), { api_key: secret })
  assert.equal((await configuration(cloud, null)).credential_source, 'GOOGLE_API_KEY')
  assert.equal(fetch.mock.calls[1].arguments[1].method, 'DELETE')
  fetch.mock.mockImplementation(async () => json({ detail: secret }, 422))
  await assert.rejects(configuration(cloud, secret), error => !error.message.includes(secret))
  fetch.mock.mockImplementation(async () => { throw Error(secret) })
  await assert.rejects(configuration(cloud, secret), error => !error.message.includes(secret))
})

test('connection test requires matching metadata, distinguishes denied access and never claims verified transcription', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => json({ model_id: 'remote', check: 'model_metadata', transcription_verified: false }))
  assert.match(await testConnection(cloud), /transcription was not tested/)
  assert.equal(fetch.mock.calls[0].arguments[0], '/api/providers/gemini/test-connection')
  fetch.mock.mockImplementation(async () => json({ detail: 'private' }, 403))
  await assert.rejects(testConnection(cloud), /permissions/)
  fetch.mock.mockImplementation(async () => json({ check: 'unknown' }))
  await assert.rejects(testConnection(cloud), /Unexpected/)
})
