import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers'
import { createSaveQueue, projectContent, projectProgress } from '../src/projects.ts'
import { createReviewStore } from '../src/reviewStore.ts'
import { createSegmentDraft } from '../src/segments.ts'
import { preview } from '../src/preview.ts'

const content = (title) => ({ title, media_id: null, default_provider: 'saarai', segments: [] })
const record = (id, revision, title) => ({ ...content(title), id, revision, created_at: '', updated_at: '' })
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('deleting a project drops pending saves and review state only for that project', async () => {
  let finish
  let calls = 0
  const queue = createSaveQueue(() => {
    calls++
    return new Promise(resolve => { finish = resolve })
  })
  const store = createReviewStore(async () => { throw new Error('Unexpected transcription') })
  for (const id of ['a', 'b']) {
    queue.initialize(record(id, 1, id))
    store.setSource(id, 'shared', createSegmentDraft('shared', 1000).segments)
  }
  queue.update('a', content('Saving'))
  queue.update('a', content('Queued'))
  queue.remove('a')
  store.remove('a')
  finish(record('a', 2, 'Saving'))
  await tick()
  assert.equal(calls, 1)
  assert.equal(queue.content('a'), undefined)
  assert.equal(queue.dirtyAny(), false)
  assert.equal(queue.content('b').title, 'b')
  assert.equal(store.getSnapshot().projects.a, undefined)
  assert.equal(store.getSnapshot().projects.b.mediaId, 'shared')
})

test('new and restored projects wait for a complete media and review state before saving', () => {
  const queue = createSaveQueue(async () => { throw new Error('Unexpected save') })
  queue.initialize(record('a', 1, 'A'))
  assert.deepEqual(projectContent('A', undefined, undefined, 'saarai'), content('A'))
  assert.equal(projectContent('A', undefined, undefined, 'saarai', 'existing-media'), undefined)
  queue.update('a', projectContent('A', undefined, undefined, 'saarai'))
  assert.equal(queue.get('a').state, 'Saved')
  const store = createReviewStore(async () => { throw new Error('Unexpected transcription') })
  const media = { id: 'media-1' }
  store.setSource('a', media.id, createSegmentDraft(media.id, 1000).segments)
  const source = store.getSnapshot().projects.a
  assert.equal(projectContent('A', undefined, source, 'saarai'), undefined)
  assert.equal(projectContent('A', media, undefined, 'saarai'), undefined)
  assert.equal(projectContent('A', { id: 'old-media' }, source, 'saarai'), undefined)
  const ready = projectContent('A', media, source, 'saarai')
  assert.equal(ready.media_id, media.id)
  assert.equal(ready.segments[0].end_ms, 1000)
})

test('project snapshots keep original text and corrected text separately', async () => {
  const media = { id: 'media-1' }
  const store = createReviewStore(async (request) => ({ ...request, model: 'model', text: 'original',
    duration_seconds: 1, processing_seconds: 0.2, input_tokens: null, output_tokens: null }))
  store.setSource('a', media.id, createSegmentDraft(media.id, 1000).segments)
  const segment = store.getSnapshot().projects.a.segments[0]
  await store.start('a', [segment.id])
  store.edit('a', segment.id, 'ሰላም')
  store.markReviewed('a', segment.id)
  const saved = projectContent('A', media, store.getSnapshot().projects.a, 'saarai').segments[0]
  assert.equal(saved.transcript.text, 'original')
  assert.equal(saved.corrected_text, 'ሰላም')
  assert.equal(saved.review_state, 'reviewed')
  assert.equal('projectId' in saved.transcript, false)
})

test('saves rapid edits in order with the latest acknowledged revision', async () => {
  const calls = []
  const deferred = []
  const queue = createSaveQueue((id, revision, data) => new Promise((resolve) => { calls.push({ id, revision, data }); deferred.push(resolve) }))
  queue.initialize(record('a', 1, 'initial'))
  queue.update('a', content('first'))
  queue.update('a', content('second'))
  assert.equal(queue.exportRevision('a'), undefined)
  assert.equal(queue.get('a').state, 'Saving')
  assert.equal(calls.length, 1)
  deferred.shift()(record('a', 2, 'first'))
  await tick()
  assert.equal(calls[1].revision, 2)
  assert.equal(calls[1].data.title, 'second')
  deferred.shift()(record('a', 3, 'second'))
  await tick()
  assert.equal(queue.get('a').state, 'Saved')
  assert.equal(queue.dirtyAny(), false)
  assert.equal(queue.exportRevision('a'), 3)
})

test('failed saves preserve changes and retry, independently per project', async () => {
  let fail = true
  const calls = []
  const queue = createSaveQueue(async (id, revision, data) => {
    calls.push({ id, revision, data })
    if (id === 'a' && fail) throw new Error('offline')
    return record(id, revision + 1, data.title)
  })
  queue.initialize(record('a', 1, 'A'))
  queue.initialize(record('b', 1, 'B'))
  queue.update('a', content('new A'))
  queue.update('b', content('new B'))
  await tick()
  assert.equal(queue.get('a').state, 'Save failed')
  assert.equal(queue.get('b').state, 'Saved')
  queue.update('a', content('latest A'))
  fail = false
  queue.retry('a')
  await tick()
  assert.equal(calls.at(-1).data.title, 'latest A')
  assert.equal(calls.at(-1).revision, 1)
  assert.equal(queue.get('a').state, 'Saved')
})

