export const SYNC_TABLES = [
  'boards',
  'boardZones',
  'cards',
  'attachments',
  'boardItems',
  'connections',
] as const

export type SyncTableName = (typeof SYNC_TABLES)[number]
export type SyncOperation = 'upsert' | 'delete'

export interface SyncOutboxRecord {
  key: string
  table: SyncTableName
  recordId: string
  operation: SyncOperation
  payload: Record<string, unknown>
  updatedAt: number
  baseServerUpdatedAt?: string
  changeId?: string
}

export interface SyncMetaRecord {
  key: string
  value: string | number | boolean | null
}

export interface PullCursor {
  updatedAt: string
  id: string
}

export interface SyncConflict {
  key: string
  table: SyncTableName
  recordId: string
  local: SyncOutboxRecord
  remote: Record<string, unknown> | null
  detectedAt: number
}

export const SYNC_META_KEYS = {
  ownerId: 'owner-id',
  pullCursor: 'pull-cursor',
  fullPullAt: 'full-pull-at',
} as const

export function tablePullCursorKey(table: SyncTableName) {
  return `${SYNC_META_KEYS.pullCursor}:${table}`
}

export function tableFullPullKey(table: SyncTableName) {
  return `${SYNC_META_KEYS.fullPullAt}:${table}`
}
