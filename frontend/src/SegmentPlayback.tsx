import { useEffect, useRef, useState } from 'react'
import { Pause, Play, Video } from 'lucide-react'
import { playbackUrl } from './media'
import type { Segment } from './segments'
import { timestamp } from './segments'
import { Button } from './ui'

export function SegmentPlayback({ segment, video, filename }: { filename: string; segment: Segment; video: boolean }) {
  const player = useRef<HTMLMediaElement | null>(null)
  const [position, setPosition] = useState(segment.startMs)
  const [playing, setPlaying] = useState(false)
  const [showVideo, setShowVideo] = useState(false)
  const [error, setError] = useState('')
  const [speed, setSpeed] = useState(1)
  const { startMs, endMs } = segment

  function seek(ms: number) {
    const element = player.current
    if (!element) return
    const last = Number.isFinite(element.duration) ? Math.min(endMs, element.duration * 1000) : endMs
    const target = Math.max(startMs, Math.min(last, ms))
    element.currentTime = target / 1000
    setPosition(Math.round(target))
  }

  useEffect(() => {
    if (!playing) return
    let frame = 0
    function tick() {
      const element = player.current
      if (!element) return
      const ms = element.currentTime * 1000
      if (ms >= endMs) {
        element.pause()
        element.currentTime = endMs / 1000
        setPosition(endMs)
      } else {
        setPosition(Math.max(startMs, Math.round(ms)))
        frame = requestAnimationFrame(tick)
      }
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, startMs, endMs])

  async function toggle() {
    const element = player.current
    if (!element) return
    if (!element.paused) {
      element.pause()
      return
    }
    setError('')
    if (position >= endMs || element.currentTime * 1000 < startMs || element.ended) seek(startMs)
    try { await element.play() }
    catch { setError('Playback could not start. Check the local backend and try again.') }
  }

  const props = {
    src: playbackUrl(segment.mediaId), preload: 'metadata' as const,
    onLoadedMetadata: () => seek(startMs),
    onPlay: () => setPlaying(true), onPause: () => setPlaying(false),
    onEnded: () => setPlaying(false),
    onTimeUpdate: () => {
      const element = player.current
      if (element && element.currentTime > endMs / 1000) {
        element.pause()
        seek(endMs)
      }
    },
    onError: () => setError('Could not load the source preview. Check the local backend.'),
  }
  return <section className="panel review-card" aria-label="Segment playback">
    <div className="review-player">
      <Button primary onClick={() => void toggle()} aria-label={playing ? 'Pause segment' : 'Play segment'}>
        {playing ? <Pause size={16} /> : <Play size={16} />}
      </Button>
      <input type="range" aria-label="Seek within segment" min={startMs} max={endMs} step={1}
        value={position} onChange={(event) => seek(Number(event.target.value))} />
      <span className="segment-time">{timestamp(position - startMs)} / {timestamp(endMs - startMs)}</span>
      <label>Speed <select aria-label="Segment playback speed" value={speed} onChange={(event) => {
        const next = Number(event.target.value)
        setSpeed(next)
        if (player.current) player.current.playbackRate = next
      }}>
        {[0.5, 0.75, 1, 1.25, 1.5, 2].map((value) => <option key={value} value={value}>{value}×</option>)}
      </select></label>
      <a className="button" download={filename.replace(/[<>:"/\\|?*]/g, '_')}
        href={`/api/media/${segment.mediaId}/segment.wav?start_ms=${startMs}&end_ms=${endMs}`}>Download Audio</a>
      {video && <Button onClick={() => setShowVideo(!showVideo)} aria-expanded={showVideo}>
        <Video size={16} /> Video
      </Button>}
    </div>
    {video ? <video {...props} ref={(element) => { player.current = element }} playsInline
      className={showVideo ? 'segment-video' : 'hidden'} aria-label="Source video preview" />
      : <audio {...props} ref={(element) => { player.current = element }} hidden />}
    {error && <p className="prepare-error" role="alert">{error}</p>}
  </section>
}
