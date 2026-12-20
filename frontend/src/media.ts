import { backendIsOnline } from './health'

export type AudioFormat = 'wav' | 'mp3' | 'm4a' | 'flac'
export type Output = 'speech' | AudioFormat

export type Media = {
  id: string
  name: string
  source: 'local' | 'youtube'
  duration_seconds: number
  size_bytes: number
  format: string
  streams: {
    index: number
    kind: 'audio' | 'video'
    codec: string
    channels: number | null
    sample_rate: number | null
    width: number | null
    height: number | null
  }[]
  playback_kind: 'audio' | 'video'
  playback_mime: string
  playback_uses_original: boolean
}

export type Conversion = {
  media_id: string
  output: Output
  format: AudioFormat
  size_bytes: number
}

export type MediaAction = File | string | { source: Media; output: Output; importing?: boolean }
export type Attempt = { token: string; signal: AbortSignal }

export type Preparation = {
  cancel?: () => void
  cancelled?: boolean
  retry?: MediaAction
  media?: Media
  conversion?: Conversion
  percent?: number
  pending?: string
  error?: string
}

const offlineMessage = 'Could not reach the media service. Check that the local backend is running.'
const unreadableMessage = 'The selected file changed or could not be read. Select it again, or choose a fully downloaded local copy.'

async function request<T>(
  path: string, options: RequestInit, uploadFile?: File, report?: Report,
): Promise<T> {
  let response: Response
  try {
    response = uploadFile && report
      ? await sendFile(`/api/media${path}`, uploadFile, report, options.signal!)
      : await fetch(`/api/media${path}`, options)
  } catch {
    options.signal?.throwIfAborted()
    if (uploadFile) {
      await checkFileReadable(uploadFile)
      if (await backendIsOnline(AbortSignal.timeout(3500))) {
        throw new Error('The upload was interrupted before the media service returned a response. Select the file again to retry.')
      }
    }
    throw new Error(offlineMessage)
  }
  if (!response.ok) {
    const body: { detail?: unknown } | null = await response.json().catch(() => null)
    throw new Error(typeof body?.detail === 'string' ? body.detail :
      response.status >= 500 ? 'The media service is unavailable. Check the local backend and try again.' :
        'The media service rejected this request. Check your input and try again.')
  }
  try {
    return await response.json() as T
  } catch {
    throw new Error('The media service returned an incomplete or invalid response. Try again.')
  }
}

async function checkFileReadable(file: File) {
  try {
    // Read only a byte. The browser can reject a stale disk snapshot before
    // sending any body, and Fetch does not expose that specific error.
    await file.slice(0, 1).arrayBuffer()
  } catch {
    throw new Error(unreadableMessage)
  }
}

type Report = (pending: string, percent?: number) => void
type Status = { stage: string | null; downloaded?: number; total?: number; speed?: number; eta?: number }

function sendFile(url: string, file: File, report: Report, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', url)
    xhr.setRequestHeader('Content-Type', 'application/octet-stream')
    xhr.upload.onprogress = ({ loaded, total, lengthComputable }) => {
      const percent = lengthComputable && total ? Math.floor(100 * loaded / total) : undefined
      report('Uploading media…', percent)
    }
    xhr.upload.onload = () => report('Upload complete. Waiting for inspection…')
    xhr.onerror = xhr.onabort = () => reject(new Error('Upload interrupted'))
    xhr.onload = () => resolve(new Response(xhr.responseText, { status: xhr.status }))
    signal.throwIfAborted()
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort)
    xhr.onloadend = () => signal.removeEventListener('abort', abort)
    xhr.send(file)
  })
}

async function trackImport(attempt: Attempt, report: Report, start: (token: string) => Promise<Media>) {
  const { token } = attempt
  attempt.signal.throwIfAborted()
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, attempt.signal])
  async function poll() {
    try {
      const status = await request<Status>(`/progress/${token}`, { signal, cache: 'no-store' })
      if (signal.aborted) return
      const { stage, downloaded, total, speed, eta } = status
      if (stage === 'inspecting') report('Inspecting media…')
      if (stage === 'converting') report('Converting media for preview…')
      if (stage === 'downloading') {
        const parts = ['Downloading YouTube media…']
        if (downloaded != null) parts.push(formatSize(downloaded))
        if (speed != null) parts.push(`${formatSize(speed)}/s`)
        if (eta != null) parts.push(`ETA ${formatDuration(eta)}`)
        report(parts.join(' · '), total && downloaded != null
          ? Math.min(100, Math.floor(100 * downloaded / total)) : undefined)
      }
    } catch {
      // The import request reports failures even if a progress check is missed.
    }
    if (!signal.aborted) timer = setTimeout(poll, 500)
  }
  let timer = setTimeout(poll, 300)
  try {
    return await start(token)
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

export async function uploadMedia(file: File, report: Report, attempt: Attempt): Promise<Media> {
  if (file.size > 5 * 1024 ** 3) {
    throw new Error('Media exceeds the 5 GiB limit.')
  }
  // Verify the proxy before sending a potentially large request body.
  if (!await backendIsOnline(AbortSignal.timeout(3500))) {
    throw new Error(offlineMessage)
  }
  await checkFileReadable(file)
  return trackImport(attempt, report, token => request<Media>(
    `/upload?token=${token}&filename=${encodeURIComponent(file.name)}`,
    { signal: attempt.signal }, file, report,
  ))
}

export const importYouTube = (url: string, report: Report, attempt: Attempt) => trackImport(attempt, report, token => request<Media>(`/youtube?token=${token}`, {
  method: 'POST',
  signal: attempt.signal,
  body: JSON.stringify({ url }),
  headers: { 'Content-Type': 'application/json' },
}))

export const convertMedia = (id: string, output: Output, { token, signal }: Attempt) =>
  request<Conversion>(`/${id}/convert/${output}?token=${token}`, { method: 'POST', signal })

export const cancelMedia = (token: string) =>
  request(`/progress/${token}/cancel`, { method: 'POST', signal: AbortSignal.timeout(5000) })

export const playbackUrl = (id: string) => `/api/media/${id}/playback`
export const downloadUrl = ({ media_id, output }: Conversion) => `/api/media/${media_id}/download/${output}`

export function formatDuration(seconds: number) {
  const total = Math.floor(seconds)
  const parts = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
  return parts.map((part) => String(part).padStart(2, '0')).join(':')
}

export function formatSize(bytes: number) {
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${(bytes / 1024).toFixed(1)} KiB`
}
