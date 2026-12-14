import { describe, expect, it } from 'vitest'
import worker from '../worker/index'

const env = {
  APP_ORIGIN: 'https://bur.gy',
} as Parameters<typeof worker.fetch>[1]

describe('Worker boundaries', () => {
  it('allows DELETE through CORS preflight', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/lease', {
        method: 'OPTIONS',
        headers: { Origin: 'https://bur.gy' },
      }),
      env,
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('DELETE')
  })

  it('rejects logout from another origin', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/auth/logout', {
        method: 'POST',
        headers: { Origin: 'https://evil.example' },
      }),
      env,
    )

    expect(response.status).toBe(403)
    expect(response.headers.get('Set-Cookie')).toBeNull()
  })

  it('allows logout from the application origin', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/auth/logout', {
        method: 'POST',
        headers: { Origin: 'https://bur.gy' },
      }),
      env,
    )

    expect(response.status).toBe(204)
    expect(response.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })
})
