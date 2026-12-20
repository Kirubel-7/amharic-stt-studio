import assert from 'node:assert/strict'
import test from 'node:test'
import { applyRanges, splitByDuration } from '../src/segments.ts'
import { createReviewStore, reviewStatus } from '../src/reviewStore.ts'

const source = (mediaId = 'media-a') => [
  { id: 'first', mediaId, startMs: 0, endMs: 1000, included: true },
  { id: 'second', mediaId, startMs: 1000, endMs: 2000, included: true },
  { id: 'excluded', mediaId, startMs: 2000, endMs: 3000, included: false },
]
const transcript = (request, text = 'ሰላም ኢትዮጵያ') => ({
  ...request, model: request.provider, text, duration_seconds: 1, processing_seconds: 0.2,
  input_tokens: null, output_tokens: null,
})
const project = (store, id = 'project-a') => store.getSnapshot().projects[id]

function fixture() {
  const requests = []
  const store = createReviewStore((request) => new Promise((resolve, reject) => requests.push({ request, resolve, reject })))
  store.setSource('project-a', 'media-a', source())
  return { store, requests }
}

test('inclusion keeps corrections and duration split invalidates only changed audio until undo', async () => {
  const store = createReviewStore(async request => transcript(request))
  const segments = source()
  store.setSource('project-a', 'media-a', segments)
  await store.start('project-a', ['first', 'second'])
  store.edit('project-a', 'first', 'first correction')
  store.edit('project-a', 'second', 'second correction')
  const excluded = applyRanges(segments, [{ startMs: 1000, endMs: 2000 }], 'exclude')
  store.setSource('project-a', 'media-a', excluded)
  assert.equal(project(store).entries.second.correctedText, 'second correction')
  const split = splitByDuration(excluded, 'first', 400)
  store.setSource('project-a', 'media-a', split)
  assert.equal(project(store).entries.first.outdated, true)
  assert.equal(project(store).entries.first.result, undefined)
  assert.equal(project(store).entries[split[1].id], undefined)
  assert.equal(project(store).entries.second.correctedText, 'second correction')
  store.setSource('project-a', 'media-a', excluded)
  assert.equal(project(store).entries.first.correctedText, 'first correction')
  store.setSource('project-a', 'media-a', split)
  assert.equal(project(store).entries.first.result, undefined)
  assert.equal(project(store).entries.second.correctedText, 'second correction')
})

test('corrections, review and restoration retain the original and survive failed replacement', async () => {
  const { store, requests } = fixture()
  let run = store.start('project-a', ['first'])
  requests[0].resolve(transcript(requests[0].request, 'original'))
  await run
  store.markReviewed('project-a', 'first')
  assert.equal(reviewStatus(project(store).entries.first), 'reviewed')
  store.edit('project-a', 'first', 'ሰላም')
  assert.equal(reviewStatus(project(store).entries.first), 'in_review')
  assert.equal(project(store).entries.first.result.text, 'original')
  store.markReviewed('project-a', 'first')
  run = store.start('project-a', ['first'], true)
  store.edit('project-a', 'first', 'blocked while busy')
  requests[1].reject(new Error('failed'))
  await run
  assert.equal(project(store).entries.first.correctedText, 'ሰላም')
  assert.equal(project(store).entries.first.reviewState, 'reviewed')
  const omitted = source()
  omitted[0].included = false
  store.setSource('project-a', 'media-a', omitted)
  store.setSource('project-a', 'media-a', source())
  assert.equal(project(store).entries.first.correctedText, 'ሰላም')
  store.restoreOriginal('project-a', 'first')
  assert.equal(project(store).entries.first.correctedText, null)
  assert.equal(project(store).entries.first.reviewState, 'in_review')
  store.edit('project-a', 'first', 'new correction')
  run = store.start('project-a', ['first'], true)
  requests[2].resolve(transcript(requests[2].request, 'new AI'))
  await run
  assert.equal(project(store).entries.first.correctedText, null)
  assert.equal(project(store).entries.first.reviewState, 'transcribed')
  assert.equal(project(store).entries.first.result.text, 'new AI')
})

test('queues chronologically, honors overrides, excludes omitted regions and blocks duplicate submissions', async () => {
  const { store, requests } = fixture()
  store.setOverride('project-a', 'second', 'hohe')
  const run = store.start('project-a', ['second', 'excluded', 'first', 'first'])
  await store.start('project-a', ['second'])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].request.provider, 'saarai')
  assert.equal(reviewStatus(project(store).entries.first), 'transcribing')
  assert.equal(reviewStatus(project(store).entries.second), 'queued')
  assert.equal(project(store).entries.excluded, undefined)

  store.setDefault('project-a', 'gemini')
  requests[0].resolve(transcript(requests[0].request))
  await Promise.resolve()
  assert.equal(requests.length, 2)
  assert.equal(requests[1].request.provider, 'hohe')
  requests[1].resolve(transcript(requests[1].request))
  await run
  assert.equal(project(store).entries.first.result.text, 'ሰላም ኢትዮጵያ')
  assert.equal(project(store).entries.first.result.projectId, 'project-a')
  assert.equal(project(store).lastBatch.succeeded, 2)
})

