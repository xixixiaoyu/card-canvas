export interface AIConfig {
  apiKey: string
  /** Endpoint that the locally stored key was explicitly authorized for. */
  apiKeyEndpoint?: string
  baseUrl: string
  model: string
  enableWormhole: boolean
  enableAutoTags: boolean
  enableAutoTitle: boolean
}

export interface AIMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export type AIErrorCode =
  | 'missing_key'
  | 'unauthorized'
  | 'insufficient_balance'
  | 'rate_limited'
  | 'network'
  | 'timeout'
  | 'aborted'
  | 'truncated'
  | 'invalid_response'
  | 'server'

export interface AIChatOptions {
  stream?: boolean
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  signal?: AbortSignal
  onToken?: (token: string) => void
}
