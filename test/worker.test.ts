import { describe, expect, it } from 'vitest'
import worker, { NotesCoordinator } from '../worker/index'

const env = {
  APP_ORIGIN: 'https://bur.gy',
} as Parameters<typeof worker.fetch>[1]

describe('Worker boundaries', () => {
  it('allows DELETE and revision timestamps through CORS', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/lease', {
        method: 'OPTIONS',
        headers: { Origin: 'https://bur.gy' },
      }),
      env,
    )

    expect(response.headers.get('Access-Control-Allow-Methods')).toContain('DELETE')
    expect(response.headers.get('Access-Control-Allow-Headers')).toContain(
      'X-Notes-Created-At',
    )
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
})

describe('Sessions', () => {
  const secret = 'test-secret'
  const email = 'owner@example.com'

  async function sessionStatus(payload: object, signingSecret = secret) {
    const encoder = new TextEncoder()
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(signingSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    )
    const signature = Buffer.from(
      await crypto.subtle.sign('HMAC', key, encoder.encode(body)),
    ).toString('base64url')
    const response = await worker.fetch(
      new Request('https://worker.test/session', {
        headers: { Cookie: `notes_session=${body}.${signature}` },
      }),
      { ...env, ALLOWED_EMAIL: email, SESSION_SECRET: secret },
    )
    return response.status
  }

  it('accepts only unexpired sessions signed for the allowed email', async () => {
    const expires = Date.now() + 60_000

    expect(await sessionStatus({ email, expires })).toBe(200)
    expect(await sessionStatus({ email, expires }, 'forged')).toBe(401)
    expect(await sessionStatus({ email, expires: Date.now() - 1 })).toBe(401)
    expect(await sessionStatus({ email: 'other@example.com', expires })).toBe(401)
  })

  it('explains a failed sign-in without creating a session', async () => {
    const response = await worker.fetch(
      new Request('https://worker.test/auth/callback?error=access_denied'),
      env,
    )

    expect(response.status).toBe(403)
    expect(await response.text()).toContain('cancelled or invalid')
    expect(response.headers.get('Set-Cookie')).not.toContain('notes_session')
  })
})

describe('Revision uploads', () => {
  const generation = '00000000-0000-4000-8000-000000000001'
  const key = '00000000-0000-4000-8000-000000000002'
  const createdAt = '2026-12-23T00:00:00.000Z'

  function coordinator(
    put: (...args: unknown[]) => Promise<unknown>,
    lease = { owner: 'client', expiresAt: Date.now() + 60_000 },
  ) {
    return new NotesCoordinator(
      {
        storage: {
          get: async () => lease,
        },
      } as never,
      { NOTES_BUCKET: { put } } as never,
    )
  }

  it('creates immutable revisions with creation metadata', async () => {
    let options: Record<string, unknown> | undefined
    const response = await coordinator(
      async (_key, _data, uploadOptions) => {
        options = uploadOptions as Record<string, unknown>
        return { httpEtag: '"revision"' }
      },
    ).fetch(
      new Request(`https://worker.test/revisions/${generation}/${key}`, {
        method: 'PUT',
        headers: {
          'X-Notes-Client': 'client',
          'X-Notes-Created-At': createdAt,
        },
        body: new Uint8Array([1]),
      }),
    )

    expect(response.status).toBe(201)
    expect(options?.onlyIf).toEqual(new Headers({ 'If-None-Match': '*' }))
    expect(options?.customMetadata).toEqual({ createdAt })
  })

  it('rejects replacement preconditions', async () => {
    let putCount = 0
    const instance = coordinator(async () => {
      putCount += 1
      return { httpEtag: '"etag"' }
    })
    const replacement = await instance.fetch(
      new Request(`https://worker.test/revisions/${generation}/${key}`, {
        method: 'PUT',
        headers: {
          'X-Notes-Client': 'client',
          'X-Notes-Created-At': createdAt,
          'If-Match': '"old"',
        },
        body: new Uint8Array([1]),
      }),
    )
    expect(replacement.status).toBe(400)
    expect(putCount).toBe(0)
  })

  it('refuses uploads without a current lease', async () => {
    const put = async () => {
      throw new Error('must not write')
    }
    for (const lease of [
      { owner: 'another-client', expiresAt: Date.now() + 60_000 },
      { owner: 'client', expiresAt: Date.now() - 1 },
    ]) {
      const response = await coordinator(put, lease).fetch(
        new Request('https://worker.test/head', {
          method: 'PUT',
          headers: { 'X-Notes-Client': 'client' },
          body: '{}',
        }),
      )
      expect(response.status).toBe(423)
    }
  })

  it('refuses to replace a head that has moved on', async () => {
    let options: Record<string, unknown> | undefined
    const response = await coordinator(
      async (_key, _data, uploadOptions) => {
        options = uploadOptions as Record<string, unknown>
        return null
      },
    ).fetch(
      new Request('https://worker.test/head', {
        method: 'PUT',
        headers: { 'X-Notes-Client': 'client', 'If-Match': '"old"' },
        body: '{}',
      }),
    )

    expect(response.status).toBe(412)
    expect(options?.onlyIf).toEqual(new Headers({ 'If-Match': '"old"' }))
  })

  it('makes bootstrap writes create-only', async () => {
    let options: Record<string, unknown> | undefined
    const response = await coordinator(
      async (_key, _data, uploadOptions) => {
        options = uploadOptions as Record<string, unknown>
        return { httpEtag: '"bootstrap"' }
      },
    ).fetch(
      new Request('https://worker.test/database', {
        method: 'PUT',
        headers: { 'X-Notes-Client': 'client' },
        body: new Uint8Array([1]),
      }),
    )

    expect(response.status).toBe(204)
    expect(options?.onlyIf).toEqual(new Headers({ 'If-None-Match': '*' }))
  })
})
