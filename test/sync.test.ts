import { afterEach, describe, expect, it, vi } from 'vitest'
import { SyncClient } from '../src/sync'

afterEach(() => vi.unstubAllGlobals())

describe('SyncClient', () => {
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
        },
        '"old"',
        'device',
      ),
    ).resolves.toEqual({ etag: '"next"' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/revisions/12345678-1234-1234-1234-123456789abc/1',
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
        },
      ],
      head: {
        generation: '12345678-1234-1234-1234-123456789abc',
        revision: 1,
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
        },
        'device',
      ),
    ).resolves.toBeUndefined()
  })
})
