export interface Session {
  email: string
}

export interface RemoteRevision {
  number: number
  createdAt: string
  patchset: Uint8Array
}

export interface RemoteHead {
  generation: string
  revision: number
}

type RemoteSnapshot =
  | {
      status: 'ok'
      data: Uint8Array
      revisions: RemoteRevision[]
      head?: RemoteHead
      headEtag?: string
      updatedAt?: string
    }
  | { status: 'not-modified'; etag?: string }
  | { status: 'missing' }

export interface Lease {
  acquired: boolean
  expiresAt: string
  owner?: string
}

export class SyncClient {
  private readonly apiUrl: string

  constructor(apiUrl: string) {
    this.apiUrl = apiUrl.replace(/\/$/, '')
  }

  get loginUrl() {
    return `${this.apiUrl}/auth/start`
  }

  async session() {
    const response = await fetch(`${this.apiUrl}/session`, {
      credentials: 'include',
      cache: 'no-store',
    })
    if (response.status === 401) return undefined
    if (!response.ok) throw await responseError(response)
    return (await response.json()) as Session
  }

  async logout() {
    const response = await fetch(`${this.apiUrl}/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    })
    if (!response.ok) throw await responseError(response)
  }

  async download(etag?: string): Promise<RemoteSnapshot> {
    const headResponse = await fetch(`${this.apiUrl}/head`, {
      credentials: 'include',
      cache: 'no-store',
    })
    if (headResponse.status !== 404 && !headResponse.ok) {
      throw await responseError(headResponse)
    }

    if (headResponse.ok) {
      const headEtag = requiredEtag(headResponse, 'Remote head')
      const head = parseHead(await headResponse.json())
      const [databaseResponse, ...revisionResponses] = await Promise.all([
        fetch(`${this.apiUrl}/database`, {
          credentials: 'include',
          headers: etag ? { 'If-None-Match': etag } : undefined,
          cache: 'no-store',
        }),
        ...revisionRequests(this.apiUrl, head),
      ])
      if (databaseResponse.status === 304) {
        return {
          status: 'not-modified',
          etag: databaseResponse.headers.get('ETag') ?? undefined,
        }
      }
      if (databaseResponse.status === 404) {
        throw new Error('Remote head exists without its bootstrap database')
      }
      if (!databaseResponse.ok) throw await responseError(databaseResponse)

      const revisions = await Promise.all(
        revisionResponses.map(async (response, index) => {
          if (!response.ok) throw await responseError(response)
          return {
            number: index + 1,
            createdAt: validTimestamp(
              response.headers.get('Last-Modified'),
              index + 1,
            ),
            patchset: new Uint8Array(await response.arrayBuffer()),
          }
        }),
      )
      return {
        status: 'ok',
        data: new Uint8Array(await databaseResponse.arrayBuffer()),
        revisions,
        head,
        headEtag,
        updatedAt:
          headResponse.headers.get('Last-Modified') ??
          databaseResponse.headers.get('Last-Modified') ??
          undefined,
      }
    }

    return this.downloadLegacy(etag)
  }

  private async downloadLegacy(etag?: string): Promise<RemoteSnapshot> {
    const [response, historyResponse, legacyPatchsetResponse] = await Promise.all([
      fetch(`${this.apiUrl}/database`, {
        credentials: 'include',
        headers: etag ? { 'If-None-Match': etag } : undefined,
        cache: 'no-store',
      }),
      fetch(`${this.apiUrl}/history`, {
        credentials: 'include',
        cache: 'no-store',
      }),
      fetch(`${this.apiUrl}/patchset`, {
        credentials: 'include',
        cache: 'no-store',
      }),
    ])
    if (response.status === 404) {
      if (historyResponse.ok || legacyPatchsetResponse.ok) {
        throw new Error('Remote revision history exists without its bootstrap database')
      }
      if (
        historyResponse.status !== 404 ||
        legacyPatchsetResponse.status !== 404
      ) {
        if (historyResponse.status !== 404) throw await responseError(historyResponse)
        throw await responseError(legacyPatchsetResponse)
      }
      return { status: 'missing' }
    }
    if (response.status === 304) {
      return { status: 'not-modified', etag: response.headers.get('ETag') ?? undefined }
    }
    if (!response.ok) throw await responseError(response)

    if (historyResponse.status !== 404 && !historyResponse.ok) {
      throw await responseError(historyResponse)
    }
    if (legacyPatchsetResponse.status !== 404 && !legacyPatchsetResponse.ok) {
      throw await responseError(legacyPatchsetResponse)
    }

    let revisions: RemoteRevision[] = []
    if (historyResponse.ok) {
      revisions = parseHistory(await historyResponse.json())
    } else if (legacyPatchsetResponse.ok) {
      revisions = [
        {
          number: 1,
          createdAt: validTimestamp(
            legacyPatchsetResponse.headers.get('Last-Modified'),
            1,
          ),
          patchset: new Uint8Array(await legacyPatchsetResponse.arrayBuffer()),
        },
      ]
    }

    return {
      status: 'ok',
      data: new Uint8Array(await response.arrayBuffer()),
      revisions,
      updatedAt:
        historyResponse.headers.get('Last-Modified') ??
        legacyPatchsetResponse.headers.get('Last-Modified') ??
        response.headers.get('Last-Modified') ??
        undefined,
    }
  }

  async uploadRevision(generation: string, revision: RemoteRevision, clientId: string) {
    const path = `/revisions/${generation}/${revision.number}`
    const response = await fetch(`${this.apiUrl}${path}`, {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-sqlite3-patchset',
        'X-Notes-Client': clientId,
        'If-None-Match': '*',
      },
      body: revision.patchset as BodyInit,
    })
    if (response.status === 412) {
      const existing = await fetch(`${this.apiUrl}${path}`, {
        credentials: 'include',
        cache: 'no-store',
      })
      if (
        existing.ok &&
        bytesEqual(
          revision.patchset,
          new Uint8Array(await existing.arrayBuffer()),
        )
      ) {
        return
      }
      throw new Error('Revision object already exists with different data')
    }
    if (!response.ok) throw await responseError(response)
  }

  async acquire(clientId: string) {
    return this.lease('/lease', 'POST', clientId)
  }

  async renew(clientId: string) {
    return this.lease('/lease/renew', 'POST', clientId)
  }

  async release(clientId: string) {
    return this.lease('/lease', 'DELETE', clientId)
  }

  async upload(data: Uint8Array, etag: string | undefined, clientId: string) {
    const response = await fetch(`${this.apiUrl}/database`, {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/x-sqlite3',
        'X-Notes-Client': clientId,
        ...(etag ? { 'If-Match': etag } : {}),
      },
      body: data as BodyInit,
    })
    if (response.status === 409 || response.status === 412) {
      throw new Error('The database changed on another device; reload before retrying')
    }
    if (!response.ok) throw await responseError(response)

    const uploadedEtag = response.headers.get('ETag')
    if (!uploadedEtag) throw new Error('Upload did not return an ETag')
    return { etag: uploadedEtag }
  }

  async uploadHead(
    head: RemoteHead,
    etag: string | undefined,
    clientId: string,
  ) {
    const response = await fetch(`${this.apiUrl}/head`, {
      method: 'PUT',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Notes-Client': clientId,
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
      },
      body: JSON.stringify({ version: 1, ...head }),
    })
    if (response.status === 409 || response.status === 412) {
      throw new Error('The database changed on another device; reload before retrying')
    }
    if (!response.ok) throw await responseError(response)

    const uploadedEtag = response.headers.get('ETag')
    if (!uploadedEtag) throw new Error('Head upload did not return an ETag')
    return { etag: uploadedEtag }
  }

  private async lease(path: string, method: string, clientId: string) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      method,
      credentials: 'include',
      headers: { 'X-Notes-Client': clientId },
    })
    if (!response.ok) throw await responseError(response)
    return (await response.json()) as Lease
  }
}

async function responseError(response: Response) {
  return new Error(
    `${response.status} ${response.statusText}: ${(await response.text()) || 'Request failed'}`,
  )
}

function parseHistory(value: unknown): RemoteRevision[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('revisions' in value) ||
    !Array.isArray(value.revisions)
  ) {
    throw new Error('Remote history has an unsupported format')
  }

  return value.revisions.map((revision, index) => {
    if (
      typeof revision !== 'object' ||
      revision === null ||
      !('number' in revision) ||
      revision.number !== index + 1 ||
      !('createdAt' in revision) ||
      typeof revision.createdAt !== 'string' ||
      Number.isNaN(Date.parse(revision.createdAt)) ||
      !('patchset' in revision) ||
      typeof revision.patchset !== 'string'
    ) {
      throw new Error('Remote history contains an invalid revision')
    }
    return {
      number: revision.number,
      createdAt: revision.createdAt,
      patchset: fromBase64(revision.patchset),
    }
  })
}

function fromBase64(value: string) {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
  } catch {
    throw new Error('Remote history contains invalid patchset data')
  }
}

function parseHead(value: unknown): RemoteHead {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('version' in value) ||
    value.version !== 1 ||
    !('generation' in value) ||
    typeof value.generation !== 'string' ||
    !/^[0-9a-f-]{36}$/i.test(value.generation) ||
    !('revision' in value) ||
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0
  ) {
    throw new Error('Remote head has an unsupported format')
  }
  return { generation: value.generation, revision: value.revision }
}

function revisionRequests(apiUrl: string, head: RemoteHead) {
  return Array.from({ length: head.revision }, (_, index) =>
    fetch(`${apiUrl}/revisions/${head.generation}/${index + 1}`, {
      credentials: 'include',
      cache: 'no-store',
    }),
  )
}

function requiredEtag(response: Response, label: string) {
  const etag = response.headers.get('ETag')
  if (!etag) throw new Error(`${label} did not provide an ETag`)
  return etag
}

function validTimestamp(value: string | null, revision: number) {
  if (!value || Number.isNaN(Date.parse(value))) {
    throw new Error(`Remote revision #${revision} has an invalid timestamp`)
  }
  return new Date(value).toISOString()
}

function bytesEqual(left: Uint8Array, right: Uint8Array) {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  )
}
