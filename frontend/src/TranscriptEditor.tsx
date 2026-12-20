import { Fragment, useLayoutEffect, useRef, useState } from 'react'
import type { Highlight } from './reviewStore'
import { Button } from './ui'

export function TranscriptEditor({ text, marks, disabled, highlight, remove, edit }: {
  text: string; marks: Highlight[]; disabled: boolean
  highlight: (start: number, end: number) => void
  remove: (index: number) => void
  edit: (text: string, caret: number) => void
}) {
  const input = useRef<HTMLTextAreaElement>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const [selection, setSelection] = useState({ start: -1, end: -1 })
  const value = text.replace(/\r\n?/g, '\n')
  const current = marks.findIndex(mark => selection.start >= mark.start && selection.start < mark.end)

  // Match the native editing area even when a scrollbar appears or the user resizes it.
  useLayoutEffect(() => {
    const area = input.current!
    const layer = mirror.current!
    function sync() {
      layer.style.width = area.clientWidth + 'px'
      layer.style.height = area.clientHeight + 'px'
      layer.scrollTop = area.scrollTop
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(area)
    return () => observer.disconnect()
  }, [value])

  function apply() {
    const area = input.current!
    highlight(area.selectionStart, area.selectionEnd)
    area.focus()
    area.setSelectionRange(area.selectionStart, area.selectionStart)
    setSelection({ start: area.selectionStart, end: area.selectionEnd })
  }

  function navigate(forward: boolean) {
    const index = forward
      ? marks.findIndex(mark => mark.start > selection.start)
      : marks.filter(mark => mark.start < (marks[current]?.start ?? selection.start)).length - 1
    const target = index < 0 ? (forward ? 0 : marks.length - 1) : index
    const { start, end } = marks[target]
    const area = input.current!
    area.focus()
    area.setSelectionRange(start, end)
    setSelection({ start, end })
    const marker = mirror.current!.querySelectorAll('mark')[target]
    area.scrollTop = marker.offsetTop - area.clientHeight / 3
  }

  return <>
    <div className="segment-controls">
      <Button disabled={disabled || selection.start === selection.end} onClick={apply}
        title="Select text and press Alt+H" aria-keyshortcuts="Alt+h">Highlight (Alt+H)</Button>
      <span role="status">{marks.length} unresolved</span>
      <Button disabled={disabled || !marks.length} onClick={() => navigate(false)}>Previous highlight</Button>
      <Button disabled={disabled || !marks.length} onClick={() => navigate(true)}>Next highlight</Button>
      <Button disabled={disabled || current < 0} onClick={() => remove(current)}>Remove highlight</Button>
    </div>
    <div className="relative rounded-md bg-white">
      <div ref={mirror} aria-hidden="true" lang="am" dir="auto"
        className="review-transcript marker-layer">
        {marks.map(({ start, end }, i) => <Fragment key={start}>
          {value.slice(marks[i - 1]?.end ?? 0, start)}<mark>{value.slice(start, end)}</mark>
        </Fragment>)}
        {value.slice(marks.at(-1)?.end ?? 0)}{'\n'}
      </div>
      <textarea ref={input} className="review-transcript review-editor" lang="am" dir="auto"
        aria-label="Corrected transcript" disabled={disabled} value={value}
        onSelect={({ currentTarget: area }) => setSelection({ start: area.selectionStart, end: area.selectionEnd })}
        onScroll={event => { mirror.current!.scrollTop = event.currentTarget.scrollTop }}
        onKeyDown={event => {
          if (event.altKey && !event.ctrlKey && event.code === 'KeyH') {
            event.preventDefault()
            apply()
          }
        }}
        onChange={event => edit(event.target.value, event.target.selectionStart)} />
    </div>
  </>
}