test('keeps a previous result until a confirmed replacement succeeds and allows retry after failure', async () => {
  const { store, requests } = fixture()
  let run = store.start('project-a', ['first'])
  requests[0].resolve(transcript(requests[0].request))
  await run
  store.setOverride('project-a', 'first', 'gemini')
  await store.start('project-a', ['first'])
  assert.equal(requests.length, 1)
  assert.equal(project(store).entries.first.result.provider, 'saarai')

  run = store.start('project-a', ['first'], true)
  requests[1].reject(new Error('Gemini quota or rate limit reached.'))
  await run
  assert.equal(reviewStatus(project(store).entries.first), 'failed')
  assert.match(project(store).entries.first.error, /quota/)
  assert.equal(project(store).entries.first.result.provider, 'saarai')
  store.setOverride('project-a', 'first', 'hohe')
  run = store.start('project-a', ['first'], true)
  requests[2].resolve(transcript(requests[2].request, 'አዲስ'))
  await run
  assert.equal(project(store).entries.first.result.provider, 'hohe')
  assert.equal(project(store).entries.first.result.text, 'አዲስ')
})

test('stop waits for the current request and releases queued work', async () => {
  const { store, requests } = fixture()
  const run = store.start('project-a', ['first', 'second'])
  store.stop('project-a')
  assert.equal(store.getSnapshot().active.stopping, true)
  assert.equal(reviewStatus(project(store).entries.first), 'transcribing')
  requests[0].resolve(transcript(requests[0].request))
  await run
  assert.equal(requests.length, 1)
  assert.equal(project(store).lastBatch.skipped, 1)
  assert.equal(reviewStatus(project(store).entries.second), 'pending')
})

test('drops results after a boundary changes even when undo restores the original timestamps', async () => {
  const { store, requests } = fixture()
  const second = store.start('project-a', ['second'])
  requests[0].resolve(transcript(requests[0].request))
  await second
  const first = store.start('project-a', ['first'])
  const edited = source()
  edited[0].startMs = 10
  store.setSource('project-a', 'media-a', edited)
  store.setSource('project-a', 'media-a', source())
  requests[1].resolve(transcript(requests[1].request))
  await first
  assert.equal(project(store).entries.first.result, undefined)
  assert.equal(project(store).entries.first.outdated, true)
  assert.ok(project(store).entries.second.result)
  assert.equal(project(store).lastBatch.skipped, 1)
})

test('preserves a valid result on exclusion and restore, and isolates media and project changes', async () => {
  const { store, requests } = fixture()
  const first = store.start('project-a', ['first'])
  store.setSource('project-b', 'media-b', source('media-b'))
  requests[0].resolve(transcript(requests[0].request))
  await first
  assert.equal(project(store, 'project-b').entries.first, undefined)

  const omitted = source()
  omitted[0].included = false
  store.setSource('project-a', 'media-a', omitted)
  await store.start('project-a', ['first'])
  assert.equal(requests.length, 1)
  store.setSource('project-a', 'media-a', source())
  assert.ok(project(store).entries.first.result)

  const second = store.start('project-a', ['second'])
  store.setSource('project-a', 'new-media', source('new-media'))
  requests[1].resolve(transcript(requests[1].request))
  await second
  assert.deepEqual(project(store).entries, {})
  assert.equal(project(store).lastBatch, undefined)
})

test('markers follow edits, resolve independently and leave machine text intact', async () => {
  const store = createReviewStore(async request => transcript(request, 'one two two'))
  store.setSource('project-a', 'media-a', source())
  await store.start('project-a', ['first'])
  const entry = () => project(store).entries.first
  const args = ['project-a', 'first']
  store.highlight(...args, 8, 11)
  store.highlight(...args, 4, 6)
  store.highlight(...args, 5, 7)
  assert.deepEqual(entry().highlights, [{ start: 4, end: 7 }, { start: 8, end: 11 }])
  store.edit(...args, 'one two two two', 8)
  assert.deepEqual(entry().highlights, [{ start: 8, end: 11 }, { start: 12, end: 15 }])
  store.edit(...args, 'one two ten two', 11)
  assert.deepEqual(entry().highlights, [{ start: 12, end: 15 }])
  store.removeHighlight(...args, 0)
  assert.deepEqual(entry().highlights, [])
  assert.equal(entry().result.text, 'one two two')
})
