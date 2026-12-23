import { afterEach, describe, expect, it, vi } from 'vitest'
import { SyncClient } from '../src/sync'

afterEach(() => vi.unstubAllGlobals())

describe('SyncClient', () => {
  it('creates an initial bootstrap through the create-only database route', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 204, headers: { ETag: '"bootstrap"' } }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      new SyncClient('https://worker.test').upload(
        new Uint8Array([1, 2]),
        undefined,
        'device',
      ),
    ).resolves.toEqual({ etag: '"bootstrap"' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/database',
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-None-Match': '*' }),
      }),
    )
  })

  it('reports R2 412 as a stale database', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Remote database changed; reopen the cloud copy', {
          status: 412,
        }),
      ),
    )

    const client = new SyncClient('https://worker.test')

    await expect(client.upload(new Uint8Array(), '"old"', 'device')).rejects.toThrow(
      'The database changed on another device',
    )
  })

  it('uploads one immutable revision and a conditional head', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 204, headers: { ETag: '"next"' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = new SyncClient('https://worker.test')
    const revision = {
      number: 1,
      createdAt: '2026-12-20T00:00:00.000Z',
      patchset: new Uint8Array([1, 2]),
      attemptKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    }

    await client.uploadRevision(
      '12345678-1234-1234-1234-123456789abc',
      revision,
      'device',
    )
    await expect(
      client.uploadHead(
        {
          generation: '12345678-1234-1234-1234-123456789abc',
          revision: 1,
          revisionKeys: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
        },
        '"old"',
        'device',
      ),
    ).resolves.toEqual({ etag: '"next"' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/revisions/12345678-1234-1234-1234-123456789abc/1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/x-sqlite3-patchset',
          'If-None-Match': '*',
        }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/head',
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-Match': '"old"' }),
        body: expect.stringContaining('"revision":1'),
      }),
    )
  })

  it('downloads the bootstrap database and immutable revisions together', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              version: 1,
              generation: '12345678-1234-1234-1234-123456789abc',
              revision: 1,
              revisionKeys: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
            }),
            {
              headers: {
                'Content-Type': 'application/json',
                ETag: '"head"',
                'Last-Modified': 'Tue, 02 Dec 2026 00:00:00 GMT',
              },
            },
          ),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([10]), {
            headers: {
              ETag: '"base"',
              'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT',
            },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([20]), {
            headers: {
              ETag: '"patch"',
              'Last-Modified': 'Tue, 03 Dec 2026 00:00:00 GMT',
              'X-Notes-Created-At': '2026-12-03T00:00:00.000Z',
            },
          }),
        ),
    )

    const snapshot = await new SyncClient('https://worker.test').download()

    expect(snapshot).toEqual({
      status: 'ok',
      data: new Uint8Array([10]),
      revisions: [
        {
          number: 1,
          createdAt: '2026-12-03T00:00:00.000Z',
          patchset: new Uint8Array([20]),
          attemptKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        },
      ],
      head: {
        generation: '12345678-1234-1234-1234-123456789abc',
        revision: 1,
        revisionKeys: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      },
      headEtag: '"head"',
      updatedAt: 'Tue, 02 Dec 2026 00:00:00 GMT',
    })
  })

  it('rejects legacy history without a bootstrap', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Head not found', { status: 404 }))
        .mockResolvedValueOnce(new Response('Database not found', { status: 404 }))
        .mockResolvedValueOnce(
          new Response(null, { status: 404 }),
        )
        .mockResolvedValueOnce(new Response(new Uint8Array([1]))),
    )

    await expect(
      new SyncClient('https://worker.test').download(),
    ).rejects.toThrow('without its bootstrap')
  })

  it('accepts a retry when the immutable revision already matches', async () => {
    const patchset = new Uint8Array([1, 2])
    const attemptKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Revision already exists', { status: 412 }),
        )
        .mockResolvedValueOnce(new Response(patchset)),
    )

    await expect(
      new SyncClient('https://worker.test').uploadRevision(
        '12345678-1234-1234-1234-123456789abc',
        {
          number: 1,
          createdAt: '2026-12-20T00:00:00.000Z',
          patchset,
          attemptKey,
        },
        'device',
      ),
    ).resolves.toBeUndefined()
  })

  it('matches the published head after a conditional retry', async () => {
    const head = {
      generation: '12345678-1234-1234-1234-123456789abc',
      revision: 1,
      revisionKeys: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response('Already published', { status: 412 }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ version: 1, ...head }), {
            headers: { ETag: '"published"' },
          }),
        ),
    )

    await expect(
      new SyncClient('https://worker.test').uploadHead(
        head,
        '"old"',
        'device',
      ),
    ).resolves.toEqual({ etag: '"published"' })
  })

  it('supports mixed legacy and immutable revision keys', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              version: 1,
              generation: '12345678-1234-1234-1234-123456789abc',
              revision: 2,
              revisionKeys: [null, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
            }),
            { headers: { ETag: '"head"', 'Last-Modified': 'Tue, 02 Dec 2026 00:00:00 GMT' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([10]), {
            headers: { ETag: '"base"', 'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([20]), {
            headers: { 'X-Notes-Created-At': '2026-12-03T00:00:00.000Z' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([30]), {
            headers: { 'X-Notes-Created-At': '2026-12-04T00:00:00.000Z' },
          }),
        ),
    )

    const snapshot = await new SyncClient('https://worker.test').download()

    expect(snapshot.status).toBe('ok')
    if (snapshot.status !== 'ok') throw new Error('expected snapshot')
    expect(snapshot.revisions).toEqual([
      {
        number: 1,
        createdAt: '2026-12-03T00:00:00.000Z',
        patchset: new Uint8Array([20]),
      },
      {
        number: 2,
        createdAt: '2026-12-04T00:00:00.000Z',
        patchset: new Uint8Array([30]),
        attemptKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    ])
  })

  it.each(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null])(
    'caches immutable and legacy revisions in memory across downloads (%s)',
    async (attemptKey) => {
    const head = {
      version: 1,
      generation: '12345678-1234-1234-1234-123456789abc',
      revision: 1,
      revisionKeys: [attemptKey],
    }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify(head), {
            headers: { ETag: '"head-1"', 'Last-Modified': 'Tue, 02 Dec 2026 00:00:00 GMT' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([10]), {
            headers: { ETag: '"base"', 'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([20]), {
            headers: { 'X-Notes-Created-At': '2026-12-03T00:00:00.000Z' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(head), {
            headers: { ETag: '"head-1"', 'Last-Modified': 'Tue, 02 Dec 2026 00:00:00 GMT' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(new Uint8Array([10]), {
            headers: { ETag: '"base"', 'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT' },
          }),
        ),
    )

    const client = new SyncClient('https://worker.test')
    await client.download()
    await client.download('"base"')

    const revisionUrl =
      'https://worker.test/revisions/12345678-1234-1234-1234-123456789abc/1' +
      (attemptKey ? `/${attemptKey}` : '')
    expect(
      vi.mocked(fetch).mock.calls.filter(([url]) => url === revisionUrl),
    ).toHaveLength(1)
  })

  it('reuses an immutable revision cached by upload during download', async () => {
    const attemptKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const patchset = new Uint8Array([20])
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 204,
          headers: { ETag: '"revision"', 'X-Notes-Created-At': '2026-12-03T00:00:00.000Z' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            version: 1,
            generation: '12345678-1234-1234-1234-123456789abc',
            revision: 1,
            revisionKeys: [attemptKey],
          }),
          { headers: { ETag: '"head"', 'Last-Modified': 'Tue, 02 Dec 2026 00:00:00 GMT' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([10]), {
          headers: { ETag: '"base"', 'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = new SyncClient('https://worker.test')
    await client.uploadRevision(
      '12345678-1234-1234-1234-123456789abc',
      {
        number: 1,
        createdAt: '2026-12-03T00:00:00.000Z',
        attemptKey,
        patchset,
      },
      'device',
    )
    await client.download()

    const revisionUrl =
      `https://worker.test/revisions/12345678-1234-1234-1234-123456789abc/1/${attemptKey}`
    const revisionCalls = fetchMock.mock.calls.filter(([url]) => url === revisionUrl)
    expect(revisionCalls).toHaveLength(1)
    expect(revisionCalls[0]?.[1]).toEqual(expect.objectContaining({ method: 'PUT' }))
  })

  it('bounds concurrent downloads when more than eight revisions are missing', async () => {
    const revisionKeys = Array.from(
      { length: 17 },
      (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
    )
    let active = 0
    let peak = 0
    let downloaded = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/head')) {
        return new Response(JSON.stringify({
          version: 1,
          generation: '12345678-1234-1234-1234-123456789abc',
          revision: revisionKeys.length,
          revisionKeys,
        }), { headers: { ETag: '"head"' } })
      }
      if (url.endsWith('/database')) return new Response(new Uint8Array([10]))

      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 0))
      active--
      downloaded++
      return new Response(new Uint8Array([20]), {
        headers: { 'X-Notes-Created-At': '2026-12-03T00:00:00.000Z' },
      })
    }))

    const snapshot = await new SyncClient('https://worker.test').download()

    expect(snapshot.status).toBe('ok')
    expect(downloaded).toBe(17)
    expect(peak).toBe(8)
    if (snapshot.status === 'ok') {
      expect(snapshot.revisions.map((revision) => revision.number)).toEqual(
        Array.from({ length: 17 }, (_, index) => index + 1),
      )
    }
  })
})
