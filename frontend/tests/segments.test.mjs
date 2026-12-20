import assert from 'node:assert/strict'
import test from 'node:test'
import {
  adjustSegment, applyRanges, commitSegments, createSegmentDraft, normalizeRanges,
  intervalMs, parseTimestamp, redoSegments, splitAt, splitByDuration, timestamp, undoSegments, validRange,
} from '../src/segments.ts'

const initial = () => createSegmentDraft('recording', 10000)
const bounds = (segments) => segments.map(({ startMs, endMs, included }) => [startMs, endMs, included])

test('split preserves coverage and an existing segment ID', () => {
  const { segments } = initial()
  for (const invalid of [0, 10000, -1, NaN, 1.5]) assert.equal(splitAt(segments, invalid), segments)
  const next = splitAt(segments, 3333)
  assert.deepEqual(bounds(next), [[0, 3333, true], [3333, 10000, true]])
  assert.equal(next[0].id, segments[0].id)
  assert.notEqual(next[0].id, next[1].id)
  assert.ok(next.every(({ mediaId }) => mediaId === 'recording'))
})

test('combine overlapping and touching selections while preserving disconnected ranges', () => {
  assert.deepEqual(normalizeRanges([
    { startMs: 8000, endMs: 8500 }, { startMs: 2000, endMs: 4000 },
    { startMs: 1000, endMs: 3000 }, { startMs: 4000, endMs: 4500 },
    { startMs: -1, endMs: 999 }, { startMs: 9000, endMs: 9000 },
  ], 10000), [{ startMs: 1000, endMs: 4500 }, { startMs: 8000, endMs: 8500 }])
})

test('include and exclude preserve existing cuts and include or exclude only the intended intervals', () => {
  const original = splitAt(initial().segments, 5000)
  const ranges = [{ startMs: 1000, endMs: 2000 }, { startMs: 4000, endMs: 7000 }]
  const excluded = original.map(segment => ({ ...segment, included: false }))
  const kept = applyRanges(excluded, ranges, 'keep')
  assert.deepEqual(bounds(kept), [
    [0, 1000, false], [1000, 2000, true], [2000, 4000, false],
    [4000, 5000, true], [5000, 7000, true], [7000, 10000, false],
  ])
  assert.deepEqual(bounds(applyRanges(kept, [{ startMs: 500, endMs: 1500 }], 'exclude')), [
    [0, 1000, false], [1000, 1500, false], [1500, 2000, true], [2000, 4000, false],
    [4000, 5000, true], [5000, 7000, true], [7000, 10000, false],
  ])
})

test('including more audio is additive across overlapping, adjacent and disjoint selections', () => {
  const original = initial().segments.map(segment => ({ ...segment, included: false }))
  const first = applyRanges(original, [{ startMs: 1000, endMs: 3000 }], 'include')
  const next = applyRanges(first, [
    { startMs: 2500, endMs: 4000 }, { startMs: 4000, endMs: 5000 },
    { startMs: 7000, endMs: 8500 }, { startMs: 7500, endMs: 9000 },
  ], 'include')
  assert.equal(first[1], next[1])
  assert.deepEqual(bounds(next), [
    [0, 1000, false], [1000, 3000, true], [3000, 5000, true],
    [5000, 7000, false], [7000, 9000, true], [9000, 10000, false],
  ])
  const excluded = applyRanges(next, [{ startMs: 2000, endMs: 7500 }], 'exclude')
  assert.deepEqual(bounds(excluded.filter(segment => segment.included)), [
    [1000, 2000, true], [7500, 9000, true],
  ])
  assert.equal(new Set(excluded.map(segment => segment.id)).size, excluded.length)
  assert.equal(excluded[0].startMs, 0)
  assert.equal(excluded.at(-1).endMs, 10000)
  excluded.forEach((segment, i) => {
    assert.ok(segment.startMs < segment.endMs)
    if (i) assert.equal(segment.startMs, excluded[i - 1].endMs)
  })
})

