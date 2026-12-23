interface Env {
  NOTES_BUCKET: R2Bucket
  NOTES_COORDINATOR: DurableObjectNamespace
  APP_ORIGIN: string
  ALLOWED_EMAIL: string
  GOOGLE_CLIENT_ID: string
  GOOGLE_CLIENT_SECRET: string
  OAUTH_CALLBACK_URL: string
  SESSION_SECRET: string
}

const encoder = new TextEncoder()
const SESSION_COOKIE = 'notes_session'
const OAUTH_COOKIE = 'notes_oauth'
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024

export default {
  async fetch(request, env): Promise<Response> {
    return withCors(await route(request, env), request, env)
  },
} satisfies ExportedHandler<Env>

async function route(request: Request, env: Env): Promise<Response> {
  const { pathname } = new URL(request.url)
  const { method } = request

  if (method === 'OPTIONS') return new Response(null)
  if (pathname === '/auth/start') return startOAuth(env)
  if (pathname === '/auth/callback') return completeOAuth(request, env)
  if (pathname === '/auth/logout' && method === 'POST') {
    if (request.headers.get('Origin') !== env.APP_ORIGIN) {
      return new Response('Forbidden', { status: 403 })
    }
    return new Response(null, {
      status: 204,
      headers: {
        'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`,
      },
    })
  }

  const email = await authenticatedEmail(request, env)
  if (!email) return new Response('Authentication required', { status: 401 })

  if (pathname === '/session' && method === 'GET') {
    return Response.json({ email }, { headers: { 'Cache-Control': 'no-store' } })
  }
  if (pathname === '/lease' || pathname === '/lease/renew') {
    return coordinate(request, env)
  }
  const stored = storedObject(pathname)
  if (stored && method === 'GET') return download(env, stored)
  if (stored && method === 'PUT') return coordinate(request, env)
  return new Response('Not found', { status: 404 })
}

async function startOAuth(env: Env) {
  const state = randomBase64Url()
  const verifier = randomBase64Url(48)
  const challenge = base64Url(
    await crypto.subtle.digest('SHA-256', encoder.encode(verifier)),
  )
  const oauthCookie = base64Url(
    encoder.encode(JSON.stringify({ state, verifier })),
  )
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authorization.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: env.OAUTH_CALLBACK_URL,
    response_type: 'code',
    scope: 'openid email',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorization.toString(),
      'Set-Cookie': `${OAUTH_COOKIE}=${oauthCookie}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
      'Cache-Control': 'no-store',
    },
  })
}

async function completeOAuth(request: Request, env: Env) {
  const url = new URL(request.url)
  const oauth = readJsonCookie<{ state: string; verifier: string }>(
    request,
    OAUTH_COOKIE,
  )
  const error = url.searchParams.get('error')
  const state = url.searchParams.get('state')
  const code = url.searchParams.get('code')

  if (
    error ||
    !oauth ||
    !code ||
    !constantTimeEqual(oauth.state, state ?? '')
  ) {
    return oauthFailure('Google sign-in was cancelled or invalid')
  }

  const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: oauth.verifier,
      grant_type: 'authorization_code',
      redirect_uri: env.OAUTH_CALLBACK_URL,
    }),
  })
  if (!tokenResponse.ok) return oauthFailure('Google token exchange failed')

  const token = (await tokenResponse.json()) as { access_token?: string }
  if (!token.access_token) return oauthFailure('Google did not return a token')

  const profileResponse = await fetch(
    'https://openidconnect.googleapis.com/v1/userinfo',
    { headers: { Authorization: `Bearer ${token.access_token}` } },
  )
  if (!profileResponse.ok) return oauthFailure('Google profile lookup failed')

  const profile = (await profileResponse.json()) as {
    email?: string
    email_verified?: boolean
  }
  const email = profile.email?.toLowerCase()
  if (!profile.email_verified || email !== env.ALLOWED_EMAIL.toLowerCase()) {
    return oauthFailure('This Google account is not authorized')
  }

  const session = await createSession(email, env.SESSION_SECRET)
  const appOrigin = JSON.stringify(env.APP_ORIGIN)
  return new Response(
    `<!doctype html>
      <meta charset="utf-8">
      <title>Signed in · Notes</title>
      <p>Signed in. This window will close automatically.</p>
      <script>
        window.opener?.postMessage({ type: 'notes-auth-complete' }, ${appOrigin});
        window.close();
        setTimeout(() => location.replace(${appOrigin}), 1500);
      </script>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `${SESSION_COOKIE}=${session}; Path=/; Max-Age=604800; HttpOnly; Secure; SameSite=None`,
      },
    },
  )
}

