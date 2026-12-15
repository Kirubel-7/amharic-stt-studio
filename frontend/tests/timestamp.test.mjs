import assert from 'node:assert/strict'
import test from 'node:test'
import { parseTimestamp, timestampRangeError } from '../src/segments.ts'
import { editTimestamp } from '../src/timestampEdit.ts'

const original = '12:34:56.789'

function type(value, digit, start, end = start) {
  return editTimestamp(value, value.slice(0, start) + digit + value.slice(end), start + 1, 'insertText')
}

test('replace a selection and advance through fixed components with or without separators', () => {
  for (const sequence of ['010203004', '01:02:03.004']) {
    let edit = { value: original, caret: 0 }
    for (const digit of sequence) {
      edit = type(edit.value, digit, edit.caret, edit.caret || original.length)
      assert.equal(edit.error, '')
    }
    assert.equal(edit.value, '01:02:03.004')
    assert.equal(edit.caret, 12)
    const extra = type(edit.value, '5', 12)
    assert.equal(extra.value, edit.value)
    assert.match(extra.error, /three digits/)
  }
})

test('overwrite in place, reject invalid digits and keep separators during deletion', () => {
  assert.equal(type(original, '1', 4).value, '12:31:56.789')
  for (const position of [3, 6]) {
    const invalid = type(original, '6', position)
    assert.equal(invalid.value, original)
    assert.match(invalid.error, /59/)
  }
  assert.ok(type(original, 'a', 0).error)
  assert.deepEqual(editTimestamp(original, '1234:56.789', 2, 'deleteContentBackward'),
    { value: '1_:34:56.789', caret: 1, error: '' })
  assert.equal(editTimestamp(original, '1234:56.789', 2, 'deleteContentForward').value, '12:_4:56.789')
  assert.equal(editTimestamp(original, '12:789', 3, 'deleteByCut').value, '12:__:__.789')
})

test('accept only complete timestamps for paste and submission', () => {
  assert.equal(parseTimestamp('99:59:59.999'), 359999999)
  for (const invalid of ['00:60:00.000', '00:00:60.000', '00:00:00.1000', '00:00:00.01',
    '0:00:00.000', '000:00:00.000', '00:000:00.000', '00:00:000.000', '00:00:00,001', original + ' ']) {
    assert.ok(Number.isNaN(parseTimestamp(invalid)), invalid)
    assert.match(timestampRangeError(invalid, original, 100), /HH:MM:SS/)
  }
})

test('require ordered times within the recording, allowing the exact end', () => {
  const start = '00:00:00.999'
  const end = '00:00:01.000'
  assert.equal(timestampRangeError(start, end, 1000), '')
  assert.match(timestampRangeError(start, start, 1000), /earlier/)
  assert.match(timestampRangeError(end, start, 1000), /earlier/)
  assert.match(timestampRangeError(start, end, 999), /00:00:00.999/)
  assert.match(timestampRangeError(end, original, 999), /duration/)
})
