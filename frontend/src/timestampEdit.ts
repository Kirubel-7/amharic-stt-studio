const mask = '__:__:__.___'

function separator(index: number) {
  return mask[index] === ':' || mask[index] === '.'
}

// Recover the replaced span from the browser's unchanged suffix. Keep native
// selection, navigation, cut and deletion commands, even on mobile keyboards.
export function editTimestamp(value: string, raw: string, caret: number, inputType: string) {
  const end = value.length - (raw.length - caret)
  const deleting = inputType.startsWith('delete') || (!inputType && raw.length < value.length)
  let start = deleting ? caret : caret - 1
  const reject = (error: string) => ({ value, caret: Math.max(0, start), error })
  if (start < 0 || start > end || raw.slice(0, start) !== value.slice(0, start)) {
    return reject('Enter one digit at a time or paste a complete HH:MM:SS.mmm timestamp.')
  }
  if (deleting) {
    if (end === start + 1 && separator(start)) {
      if (inputType === 'deleteContentBackward') start--
      else return { value: value.slice(0, end) + '_' + value.slice(end + 1), caret: end, error: '' }
    }
    return { value: value.slice(0, start) + mask.slice(start, end) + value.slice(end), caret: start, error: '' }
  }

  const digit = raw[start]
  if (separator(start - 1) && digit === mask[start - 1]) return { value, caret: start, error: '' }
  if (separator(start) && digit === mask[start]) return { value, caret: start + 1, error: '' }
  if (!/^[0-9]$/.test(digit)) return reject('Use digits in HH:MM:SS.mmm format.')
  if (start >= mask.length) return reject('Milliseconds must contain exactly three digits.')
  const cleared = value.slice(0, start) + mask.slice(start, end) + value.slice(end)
  if (separator(start)) start++
  if ((start === 3 || start === 6) && digit > '5') return reject('Minutes and seconds must be between 00 and 59.')
  const next = start + 1
  return {
    value: cleared.slice(0, start) + digit + cleared.slice(next),
    caret: separator(next) ? next + 1 : next,
    error: '',
  }
}
