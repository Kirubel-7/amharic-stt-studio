import { useEffect, useState } from 'react'

export type Health = 'checking' | 'online' | 'offline'

export const healthLabel: Record<Health, string> = {
  checking: 'Checking backend',
  online: 'Backend connected',
  offline: 'Backend unavailable',
}

export async function backendIsOnline(signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch('/api/health', { signal, cache: 'no-store' })
    if (!response.ok) return false
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && 'status' in body && body.status === 'ok'
  } catch {
    return false
  }
}

export function useBackendHealth() {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ attempt: number; health: Health }>()
  const health = result?.attempt === attempt ? result.health : 'checking'

  useEffect(() => {
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 3500)
    let current = true
    async function check() {
      const online = await backendIsOnline(controller.signal)
      window.clearTimeout(timeout)
      if (current) setResult({ attempt, health: online ? 'online' : 'offline' })
    }
    void check()
    return () => {
      current = false
      window.clearTimeout(timeout)
      controller.abort()
    }
  }, [attempt])

  return { health, retry: () => setAttempt((previous) => previous + 1) }
}
