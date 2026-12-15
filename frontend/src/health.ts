import { useEffect, useState } from 'react'

export type Health = 'checking' | 'online' | 'offline'

export const healthLabel: Record<Health, string> = {
  checking: 'Checking backend',
  online: 'Backend connected',
  offline: 'Backend unavailable',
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
      let health: Health
      try {
        const response = await fetch('/api/health', { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Health check failed')
        const body: unknown = await response.json()
        health = typeof body === 'object' && body !== null && 'status' in body && body.status === 'ok'
          ? 'online' : 'offline'
      } catch {
        health = 'offline'
      } finally {
        window.clearTimeout(timeout)
      }
      if (current) setResult({ attempt, health })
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
