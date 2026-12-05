import { beforeEach, describe, expect, it } from 'vitest'
import {
  AI_CONFIG_STORAGE_KEY,
  clearAISecret,
  DEFAULT_AI_CONFIG,
  loadAIConfig,
  normalizeAIConfig,
  prepareAIConfigForEndpoint,
  saveAIConfig,
} from '../src/lib/ai/config'

describe('AI configuration', () => {
  beforeEach(() => localStorage.clear())

  it('normalizes safe defaults and rejects non-http endpoints', () => {
    expect(
      normalizeAIConfig({
        apiKey: '  key-123  ',
        baseUrl: 'javascript:alert(1)',
        enableWormhole: false,
      }),
    ).toEqual({
      apiKey: 'key-123',
      apiKeyEndpoint: '/api/deepseek',
      baseUrl: '/api/deepseek',
      model: 'deepseek-flash',
      enableWormhole: false,
      enableAutoTags: true,
      enableAutoTitle: true,
    })
    expect(normalizeAIConfig(null)).toEqual(DEFAULT_AI_CONFIG)
  })

  it('persists only in localStorage and supports key removal', () => {
    const saved = saveAIConfig({
      ...DEFAULT_AI_CONFIG,
      apiKey: 'local-key',
      baseUrl: 'https://example.com/v1/chat/completions',
    })

    expect(saved.apiKey).toBe('local-key')
    expect(saved.apiKeyEndpoint).toBe('https://example.com/v1/chat/completions')
    expect(loadAIConfig().baseUrl).toBe(
      'https://example.com/v1/chat/completions',
    )
    expect(localStorage.getItem(AI_CONFIG_STORAGE_KEY)).toContain('local-key')

    expect(clearAISecret(saved).apiKey).toBe('')
    expect(loadAIConfig().apiKey).toBe('')
  })

  it('falls back safely when stored JSON is corrupt', () => {
    localStorage.setItem(AI_CONFIG_STORAGE_KEY, '{not-json')
    expect(loadAIConfig()).toEqual(DEFAULT_AI_CONFIG)
  })

  it('migrates the retired default model without overriding custom endpoints', () => {
    expect(
      normalizeAIConfig({
        baseUrl: '/api/deepseek',
        model: 'deepseek-chat',
      }).model,
    ).toBe('deepseek-flash')
    expect(
      normalizeAIConfig({
        baseUrl: 'https://example.com/v1/chat/completions',
        model: 'deepseek-chat',
      }).model,
    ).toBe('deepseek-chat')
  })

  it('binds a stored key to its endpoint and clears it when the endpoint changes', () => {
    const original = saveAIConfig({
      ...DEFAULT_AI_CONFIG,
      apiKey: 'bound-key',
      baseUrl: 'https://first.example/v1/chat/completions',
    })
    expect(loadAIConfig().apiKey).toBe('bound-key')

    const changed = saveAIConfig(
      {
        ...original,
        baseUrl: 'https://second.example/v1/chat/completions',
      },
      undefined,
      original,
    )
    expect(changed.apiKey).toBe('')
    expect(changed.apiKeyEndpoint).toBeUndefined()
  })

  it('clears legacy custom-endpoint keys that have no credential scope', () => {
    localStorage.setItem(
      AI_CONFIG_STORAGE_KEY,
      JSON.stringify({
        apiKey: 'legacy-custom-key',
        baseUrl: 'https://custom.example/v1/chat/completions',
        model: 'custom-model',
      }),
    )

    const loaded = loadAIConfig()
    expect(loaded.apiKey).toBe('')
    expect(loaded.baseUrl).toBe('https://custom.example/v1/chat/completions')
  })

  it('rebinds a changed key when endpoint and key change together', () => {
    const original = saveAIConfig({
      ...DEFAULT_AI_CONFIG,
      apiKey: 'old-key',
      baseUrl: 'https://first.example/v1/chat/completions',
    })
    const changed = saveAIConfig(
      {
        ...original,
        apiKey: 'new-key',
        baseUrl: 'https://second.example/v1/chat/completions',
      },
      undefined,
      original,
    )

    expect(changed.apiKey).toBe('new-key')
    expect(changed.apiKeyEndpoint).toBe(
      'https://second.example/v1/chat/completions',
    )
    expect(loadAIConfig().apiKey).toBe('new-key')
    expect(
      prepareAIConfigForEndpoint(
        {
          ...original,
          apiKey: 'new-key',
          baseUrl: 'https://second.example/v1/chat/completions',
        },
        original,
      ),
    ).toMatchObject({
      apiKey: 'new-key',
      apiKeyEndpoint: 'https://second.example/v1/chat/completions',
    })
    expect(
      prepareAIConfigForEndpoint(
        {
          ...original,
          baseUrl: 'https://second.example/v1/chat/completions',
        },
        original,
        true,
      ),
    ).toMatchObject({
      apiKey: 'old-key',
      apiKeyEndpoint: 'https://second.example/v1/chat/completions',
    })
  })

  it('only permits HTTPS or local HTTP development endpoints', () => {
    expect(
      normalizeAIConfig({
        apiKey: 'key',
        baseUrl: 'http://example.com/v1/chat/completions',
      }).baseUrl,
    ).toBe('/api/deepseek')
    expect(
      normalizeAIConfig({
        apiKey: 'key',
        baseUrl: 'http://localhost:4000/v1/chat/completions',
      }).baseUrl,
    ).toBe('http://localhost:4000/v1/chat/completions')
  })
})
