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

export type Preparation = {
  media?: Media
  conversion?: Conversion
  pending?: string
  error?: string
}

const offlineMessage = 'Could not reach the media service. Check that the local backend is running.'
const unreadableMessage = 'The selected file changed or could not be read. Select it again, or choose a fully downloaded local copy.'

async function request<T>(
  path: string, options: RequestInit, uploadFile?: File,
): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/media${path}`, options)
  } catch {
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

export async function uploadMedia(file: File): Promise<Media> {
  // Verify the proxy before sending a potentially large request body.
  if (!await backendIsOnline(AbortSignal.timeout(3500))) {
    throw new Error(offlineMessage)
  }
  await checkFileReadable(file)
  return request<Media>(
    `/upload?filename=${encodeURIComponent(file.name)}`,
    { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } },
    file,
  )
}

export const importYouTube = (url: string) => request<Media>('/youtube', {
  method: 'POST',
  body: JSON.stringify({ url, authorized: true }),
  headers: { 'Content-Type': 'application/json' },
})

export const convertMedia = (id: string, output: Output) =>
  request<Conversion>(`/${id}/convert/${output}`, { method: 'POST' })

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
