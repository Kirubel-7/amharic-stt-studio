import assert from 'node:assert/strict'
import test from 'node:test'
import {
  adjustSegment, applyRanges, commitSegments, createSegmentDraft, normalizeRanges,
  parseTimestamp, redoSegments, splitAt, timestamp, undoSegments, validRange,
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

test('keep and exclude preserve existing cuts and include or exclude only the intended intervals', () => {
  const original = splitAt(initial().segments, 5000)
  const ranges = [{ startMs: 1000, endMs: 2000 }, { startMs: 4000, endMs: 7000 }]
  const kept = applyRanges(original, ranges, 'keep')
  assert.deepEqual(bounds(kept), [
    [0, 1000, false], [1000, 2000, true], [2000, 4000, false],
    [4000, 5000, true], [5000, 7000, true], [7000, 10000, false],
  ])
  assert.deepEqual(bounds(applyRanges(kept, [{ startMs: 500, endMs: 1500 }], 'exclude')), [
    [0, 1000, false], [1000, 1500, false], [1500, 2000, true], [2000, 4000, false],
    [4000, 5000, true], [5000, 7000, true], [7000, 10000, false],
  ])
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
