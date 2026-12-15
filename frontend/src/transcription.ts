import { backendIsOnline } from './health'

export type Provider = 'gemini' | 'saarai' | 'hohe'
export const providerLabels: Record<Provider, string> = {
  gemini: 'Gemini — Online', saarai: 'SaarAI — Offline', hohe: 'Hohe — Offline',
}

export type TranscriptionRequest = {
  media_id: string
  segment_id: string
  start_ms: number
  end_ms: number
  provider: Provider
}

export type Transcript = TranscriptionRequest & {
  model: string
  text: string
  duration_seconds: number
  processing_seconds: number
  input_tokens: number | null
  output_tokens: number | null
}

async function connectionMessage() {
  return await backendIsOnline(AbortSignal.timeout(3500))
    ? 'The transcription connection was interrupted. Retry the segment.'
    : 'The local backend is unavailable. Start FastAPI, then retry the segment.'
}

export async function transcribe(request: TranscriptionRequest): Promise<Transcript> {
  let response: Response
  try {
    response = await fetch('/api/transcriptions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    })
  } catch {
    throw new Error(await connectionMessage())
  }
  const result = await response.json().catch(() => null)
  if (!response.ok) {
    if (typeof result?.detail === 'string') throw new Error(result.detail)
    if ([404, 409, 422].includes(response.status)) {
      throw new Error('The segment or prepared audio is out of date. Check Prepare and Segment, then retry.')
    }
    throw new Error(await connectionMessage())
  }
  if (!result || result.media_id !== request.media_id || result.segment_id !== request.segment_id
    || result.start_ms !== request.start_ms || result.end_ms !== request.end_ms || result.provider !== request.provider
    || typeof result.text !== 'string' || typeof result.model !== 'string'
    || !Number.isFinite(result.duration_seconds) || !Number.isFinite(result.processing_seconds)) {
    throw new Error('The response did not match the requested segment. Retry to get a valid transcript.')
  }
  return result as Transcript
}