test('conflicts remain unsaved and cannot be overwritten by retry', async () => {
  let calls = 0
  const queue = createSaveQueue(async () => { calls++; throw new Error('This project was changed elsewhere. Your unsaved changes are still here.') })
  queue.initialize(record('a', 1, 'A'))
  queue.update('a', content('local'))
  await tick()
  queue.retry('a')
  await tick()
  assert.equal(calls, 1)
  assert.equal(queue.get('a').conflict, true)
  assert.equal(queue.exportRevision('a'), undefined)
  assert.equal(queue.dirtyAny(), true)
})

test('preview filters on inclusion, review and transcript and keeps empty corrections', () => {
  const base = { included: true, transcript: { text: 'ሰላም' }, review_state: 'reviewed', start_ms: 1000, end_ms: 2000 }
  const project = { title: 'Title', segments: [
    { ...base, id: 'b', corrected_text: '' },
    { ...base, id: 'a', start_ms: 0, end_ms: 1000, corrected_text: 'ዓለም' },
    { ...base, id: 'c', included: false }, { ...base, id: 'd', transcript: null },
    { ...base, id: 'e', review_state: 'in_review', start_ms: 3000, end_ms: 4000 },
  ] }
  const options = { title: '', author: ' ', inclusion: 'reviewed', timestamps: true }
  const doc = preview(project, options)
  assert.deepEqual(doc.sections.map(s => s.text), ['ዓለም', ''])
  assert.equal(doc.missing, 1)
  assert.equal(doc.unreviewed, 1)
  assert.equal(doc.author, '')
  assert.equal(doc.title, 'Title')
  assert.equal(doc.sections[1].label, '00:00:01.000 – 00:00:02.000')
  assert.equal(preview(project, { ...options, inclusion: 'all' }).sections[2].text, 'ሰላም')
})

test('provider selection swaps independent reviews and exports only the active result', async () => {
  const media = { id: 'media-1' }
  let calls = 0
  const store = createReviewStore(async request => ({
    ...request, model: request.provider, text: request.provider, duration_seconds: 1,
    processing_seconds: ++calls, input_tokens: null, output_tokens: null,
  }))
  const segments = createSegmentDraft(media.id, 1000).segments
  const id = segments[0].id
  const snapshot = () => projectContent('A', media, store.getSnapshot().projects.a, 'saarai').segments[0]
  store.setSource('a', media.id, segments)
  await store.start('a', [id])
  store.edit('a', id, 'corrected')
  store.highlight('a', id, 0, 3)
  store.markReviewed('a', id)
  const first = snapshot()
  store.setDefault('a', 'hohe')
  assert.equal(snapshot().transcript, null)
  await store.start('a', [id])
  assert.equal(snapshot().transcript.text, 'hohe')
  assert.equal(snapshot().corrected_text, null)
  assert.deepEqual(snapshot().highlights, [])
  store.setOverride('a', id, 'saarai')
  await store.start('a', [id])
  assert.equal(calls, 2)
  assert.deepEqual(snapshot().transcript, first.transcript)
  assert.equal(snapshot().review_state, 'reviewed')
  assert.equal(snapshot().corrected_text, 'corrected')
  assert.deepEqual(snapshot().highlights, first.highlights)
  assert.equal(snapshot().alternatives.hohe.transcript.processing_seconds, 2)
  await store.start('a', [id], true)
  assert.equal(snapshot().transcript.processing_seconds, 3)
  store.setOverride('a', id, undefined)
  assert.equal(snapshot().transcript.processing_seconds, 2)
  store.setSource('a', media.id, [{ ...segments[0], endMs: 900 }])
  assert.deepEqual(snapshot().alternatives, {})
  assert.equal(snapshot().transcript, null)
})

test('progress counts only selected transcripts and reviewed included segments after restart', async () => {
  const reviewed = { included: true, transcript: { text: 'selected' }, review_state: 'reviewed' }
  const saved = { ...record('a', 1, 'Project'), media_id: 'media', segments: [
    reviewed,
    { ...reviewed, review_state: 'in_review' },
    { included: true, transcript: null, alternatives: { hohe: reviewed } },
    { ...reviewed, included: false },
  ] }
  const expected = { mediaId: 'media', segmented: true, included: 3, transcription: 67, review: 33 }
  assert.deepEqual(projectProgress(saved), expected)
  const queue = createSaveQueue(async (id, revision, data) => ({ ...saved, ...data, revision: revision + 1 }))
  queue.initialize(JSON.parse(JSON.stringify(saved)))
  assert.deepEqual(queue.progress('a'), expected)
  queue.update('a', { ...saved, segments: [reviewed] })
  assert.deepEqual(queue.progress('a'), expected)
  await tick()
  assert.deepEqual(queue.progress('a'), { ...expected, segmented: false, included: 1, transcription: 100, review: 100 })
  assert.deepEqual(projectProgress({ ...saved, segments: [{ ...reviewed, included: false }] }),
    { ...expected, segmented: false, included: 0, transcription: 0, review: 0 })
})

test('renaming keeps saved segments and the separate document title on reopen', async () => {
  const initial = { ...record('a', 1, 'Before'), media_id: 'media',
    document: { title: 'Book' }, segments: [{ included: true, transcript: { text: 'original' }, corrected_text: 'edited' }] }
  let persisted = initial
  const queue = createSaveQueue(async (id, revision, data) => {
    persisted = { ...initial, ...data, id, revision: revision + 1 }
    return persisted
  })
  queue.initialize(initial)
  queue.update('a', { ...queue.content('a'), title: 'After' })
  await tick()
  queue.initialize(JSON.parse(JSON.stringify(persisted)))
  assert.equal(queue.content('a').title, 'After')
  assert.deepEqual(queue.content('a').segments, initial.segments)
  assert.deepEqual(queue.content('a').document, initial.document)
})