async function download(env: Env, stored: StoredObject) {
  const object = await env.NOTES_BUCKET.get(stored.key)
  if (!object) return new Response('Not found', { status: 404 })

  const headers = new Headers({
    ETag: object.httpEtag,
    'Last-Modified': object.uploaded.toUTCString(),
    'Content-Type': stored.contentType,
    'Cache-Control': stored.isRevision
      ? 'private, max-age=31536000, immutable'
      : 'private, no-cache',
  })
  if (stored.isRevision) {
    headers.set(
      'X-Notes-Created-At',
      object.customMetadata?.createdAt ?? object.uploaded.toISOString(),
    )
  }
  return new Response(object.body, { headers })
}

function coordinate(request: Request, env: Env) {
  const id = env.NOTES_COORDINATOR.idFromName('notes')
  return env.NOTES_COORDINATOR.get(id).fetch(request)
}

async function authenticatedEmail(request: Request, env: Env) {
  const token = readCookie(request, SESSION_COOKIE)
  if (!token) return undefined
  const [payloadPart, signaturePart] = token.split('.')
  if (!payloadPart || !signaturePart) return undefined

  const signature = fromBase64Url(signaturePart)
  const valid = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(env.SESSION_SECRET),
    signature,
    encoder.encode(payloadPart),
  )
  if (!valid) return undefined

  try {
    const payload = JSON.parse(
      new TextDecoder().decode(fromBase64Url(payloadPart)),
    ) as { email?: string; expires?: number }
    if (
      !payload.email ||
      payload.email !== env.ALLOWED_EMAIL.toLowerCase() ||
      !payload.expires ||
      payload.expires <= Date.now()
    ) {
      return undefined
    }
    return payload.email
  } catch {
    return undefined
  }
}

async function createSession(email: string, secret: string) {
  const payload = base64Url(
    encoder.encode(JSON.stringify({ email, expires: Date.now() + 7 * 86_400_000 })),
  )
  const signature = await crypto.subtle.sign(
    'HMAC',
    await hmacKey(secret),
    encoder.encode(payload),
  )
  return `${payload}.${base64Url(signature)}`
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  )
}

function withCors(response: Response, request: Request, env: Env) {
  if (request.headers.get('Origin') !== env.APP_ORIGIN) return response
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', env.APP_ORIGIN)
  headers.set('Access-Control-Allow-Credentials', 'true')
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, If-Match, If-None-Match, X-Notes-Client, X-Notes-Created-At',
  )
  headers.set('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS')
  headers.set(
    'Access-Control-Expose-Headers',
    'ETag, Last-Modified, X-Notes-Created-At',
  )
  headers.set('Vary', 'Origin')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function readCookie(request: Request, name: string) {
  const cookies = request.headers.get('Cookie')?.split(';') ?? []
  const prefix = `${name}=`
  return cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix))?.slice(prefix.length)
}

function readJsonCookie<T>(request: Request, name: string) {
  const cookie = readCookie(request, name)
  if (!cookie) return undefined
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64Url(cookie))) as T
  } catch {
    return undefined
  }
}

