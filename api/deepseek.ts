const DEEPSEEK_CHAT_ENDPOINT = 'https://api.deepseek.com/chat/completions'
const MAX_REQUEST_BYTES = 64 * 1024
const UPSTREAM_TIMEOUT_MS = 30_000
const RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_REQUESTS = 30

interface RateBucket {
  count: number
  resetAt: number
}

const rateBuckets = new Map<string, RateBucket>()

class PayloadTooLargeError extends Error {}

function json(status: number, code: string, message: string) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json; charset=utf-8',
    },
  })
}

function rateLimit(request: Request, authorization: string) {
  const forwarded = request.headers.get('x-forwarded-for') ?? 'unknown'
  const address = forwarded.split(',')[0]?.trim() || 'unknown'
  const key = `${address}:${authorization.slice(-24)}`
  const now = Date.now()
  const current = rateBuckets.get(key)
  const bucket =
    current && current.resetAt > now
      ? current
      : { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS }

  if (bucket.count >= RATE_LIMIT_REQUESTS) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    }
  }

  bucket.count += 1
  rateBuckets.set(key, bucket)
  if (rateBuckets.size > 2_000) {
    for (const [entryKey, entry] of rateBuckets) {
      if (entry.resetAt <= now) rateBuckets.delete(entryKey)
    }
  }
  return { allowed: true, retryAfter: 0 }
}

async function readLimitedBody(request: Request) {
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    size += value.byteLength
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel()
      throw new PayloadTooLargeError()
    }
    chunks.push(value)
  }

  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

function superviseResponseBody(
  body: ReadableStream<Uint8Array>,
  release: () => void,
) {
  const reader = body.getReader()
  let released = false
  const finish = () => {
    if (released) return
    released = true
    release()
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        if (value) controller.enqueue(value)
      } catch (cause) {
        finish()
        controller.error(cause)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason)
    },
  })
}

export const config = { runtime: 'edge' }

export default async function handler(request: Request) {
  if (request.method !== 'POST') {
    return json(405, 'method_not_allowed', 'Only POST is supported.')
  }

  const authorization = request.headers.get('authorization') ?? ''
  if (authorization.length > 8192 || !/^Bearer\s+\S+$/i.test(authorization)) {
    return json(401, 'missing_key', 'A bearer API key is required.')
  }

  const limit = rateLimit(request, authorization)
  if (!limit.allowed) {
    const response = json(429, 'rate_limited', 'Too many AI requests.')
    response.headers.set('Retry-After', String(limit.retryAfter))
    return response
  }

  const contentLength = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    return json(413, 'payload_too_large', 'Request body is too large.')
  }

  let body: string
  try {
    body = await readLimitedBody(request)
  } catch (cause) {
    if (cause instanceof PayloadTooLargeError) {
      return json(413, 'payload_too_large', 'Request body is too large.')
    }
    return json(400, 'invalid_body', 'Unable to read request body.')
  }
  if (new TextEncoder().encode(body).byteLength > MAX_REQUEST_BYTES) {
    return json(413, 'payload_too_large', 'Request body is too large.')
  }

  let timedOut = false
  const timeoutController = new AbortController()
  const timeout = setTimeout(() => {
    timedOut = true
    timeoutController.abort()
  }, UPSTREAM_TIMEOUT_MS)
  let bodyTransferred = false

  try {
    const signal = AbortSignal.any([request.signal, timeoutController.signal])
    const upstream = await fetch(DEEPSEEK_CHAT_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
        Accept:
          request.headers.get('accept') === 'text/event-stream'
            ? 'text/event-stream'
            : 'application/json',
      },
      body,
      signal,
    })

    const headers = new Headers({
      'Cache-Control': 'no-store',
      'Content-Type':
        upstream.headers.get('content-type') ??
        'application/json; charset=utf-8',
    })
    const requestId = upstream.headers.get('x-request-id')
    if (requestId) headers.set('X-Request-Id', requestId)

    const responseBody = upstream.body
      ? superviseResponseBody(upstream.body, () => {
          clearTimeout(timeout)
          timeoutController.abort()
        })
      : null
    if (!responseBody) {
      clearTimeout(timeout)
      timeoutController.abort()
    }
    bodyTransferred = true
    return new Response(responseBody, {
      status: upstream.status,
      headers,
    })
  } catch {
    return timedOut
      ? json(504, 'upstream_timeout', 'DeepSeek request timed out.')
      : json(502, 'upstream_unavailable', 'DeepSeek is unreachable.')
  } finally {
    if (!bodyTransferred) clearTimeout(timeout)
  }
}
