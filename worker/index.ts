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

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)
    const cors = corsHeaders(env, request)

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors })
    }

    if (url.pathname === '/auth/start') {
      return startOAuth(env)
    }
    if (url.pathname === '/auth/callback') {
      return completeOAuth(request, env)
    }
    if (url.pathname === '/auth/logout' && request.method === 'POST') {
      if (request.headers.get('Origin') !== env.APP_ORIGIN) {
        return new Response('Forbidden', { status: 403 })
      }
      return withCors(
        new Response(null, {
          status: 204,
          headers: {
            'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None`,
          },
        }),
        cors,
      )
    }

    const email = await authenticatedEmail(request, env)
    if (url.pathname === '/session' && request.method === 'GET') {
      return withCors(
        email
          ? Response.json({ email }, { headers: { 'Cache-Control': 'no-store' } })
          : new Response('Authentication required', { status: 401 }),
        cors,
      )
    }
    if (!email) {
      return withCors(new Response('Authentication required', { status: 401 }), cors)
    }

    if (
      url.pathname === '/lease' ||
      url.pathname === '/lease/renew'
    ) {
      return withCors(await coordinate(request, env), cors)
    }

    if (url.pathname === '/database') {
      if (request.method === 'GET') return downloadDatabase(request, env, cors)
      if (request.method === 'PUT') return withCors(await coordinate(request, env), cors)
    }
    if (url.pathname === '/patchset') {
      if (request.method === 'GET') return downloadPatchset(request, env, cors)
    }
    if (url.pathname === '/head') {
      if (request.method === 'GET') {
        return downloadObject(
          request,
          env,
          cors,
          'notes-head.json',
          'application/json',
          'Head not found',
        )
      }
      if (request.method === 'PUT') return withCors(await coordinate(request, env), cors)
    }
    if (url.pathname === '/history' && request.method === 'GET') {
      return downloadObject(
        request,
        env,
        cors,
        'notes.history.json',
        'application/json',
        'History not found',
      )
    }
    const revision = revisionObject(url.pathname)
    if (revision) {
      if (request.method === 'GET') {
        return downloadObject(
          request,
          env,
          cors,
          revision.key,
          'application/x-sqlite3-patchset',
          'Revision not found',
          true,
          Boolean(revision.attemptKey),
        )
      }
      if (request.method === 'PUT' && revision.attemptKey) {
        return withCors(await coordinate(request, env), cors)
      }
    }

    return withCors(new Response('Not found', { status: 404 }), cors)
  },
} satisfies ExportedHandler<Env>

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
    return oauthFailure(env, 'Google sign-in was cancelled or invalid')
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
  if (!tokenResponse.ok) return oauthFailure(env, 'Google token exchange failed')

  const token = (await tokenResponse.json()) as { access_token?: string }
  if (!token.access_token) return oauthFailure(env, 'Google did not return a token')

  const profileResponse = await fetch(
    'https://openidconnect.googleapis.com/v1/userinfo',
    { headers: { Authorization: `Bearer ${token.access_token}` } },
  )
  if (!profileResponse.ok) return oauthFailure(env, 'Google profile lookup failed')

  const profile = (await profileResponse.json()) as {
    email?: string
    email_verified?: boolean
  }
  const email = profile.email?.toLowerCase()
  if (!profile.email_verified || email !== env.ALLOWED_EMAIL.toLowerCase()) {
    return oauthFailure(env, 'This Google account is not authorized')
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

async function downloadDatabase(request: Request, env: Env, cors: Headers) {
  return downloadObject(
    request,
    env,
    cors,
    'notes.sqlite3',
    'application/x-sqlite3',
    'Database not found',
  )
}

async function downloadPatchset(request: Request, env: Env, cors: Headers) {
  return downloadObject(
    request,
    env,
    cors,
    'notes.patchset',
    'application/x-sqlite3-patchset',
    'Patchset not found',
  )
}

async function downloadObject(
  request: Request,
  env: Env,
  cors: Headers,
  key: string,
  contentType: string,
  notFound: string,
  exposeCreatedAt = false,
  immutable = false,
) {
  const object = await env.NOTES_BUCKET.get(key)
  if (!object) return withCors(new Response(notFound, { status: 404 }), cors)

  const etag = object.httpEtag
  const headers = new Headers(cors)
  headers.set('ETag', etag)
  headers.set('Last-Modified', object.uploaded.toUTCString())
  headers.set('Content-Type', contentType)
  headers.set(
    'Cache-Control',
    immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
  )
  if (exposeCreatedAt) {
    headers.set(
      'X-Notes-Created-At',
      object.customMetadata?.createdAt ?? object.uploaded.toISOString(),
    )
  }

  if (request.headers.get('If-None-Match') === etag) {
    return new Response(null, { status: 304, headers })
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

function corsHeaders(env: Env, request: Request) {
  const origin = request.headers.get('Origin')
  const headers = new Headers()
  if (origin === env.APP_ORIGIN) {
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
  }
  return headers
}

function withCors(response: Response, cors: Headers) {
  const headers = new Headers(response.headers)
  for (const [name, value] of cors) headers.set(name, value)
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

function oauthFailure(env: Env, message: string) {
  const target = new URL(env.APP_ORIGIN)
  target.searchParams.set('auth-error', message)
  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Set-Cookie': `${OAUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
      'Cache-Control': 'no-store',
    },
  })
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

    if (url.pathname === '/database' && request.method === 'PUT') {
      return this.upload(
        request,
        clientId,
        'notes.sqlite3',
        'application/x-sqlite3',
        false,
        true,
      )
    }
    if (url.pathname === '/head' && request.method === 'PUT') {
      return this.upload(
        request,
        clientId,
        'notes-head.json',
        'application/json',
      )
    }
    const revision = revisionObject(url.pathname)
    if (revision?.attemptKey && request.method === 'PUT') {
      return this.upload(
        request,
        clientId,
        revision.key,
        'application/x-sqlite3-patchset',
        true,
      )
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

  private async upload(
    request: Request,
    clientId: string,
    key: string,
    contentType: string,
    immutableRevision = false,
    createOnly = false,
  ) {
    const lease = await this.state.storage.get<LeaseRecord>('lease')
    if (!lease || lease.owner !== clientId || lease.expiresAt <= Date.now()) {
      return new Response('Write lease is no longer held by this client', {
        status: 423,
      })
    }

    if ((immutableRevision || createOnly) && request.headers.has('If-Match')) {
      return new Response(
        immutableRevision
          ? 'Immutable revisions do not support If-Match'
          : 'Bootstrap uploads do not support If-Match',
        {
          status: 400,
        },
      )
    }

    const contentLength = Number(request.headers.get('Content-Length') ?? 0)
    if (contentLength > 32 * 1024 * 1024) {
      return new Response('Database is too large', { status: 413 })
    }
    const data = await request.arrayBuffer()
    if (data.byteLength > 32 * 1024 * 1024) {
      return new Response('Database is too large', { status: 413 })
    }

    const createdAt = immutableRevision
      ? parseCreatedAt(request.headers.get('X-Notes-Created-At'))
      : undefined
    if (immutableRevision && !createdAt) {
      return new Response('Invalid or missing revision creation time', {
        status: 400,
      })
    }

    const conditions = new Headers()
    const etag = request.headers.get('If-Match')
    if (!immutableRevision && !createOnly && etag) {
      conditions.set('If-Match', etag)
    } else {
      conditions.set('If-None-Match', '*')
    }
    const object = await this.env.NOTES_BUCKET.put(key, data, {
      httpMetadata: { contentType },
      ...(createdAt ? { customMetadata: { createdAt } } : {}),
      onlyIf: conditions,
    })
    if (!object) {
      return new Response(
        immutableRevision
          ? 'Immutable revision key already exists'
          : 'Remote database changed; reopen the cloud copy',
        {
          status: 412,
        },
      )
    }
    return new Response(null, {
      status: immutableRevision ? 201 : 204,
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
    owner: lease.owner,
    expiresAt: new Date(lease.expiresAt).toISOString(),
  })
}

function revisionObject(pathname: string) {
  const immutableMatch =
    /^\/revisions\/([0-9a-f-]{36})\/([1-9]\d*)\/([0-9a-f-]{36})$/i.exec(pathname)
  if (immutableMatch) {
    return {
      key: `revisions/${immutableMatch[1]}/${immutableMatch[2]}/${immutableMatch[3]}`,
      attemptKey: immutableMatch[3],
    }
  }

  const legacyMatch = /^\/revisions\/([0-9a-f-]{36})\/([1-9]\d*)$/i.exec(pathname)
  return legacyMatch
    ? { key: `revisions/${legacyMatch[1]}/${legacyMatch[2]}` }
    : undefined
}

function parseCreatedAt(value: string | null) {
  if (!value || Number.isNaN(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}
