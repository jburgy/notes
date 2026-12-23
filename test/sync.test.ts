import { afterEach, describe, expect, it, vi } from 'vitest'
import { SyncClient } from '../src/sync'

const generation = '12345678-1234-4234-8234-123456789abc'
const revisionKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

afterEach(() => vi.unstubAllGlobals())

describe('SyncClient', () => {
  it('creates a bootstrap with a create-only request', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 204, headers: { ETag: '"bootstrap"' } }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      new SyncClient('https://worker.test').uploadBootstrap(
        new Uint8Array([1, 2]),
        'device',
      ),
    ).resolves.toBe('"bootstrap"')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/database',
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-None-Match': '*' }),
      }),
    )
  })

  it('publishes one immutable revision and then advances the head', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, { status: 204, headers: { ETag: '"next"' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const client = new SyncClient('https://worker.test')
    const head = { generation, revisionKeys: [revisionKey] }
    const revision = {
      createdAt: '2026-12-20T00:00:00.000Z',
      patchset: new Uint8Array([1, 2]),
    }

    await client.uploadRevision(head, revision, 'device')
    await expect(
      client.uploadHead(head, '"old"', 'device'),
    ).resolves.toBe('"next"')
    expect(fetchMock).toHaveBeenCalledWith(
      `https://worker.test/revisions/${generation}/${revisionKey}`,
      expect.objectContaining({
        headers: expect.objectContaining({
          'Content-Type': 'application/x-sqlite3-patchset',
          'X-Notes-Created-At': revision.createdAt,
          'If-None-Match': '*',
        }),
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      'https://worker.test/head',
      expect.objectContaining({
        headers: expect.objectContaining({ 'If-Match': '"old"' }),
      }),
    )
  })

  it('downloads the bootstrap and all revisions named by the head', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              version: 1,
              generation,
              revisionKeys: [revisionKey],
            }),
            {
              headers: {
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
              'X-Notes-Created-At': '2026-12-03T00:00:00.000Z',
            },
          }),
        ),
    )

    await expect(
      new SyncClient('https://worker.test').download(),
    ).resolves.toEqual({
      tip: revisionKey,
      data: new Uint8Array([10]),
      revisions: [{
        createdAt: '2026-12-03T00:00:00.000Z',
        patchset: new Uint8Array([20]),
      }],
      head: { generation, revisionKeys: [revisionKey] },
      headEtag: '"head"',
      updatedAt: 'Tue, 02 Dec 2026 00:00:00 GMT',
    })
  })

  it('accepts an idempotent revision upload retry', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('Already exists', { status: 412 })),
    )

    await expect(
      new SyncClient('https://worker.test').uploadRevision(
        { generation, revisionKeys: [revisionKey] },
        {
          createdAt: '2026-12-20T00:00:00.000Z',
          patchset: new Uint8Array([1, 2]),
        },
        'device',
      ),
    ).resolves.toBeUndefined()
  })

  it('accepts a head retry after the first response was lost', async () => {
    const head = { generation, revisionKeys: [revisionKey] }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Already published', { status: 412 }))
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
    ).resolves.toBe('"published"')
  })

  it('rejects a head that another device advanced', async () => {
    const otherKey = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Changed', { status: 412 }))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ version: 1, generation, revisionKeys: [otherKey] }),
            { headers: { ETag: '"other"' } },
          ),
        ),
    )

    await expect(
      new SyncClient('https://worker.test').uploadHead(
        { generation, revisionKeys: [revisionKey] },
        '"old"',
        'device',
      ),
    ).rejects.toThrow('changed on another device')
  })
})
