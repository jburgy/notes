import { describe, expect, it } from 'vitest'
import worker, { NotesCoordinator } from '../worker/index'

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

describe('Revision uploads', () => {
  const generation = '00000000-0000-4000-8000-000000000001'
  const attemptKey = '00000000-0000-4000-8000-000000000002'
  const createdAt = '2026-12-23T00:00:00.000Z'

  function coordinator(put: (...args: unknown[]) => Promise<unknown>) {
    const state = {
      storage: {
        get: async () => ({
          owner: 'client',
          expiresAt: Date.now() + 60_000,
        }),
      },
    }
    const env = { NOTES_BUCKET: { put } }
    return new NotesCoordinator(
      state as never,
      env as never,
    )
  }

  it('creates immutable revisions and persists creation metadata', async () => {
    let uploadOptions: Record<string, unknown> | undefined
    const put = async (_key: unknown, _data: unknown, options: unknown) => {
      uploadOptions = options as Record<string, unknown>
      return { httpEtag: '"revision-etag"' }
    }
    const response = await coordinator(put).fetch(
      new Request(
        `https://worker.test/revisions/${generation}/1/${attemptKey}`,
        {
          method: 'PUT',
          headers: {
            'X-Notes-Client': 'client',
            'X-Notes-Created-At': createdAt,
          },
          body: new Uint8Array([1, 2, 3]),
        },
      ),
    )

    expect(response.status).toBe(201)
    expect(response.headers.get('ETag')).toBe('"revision-etag"')
    expect(uploadOptions?.onlyIf).toEqual(new Headers({ 'If-None-Match': '*' }))
    expect(uploadOptions?.customMetadata).toEqual({ createdAt })
  })

  it('rejects conditional replacement and old mutable revision routes', async () => {
    let putCount = 0
    const put = async () => {
      putCount += 1
      return { httpEtag: '"etag"' }
    }
    const instance = coordinator(put)
    const revision = `https://worker.test/revisions/${generation}/1/${attemptKey}`
    const replacement = await instance.fetch(
      new Request(revision, {
        method: 'PUT',
        headers: {
          'X-Notes-Client': 'client',
          'If-Match': '"old"',
          'X-Notes-Created-At': createdAt,
        },
        body: new Uint8Array([4]),
      }),
    )
    const legacy = await instance.fetch(
      new Request(`https://worker.test/revisions/${generation}/1`, {
        method: 'PUT',
        headers: { 'X-Notes-Client': 'client' },
        body: new Uint8Array([4]),
      }),
    )

    expect(replacement.status).toBe(400)
    expect(legacy.status).toBe(404)
    expect(putCount).toBe(0)
  })

  it('keeps the legacy patchset endpoint read-only', async () => {
    const response = await coordinator(async () => {
      throw new Error('legacy patchset must not be written')
    }).fetch(
      new Request('https://worker.test/patchset', {
        method: 'PUT',
        headers: { 'X-Notes-Client': 'client' },
        body: new Uint8Array([1]),
      }),
    )

    expect(response.status).toBe(404)
  })

  it('creates a bootstrap database with a create-only condition', async () => {
    let uploadOptions: Record<string, unknown> | undefined
    const response = await coordinator(
      async (_key, _data, options) => {
        uploadOptions = options as Record<string, unknown>
        return { httpEtag: '"bootstrap-etag"' }
      },
    ).fetch(
      new Request('https://worker.test/database', {
        method: 'PUT',
        headers: { 'X-Notes-Client': 'client' },
        body: new Uint8Array([1, 2, 3]),
      }),
    )

    expect(response.status).toBe(204)
    expect(uploadOptions?.onlyIf).toEqual(new Headers({ 'If-None-Match': '*' }))
  })

  it('rejects an If-Match attempt to replace the bootstrap database', async () => {
    let putCount = 0
    const response = await coordinator(async () => {
      putCount += 1
      return { httpEtag: '"bootstrap-etag"' }
    }).fetch(
      new Request('https://worker.test/database', {
        method: 'PUT',
        headers: {
          'X-Notes-Client': 'client',
          'If-Match': '"existing-etag"',
        },
        body: new Uint8Array([4, 5, 6]),
      }),
    )

    expect(response.status).toBe(400)
    expect(putCount).toBe(0)
  })
})
