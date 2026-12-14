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
})