function oauthFailure(message: string) {
  return new Response(
    `<!doctype html>
      <meta charset="utf-8">
      <title>Sign-in failed · Notes</title>
      <p>${message}. Close this window and try again.</p>`,
    {
      status: 403,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `${OAUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      },
    },
  )
}

function randomBase64Url(length = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(length))
  return base64Url(bytes)
}

function base64Url(data: ArrayBuffer | Uint8Array) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function fromBase64Url(value: string) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/').padEnd(
    Math.ceil(value.length / 4) * 4,
    '=',
  )
  const binary = atob(padded)
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

function constantTimeEqual(left: string, right: string) {
  const length = Math.max(left.length, right.length)
  let difference = left.length ^ right.length
  for (let index = 0; index < length; index += 1) {
    difference |=
      (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0)
  }
  return difference === 0
}

interface LeaseRecord {
  owner: string
  expiresAt: number
}

export class NotesCoordinator {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly state: DurableObjectState
  private readonly env: Env

  constructor(state: DurableObjectState, env: Env) {
    this.state = state
    this.env = env
  }

  fetch(request: Request) {
    return this.enqueue(() => this.handle(request))
  }

  private async handle(request: Request) {
    const url = new URL(request.url)
    const clientId = request.headers.get('X-Notes-Client')
    if (!clientId) return new Response('Missing client identity', { status: 400 })

    const stored = storedObject(url.pathname)
    if (stored && request.method === 'PUT') {
      return this.upload(request, clientId, stored)
    }
    if (url.pathname === '/lease' && request.method === 'POST') {
      return this.acquire(clientId)
    }
    if (url.pathname === '/lease/renew' && request.method === 'POST') {
      return this.renew(clientId)
    }
    if (url.pathname === '/lease' && request.method === 'DELETE') {
      return this.release(clientId)
    }
    return new Response('Not found', { status: 404 })
  }

  private async acquire(clientId: string) {
    const lease = await this.state.storage.get<LeaseRecord>('lease')
    const now = Date.now()
    if (!lease || lease.expiresAt <= now || lease.owner === clientId) {
      const next = {
        owner: clientId,
        expiresAt: now + 10 * 60_000,
      }
      await this.state.storage.put('lease', next)
      return leaseJson(next, true)
    }
    return leaseJson(lease, false)
  }

  private async renew(clientId: string) {
    const lease = await this.state.storage.get<LeaseRecord>('lease')
    if (!lease || lease.owner !== clientId || lease.expiresAt <= Date.now()) {
      return new Response('Write lease is no longer held by this client', {
        status: 409,
      })
    }
    const next = { ...lease, expiresAt: Date.now() + 10 * 60_000 }
    await this.state.storage.put('lease', next)
    return leaseJson(next, true)
  }

  private async release(clientId: string) {
    const lease = await this.state.storage.get<LeaseRecord>('lease')
    if (lease?.owner === clientId) await this.state.storage.delete('lease')
    return leaseJson(
      { owner: clientId, expiresAt: Date.now() },
      false,
    )
  }

  private async upload(request: Request, clientId: string, stored: StoredObject) {
    const lease = await this.state.storage.get<LeaseRecord>('lease')
    if (!lease || lease.owner !== clientId || lease.expiresAt <= Date.now()) {
      return new Response('Write lease is no longer held by this client', {
        status: 423,
      })
    }

    const etag = request.headers.get('If-Match')
    if (stored.createOnly && etag !== null) {
      return new Response('Create-only uploads do not support If-Match', {
        status: 400,
      })
    }
    const createdAt = parseCreatedAt(request.headers.get('X-Notes-Created-At'))
    if (stored.isRevision && !createdAt) {
      return new Response('Invalid or missing revision creation time', {
        status: 400,
      })
    }

    const contentLength = Number(request.headers.get('Content-Length') ?? 0)
    if (contentLength > MAX_UPLOAD_BYTES) {
      return new Response('Upload is too large', { status: 413 })
    }
    const data = await request.arrayBuffer()
    if (data.byteLength > MAX_UPLOAD_BYTES) {
      return new Response('Upload is too large', { status: 413 })
    }

    const object = await this.env.NOTES_BUCKET.put(stored.key, data, {
      httpMetadata: { contentType: stored.contentType },
      ...(stored.isRevision && createdAt ? { customMetadata: { createdAt } } : {}),
      onlyIf: new Headers(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }),
    })
    if (!object) {
      return new Response('Remote object changed; reopen the cloud copy', {
        status: 412,
      })
    }
    return new Response(null, {
      status: stored.isRevision ? 201 : 204,
      headers: { ETag: object.httpEtag },
    })
  }

  private enqueue<T>(task: () => Promise<T>) {
    const result = this.tail.then(task, task)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

function leaseJson(lease: LeaseRecord, acquired: boolean) {
  return Response.json({
    acquired,
    expiresAt: new Date(lease.expiresAt).toISOString(),
  })
}

interface StoredObject {
  key: string
  contentType: string
  createOnly: boolean
  isRevision: boolean
}

function storedObject(pathname: string): StoredObject | undefined {
  if (pathname === '/database') {
    return {
      key: 'notes.sqlite3',
      contentType: 'application/x-sqlite3',
      createOnly: true,
      isRevision: false,
    }
  }
  if (pathname === '/head') {
    return {
      key: 'notes-head.json',
      contentType: 'application/json',
      createOnly: false,
      isRevision: false,
    }
  }
  if (/^\/revisions\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/i.test(pathname)) {
    return {
      key: pathname.slice(1),
      contentType: 'application/x-sqlite3-patchset',
      createOnly: true,
      isRevision: true,
    }
  }
  return undefined
}

function parseCreatedAt(value: string | null) {
  if (!value || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}
