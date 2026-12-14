export interface Session {
  email: string
}

type RemoteSnapshot =
  | { status: 'ok'; data: Uint8Array; etag: string; updatedAt?: string }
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
    const response = await fetch(`${this.apiUrl}/database`, {
      credentials: 'include',
      headers: etag ? { 'If-None-Match': etag } : undefined,
      cache: 'no-store',
    })
    if (response.status === 304) {
      return { status: 'not-modified', etag: response.headers.get('ETag') ?? undefined }
    }
    if (response.status === 404) return { status: 'missing' }
    if (!response.ok) throw await responseError(response)

    const remoteEtag = response.headers.get('ETag')
    if (!remoteEtag) throw new Error('Remote database did not provide an ETag')
    return {
      status: 'ok',
      data: new Uint8Array(await response.arrayBuffer()),
      etag: remoteEtag,
      updatedAt: response.headers.get('Last-Modified') ?? undefined,
    }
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
