import { useLayoutEffect, useRef, useState } from 'react'
import { parseTimestamp } from './segments'
import { editTimestamp } from './timestampEdit'

export function TimestampInput({ label, disabled, value, onEdit, errorId }: {
  label: string
  disabled?: boolean
  value: string
  onEdit: (value: string, error: string) => void
  errorId?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const [selection, setSelection] = useState<{ caret: number }>()
  useLayoutEffect(() => {
    if (selection) input.current?.setSelectionRange(selection.caret, selection.caret)
  }, [selection])

  return <input ref={input} className="control" inputMode="numeric" autoComplete="off"
    aria-label={label} title="HH:MM:SS.mmm" disabled={disabled} value={value}
    aria-invalid={!!errorId} aria-describedby={errorId}
    onPaste={(event) => {
      event.preventDefault()
      const pasted = event.clipboardData.getData('text/plain')
      if (Number.isNaN(parseTimestamp(pasted))) {
        onEdit(value, 'Paste a complete HH:MM:SS.mmm timestamp with minutes and seconds between 00 and 59.')
        return
      }
      onEdit(pasted, '')
      setSelection({ caret: pasted.length })
    }}
    onChange={(event) => {
      const field = event.currentTarget
      const edit = editTimestamp(value, field.value, field.selectionStart ?? 0,
        (event.nativeEvent as InputEvent).inputType ?? '')
      onEdit(edit.value, edit.error)
      setSelection({ caret: edit.caret })
    }} />
}
