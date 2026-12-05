import { afterEach, describe, expect, it, vi } from 'vitest'
import handler from '../api/deepseek'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('production DeepSeek proxy', () => {
  it('rejects unsupported methods and missing credentials', async () => {
    const getResponse = await handler(
      new Request('https://card-canvas.test/api/deepseek'),
    )
    expect(getResponse.status).toBe(405)

    const unauthorized = await handler(
      new Request('https://card-canvas.test/api/deepseek', {
        method: 'POST',
        body: '{}',
      }),
    )
    expect(unauthorized.status).toBe(401)
  })

  it('forwards only to the fixed DeepSeek endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"choices":[]}', {
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'request-1',
        },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const response = await handler(
      new Request('https://card-canvas.test/api/deepseek', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer local-test-key',
          'Content-Type': 'application/json',
        },
        body: '{"model":"deepseek-flash"}',
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-request-id')).toBe('request-1')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.deepseek.com/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer local-test-key',
        }),
        signal: expect.any(AbortSignal),
      }),
    )
  })

  it('rejects oversized payloads before forwarding them', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const response = await handler(
      new Request('https://card-canvas.test/api/deepseek', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer oversized-test-key',
          'Content-Type': 'application/json',
        },
        body: 'x'.repeat(70_000),
      }),
    )

    expect(response.status).toBe(413)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('aborts an upstream request when the application timeout expires', async () => {
    vi.useFakeTimers()
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const pending = handler(
      new Request('https://card-canvas.test/api/deepseek', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer timeout-test-key',
          'Content-Type': 'application/json',
        },
        body: '{}',
      }),
    )
    await vi.advanceTimersByTimeAsync(30_001)
    const response = await pending

    expect(response.status).toBe(504)
  })

  it('keeps the timeout active until a streaming response finishes', async () => {
    vi.useFakeTimers()
    let upstreamSignal: AbortSignal | undefined
    let streamController: ReadableStreamDefaultController<Uint8Array> | null =
      null
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        upstreamSignal = init.signal ?? undefined
        upstreamSignal?.addEventListener(
          'abort',
          () =>
            streamController?.error(new DOMException('Aborted', 'AbortError')),
          { once: true },
        )
        return Promise.resolve(
          new Response(stream, {
            headers: { 'content-type': 'text/event-stream' },
          }),
        )
      }),
    )

    const response = await handler(
      new Request('https://card-canvas.test/api/deepseek', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer streaming-timeout-key',
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: '{}',
      }),
    )
    expect(response.status).toBe(200)
    expect(response.body).not.toBeNull()

    const read = response
      .body!.getReader()
      .read()
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    await vi.advanceTimersByTimeAsync(30_001)

    expect(upstreamSignal?.aborted).toBe(true)
    await expect(read).resolves.toMatchObject({ ok: false })
  })
})
