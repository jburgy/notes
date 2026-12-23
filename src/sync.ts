export interface Session {
  email: string
}

export interface RemoteRevision {
  createdAt: string
  patchset: Uint8Array
}

export interface RemoteHead {
  generation: string
  revisionKeys: string[]
}

export interface RemoteSnapshot {
  /** Identifies this exact cloud version. */
  tip: string
  data: Uint8Array
  revisions: RemoteRevision[]
  head?: RemoteHead
  headEtag?: string
  updatedAt?: string
}

export interface Lease {
  acquired: boolean
  expiresAt: string
}

const CHANGED_ELSEWHERE =
  'The database changed on another device; reload before retrying'

export class SyncClient {
  private readonly apiUrl: string

  constructor(apiUrl: string) {
    this.apiUrl = apiUrl.replace(/\/$/, '')
  }

  get loginUrl() {
    return `${this.apiUrl}/auth/start`
  }

  async session() {
    const response = await this.request('/session', {}, [401])
    return response.ok ? ((await response.json()) as Session) : undefined
  }

  async logout() {
    await this.request('/auth/logout', { method: 'POST' })
  }

  async download(): Promise<RemoteSnapshot | undefined> {
    const headResponse = await this.request('/head', {}, [404])
    const database = await this.request('/database', {}, [404])
    if (!database.ok) {
      if (headResponse.ok) {
        throw new Error('Remote head exists without its bootstrap database')
      }
      return undefined
    }
    const data = new Uint8Array(await database.arrayBuffer())
    const updatedAt = database.headers.get('Last-Modified') ?? undefined
    const bootstrapTip = requiredEtag(database)
    if (!headResponse.ok) {
      return { tip: bootstrapTip, data, revisions: [], updatedAt }
    }

    const head = parseHead(await headResponse.json())
    const revisions: RemoteRevision[] = []
    for (let start = 0; start < head.revisionKeys.length; start += 8) {
      const batch = head.revisionKeys.slice(start, start + 8)
      revisions.push(
        ...(await Promise.all(
          batch.map((key) => this.downloadRevision(head.generation, key)),
        )),
      )
    }
    return {
      tip: head.revisionKeys.at(-1) ?? bootstrapTip,
      data,
      revisions,
      head,
      headEtag: requiredEtag(headResponse),
      updatedAt: headResponse.headers.get('Last-Modified') ?? updatedAt,
    }
  }

  private async downloadRevision(
    generation: string,
    key: string,
  ): Promise<RemoteRevision> {
    const response = await this.request(`/revisions/${generation}/${key}`, {
      cache: 'force-cache',
    })
    const createdAt = response.headers.get('X-Notes-Created-At')
    if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
      throw new Error(`Remote revision ${key} has an invalid timestamp`)
    }
    return { createdAt, patchset: new Uint8Array(await response.arrayBuffer()) }
  }

  /** Uploads the newest revision named by `head`, before `head` is published. */
  async uploadRevision(head: RemoteHead, revision: RemoteRevision, clientId: string) {
    // The key is a fresh UUID, so 412 means an earlier attempt already stored it.
    await this.request(
      `/revisions/${head.generation}/${head.revisionKeys.at(-1)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/x-sqlite3-patchset',
          'X-Notes-Client': clientId,
          'X-Notes-Created-At': revision.createdAt,
          'If-None-Match': '*',
        },
        body: revision.patchset as BodyInit,
      },
      [412],
    )
  }

  /** Publishes `head` and returns its new ETag. */
  async uploadHead(head: RemoteHead, etag: string | undefined, clientId: string) {
    const response = await this.request(
      '/head',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Notes-Client': clientId,
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
        },
        body: JSON.stringify({ version: 1, ...head }),
      },
      [412],
    )
    if (response.ok) return requiredEtag(response)

    // Our newest key at the tip means an earlier attempt succeeded unseen.
    const existing = await this.request('/head', {}, [404])
    if (
      existing.ok &&
      parseHead(await existing.json()).revisionKeys.at(-1) === head.revisionKeys.at(-1)
    ) {
      return requiredEtag(existing)
    }
    throw new Error(CHANGED_ELSEWHERE)
  }

  /** Creates the bootstrap database and returns its ETag. */
  async uploadBootstrap(data: Uint8Array, clientId: string) {
    const response = await this.request(
      '/database',
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/x-sqlite3',
          'X-Notes-Client': clientId,
          'If-None-Match': '*',
        },
        body: data as BodyInit,
      },
      [412],
    )
    if (!response.ok) throw new Error(CHANGED_ELSEWHERE)
    return requiredEtag(response)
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

  private async lease(path: string, method: string, clientId: string) {
    const response = await this.request(path, {
      method,
      headers: { 'X-Notes-Client': clientId },
    })
    return (await response.json()) as Lease
  }

  /** Throws on error statuses, except those the caller says it handles. */
  private async request(path: string, init: RequestInit = {}, handled: number[] = []) {
    const response = await fetch(`${this.apiUrl}${path}`, {
      credentials: 'include',
      cache: 'no-store',
      ...init,
    })
    if (!response.ok && !handled.includes(response.status)) {
      throw new Error(
        `${response.status} ${response.statusText}: ${(await response.text()) || 'Request failed'}`,
      )
    }
    return response
  }
}

function parseHead(value: unknown): RemoteHead {
  const head = value as (Partial<RemoteHead> & { version?: unknown }) | null
  if (
    head?.version !== 1 ||
    !isUuid(head.generation) ||
    !Array.isArray(head.revisionKeys) ||
    !head.revisionKeys.every(isUuid) ||
    new Set(head.revisionKeys).size !== head.revisionKeys.length
  ) {
    throw new Error('Remote head has an unsupported format')
  }
  return { generation: head.generation, revisionKeys: head.revisionKeys }
}

function requiredEtag(response: Response) {
  const etag = response.headers.get('ETag')
  if (!etag) throw new Error('Cloud response did not provide an ETag')
  return etag
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  )
}