test('temporary selections and repeated inclusion leave cuts, IDs and history untouched', () => {
  const draft = initial()
  const selections = normalizeRanges([{ startMs: 10, endMs: 90 }], 10000)
  const marked = { ...draft, selections }
  assert.equal(marked.segments, draft.segments)
  assert.equal(commitSegments(marked, applyRanges(marked.segments, selections, 'include')), marked)
  assert.equal(marked.past.length, 0)
})

test('duration split keeps the final milliseconds, neighbors, IDs and one undo step', () => {
  const segments = splitAt(splitAt(initial().segments, 1250), 8001)
  segments[0].included = false
  const draft = { ...initial(), segments, selectedId: segments[1].id }
  const split = splitByDuration(segments, draft.selectedId, intervalMs('0', '2'))
  assert.deepEqual(bounds(split), [
    [0, 1250, false], [1250, 3250, true], [3250, 5250, true], [5250, 7250, true],
    [7250, 8001, true], [8001, 10000, true],
  ])
  assert.equal(split[0], segments[0])
  assert.equal(split.at(-1), segments[2])
  assert.equal(split[1].id, draft.selectedId)
  assert.equal(new Set(split.map(segment => segment.id)).size, split.length)
  const edited = commitSegments(draft, split)
  assert.equal(edited.past.length, 1)
  const undone = undoSegments(edited)
  assert.equal(undone.segments, segments)
  assert.equal(redoSegments(undone).segments, split)
})

test('duration split rejects invalid, excluded and oversized edits and exact multiples have no empty tail', () => {
  const { segments } = createSegmentDraft('recording', 150000)
  const id = segments[0].id
  assert.equal(intervalMs('1', '15'), 75000)
  assert.deepEqual(bounds(splitByDuration(segments, id, 75000)), [[0, 75000, true], [75000, 150000, true]])
  for (const input of [['0', '0'], ['1', '60'], ['-1', '1'], ['0', '1.5'], ['', '2']]) {
    assert.ok(Number.isNaN(intervalMs(...input)))
  }
  for (const ms of [NaN, 0, -1, 1.5, 1, 150000, 200000]) assert.equal(splitByDuration(segments, id, ms), segments)
  assert.equal(splitByDuration(segments, 'missing', 2000), segments)
  const excluded = [{ ...segments[0], included: false }]
  assert.equal(splitByDuration(excluded, id, 2000), excluded)
})

test('adjusting a segment shifts adjacent boundaries and rejects collisions', () => {
  const segments = splitAt(splitAt(initial().segments, 2000), 6000)
  assert.deepEqual(bounds(adjustSegment(segments, segments[1].id, 1000, 7000)),
    [[0, 1000, true], [1000, 7000, true], [7000, 10000, true]])
  assert.equal(adjustSegment(segments, segments[1].id, 0, 7000), segments)
  assert.equal(adjustSegment(segments, segments[0].id, 1, 500), segments)
  assert.equal(adjustSegment(segments, segments[1].id, 8000, 7000), segments)
})

test('undo and redo restore edits independently of temporary selections', () => {
  const draft = { ...initial(), selections: [{ startMs: 1, endMs: 2 }] }
  const split = commitSegments(draft, splitAt(draft.segments, 2000))
  const undone = undoSegments(split)
  assert.deepEqual(undone.segments, draft.segments)
  assert.equal(undone.selections, draft.selections)
  assert.deepEqual(redoSegments(undone).segments, split.segments)
  assert.deepEqual(commitSegments(undone, splitAt(draft.segments, 3000)).future, [])
})

test('parse whole milliseconds and reject malformed, reversed or out of bounds ranges', () => {
  assert.equal(timestamp(3661501), '01:01:01.501')
  assert.equal(parseTimestamp('01:01:01.501'), 3661501)
  assert.ok(Number.isNaN(parseTimestamp('1.002')))
  for (const text of ['1:90:00', '-3', '2.0001', 'not a time', '']) assert.ok(Number.isNaN(parseTimestamp(text)))
  assert.equal(validRange(9, 10, 10), true)
  for (const range of [[10, 9], [0, 0], [0, 11], [0, 0.5]]) assert.equal(validRange(...range, 10), false)
})
