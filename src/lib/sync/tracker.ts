import type { Table } from 'dexie'
import { db } from '../../db'
import { DEMO_CARD_IDS, DEMO_ITEM_IDS } from '../demo-data'
import { plainRecord } from '../plain-record'
import {
  SYNC_TABLES,
  type SyncOperation,
  type SyncOutboxRecord,
  type SyncTableName,
} from './types'

type TrackableRecord = {
  id: string
  updatedAt?: number
  serverUpdatedAt?: string
}

const listeners = new Set<() => void>()
let installed = false
let suppressionDepth = 0
const DELETION_JOURNAL_KEY = 'card-canvas:sync-deletions'

interface PendingDeletion {
  table: SyncTableName
  recordId: string
  payload: Record<string, unknown>
  updatedAt: number
}

function storage() {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function readDeletionJournal(): Record<string, PendingDeletion> {
  try {
    const raw = storage()?.getItem(DELETION_JOURNAL_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, PendingDeletion>)
      : {}
  } catch {
    return {}
  }
}

function writeDeletionJournal(journal: Record<string, PendingDeletion>) {
  try {
    const target = storage()
    if (!target) return
    if (Object.keys(journal).length) {
      target.setItem(DELETION_JOURNAL_KEY, JSON.stringify(journal))
    } else {
      target.removeItem(DELETION_JOURNAL_KEY)
    }
  } catch {
    // IndexedDB reconciliation still covers live writes when storage is full.
  }
}

function noteDeletion(
  table: SyncTableName,
  recordId: string,
  payload: Record<string, unknown>,
  updatedAt: number,
) {
  const journal = readDeletionJournal()
  journal[`${table}:${recordId}`] = { table, recordId, payload, updatedAt }
  writeDeletionJournal(journal)
}

function clearDeletion(table: SyncTableName, recordId: string) {
  const journal = readDeletionJournal()
  const key = `${table}:${recordId}`
  if (!(key in journal)) return
  delete journal[key]
  writeDeletionJournal(journal)
}

export function clearSyncDeletionJournal() {
  writeDeletionJournal({})
}

function outboxTable(): Table<SyncOutboxRecord, string> {
  return db.syncOutbox
}

function notifyOutboxChanged() {
  for (const listener of listeners) {
    try {
      listener()
    } catch (error) {
      console.error('[card-canvas] Sync outbox listener failed', error)
    }
  }
}

/**
 * Coalesce every pending mutation for one record into a single outbox row.
 * A newer local edit always supersedes an older queued operation.
 */
async function queueRecord(
  table: SyncTableName,
  recordId: string,
  operation: SyncOperation,
  source: TrackableRecord,
  updatedAt: number,
) {
  const key = `${table}:${recordId}`
  const payload: Record<string, unknown> = {
    ...plainRecord(source),
    updatedAt,
  }
  if (table === 'attachments' && operation === 'delete') {
    payload.dataUrl = ''
  }

  await db.transaction('rw', outboxTable(), async () => {
    const existing = await outboxTable().get(key)
    if (existing && existing.updatedAt > updatedAt) return

    await outboxTable().put({
      key,
      table,
      recordId,
      operation,
      payload,
      updatedAt,
      baseServerUpdatedAt: source.serverUpdatedAt,
      changeId: `change-${crypto.randomUUID()}`,
    })
  })

  notifyOutboxChanged()
}

function tableFor(name: SyncTableName) {
  return db[name] as Table<TrackableRecord, string>
}

async function queueCurrentRecord(
  table: SyncTableName,
  recordId: string,
  updatedAt: number,
) {
  const record = await tableFor(table).get(recordId)
  if (!record) return
  await queueRecord(table, recordId, 'upsert', record, updatedAt)
}

/**
 * Install Dexie write hooks once. Sync-table and remote-pull writes skip these
 * hooks so the local echo of a server response can never enter the outbox.
 */
export function installSyncTracking() {
  if (installed) return
  installed = true

  for (const tableName of SYNC_TABLES) {
    const table = tableFor(tableName)

    table.hook('creating', function (_key, object, transaction) {
      if (suppressionDepth > 0) return
      const updatedAt = Date.now()

      transaction.on('complete', () => {
        void queueCurrentRecord(tableName, object.id, updatedAt).catch(
          (error) => {
            console.error('[card-canvas] Unable to queue created record', error)
          },
        )
      })
    })

    table.hook('updating', function (modifications, key, object, transaction) {
      if (suppressionDepth > 0) return
      const updatedAt = Date.now()

      void modifications
      void key
      transaction.on('complete', () => {
        void queueCurrentRecord(tableName, object.id, updatedAt).catch(
          (error) => {
            console.error('[card-canvas] Unable to queue updated record', error)
          },
        )
      })

      return { updatedAt }
    })

    table.hook('deleting', function (_key, object, transaction) {
      if (suppressionDepth > 0) return
      const snapshot = plainRecord(object)
      const updatedAt = Date.now()
      const minimal: Record<string, unknown> = { ...snapshot }
      delete minimal.content
      delete minimal.tags
      delete minimal.highlights
      delete minimal.dataUrl
      delete minimal.title
      delete minimal.label
      delete minimal.fileName
      noteDeletion(tableName, object.id, minimal, updatedAt)

      transaction.on('complete', () => {
        void queueRecord(tableName, object.id, 'delete', snapshot, updatedAt)
          .then(() => clearDeletion(tableName, object.id))
          .catch((error) => {
            console.error('[card-canvas] Unable to queue deleted record', error)
          })
      })
    })
  }
}

export function subscribeSyncOutbox(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export async function withSyncTrackingSuppressed<T>(
  operation: () => Promise<T>,
): Promise<T> {
  suppressionDepth += 1
  try {
    return await operation()
  } finally {
    suppressionDepth -= 1
  }
}

/** Queue the current local workspace when a user first claims anonymous data. */
export async function queueFullWorkspaceSnapshot() {
  await db.open()
  const now = Date.now()
  const demoCardIds = new Set<string>(DEMO_CARD_IDS)
  const demoItemIds = new Set<string>(DEMO_ITEM_IDS)

  for (const tableName of SYNC_TABLES) {
    const records = (await tableFor(tableName).toArray()).filter((record) => {
      if (tableName === 'cards') return !demoCardIds.has(record.id)
      if (tableName === 'boardItems') {
        return (
          !demoItemIds.has(record.id) &&
          !demoCardIds.has((record as unknown as { cardId: string }).cardId)
        )
      }
      if (tableName === 'connections') {
        const connection = record as unknown as {
          fromCardId: string
          toCardId: string
        }
        return (
          !demoCardIds.has(connection.fromCardId) &&
          !demoCardIds.has(connection.toCardId)
        )
      }
      return true
    })
    await Promise.all(
      records.map((record) =>
        queueRecord(
          tableName,
          record.id,
          'upsert',
          record,
          record.updatedAt ?? now,
        ),
      ),
    )
  }
}

export async function queueRecordForSync(
  table: SyncTableName,
  recordId: string,
) {
  const record = await tableFor(table).get(recordId)
  if (!record) return
  await queueRecord(
    table,
    recordId,
    'upsert',
    record,
    Math.max(record.updatedAt ?? 0, Date.now()),
  )
}

/**
 * Recover records whose durable write completed while the asynchronous
 * post-commit outbox write did not. This runs before every synchronization so
 * a closed tab or rejected follow-up transaction cannot strand local changes.
 */
export async function reconcileOutbox() {
  await db.open()

  for (const tableName of SYNC_TABLES) {
    const records = (await tableFor(tableName).toArray()) as TrackableRecord[]
    const keys = records.map((record) => `${tableName}:${record.id}`)
    const existingEntries = await db.syncOutbox.bulkGet(keys)
    const existingByKey = new Map(
      existingEntries.flatMap((entry) => (entry ? [[entry.key, entry]] : [])),
    )

    for (const record of records) {
      const key = `${tableName}:${record.id}`
      const existing = existingByKey.get(key)
      const localUpdatedAt = record.updatedAt ?? 0
      const serverUpdatedAt = record.serverUpdatedAt
        ? Date.parse(record.serverUpdatedAt)
        : Number.NaN
      const locallyDirty =
        !Number.isFinite(serverUpdatedAt) || localUpdatedAt > serverUpdatedAt

      if (!locallyDirty || (existing && existing.updatedAt >= localUpdatedAt)) {
        continue
      }
      await queueRecord(tableName, record.id, 'upsert', record, localUpdatedAt)
    }
  }

  const deletionJournal = readDeletionJournal()
  for (const [key, pending] of Object.entries(deletionJournal)) {
    if (!SYNC_TABLES.includes(pending.table) || !pending.recordId) {
      delete deletionJournal[key]
      continue
    }
    const existing = await tableFor(pending.table).get(pending.recordId)
    if (!existing) {
      await queueRecord(
        pending.table,
        pending.recordId,
        'delete',
        { ...pending.payload, id: pending.recordId },
        pending.updatedAt,
      )
    }
    delete deletionJournal[key]
  }
  writeDeletionJournal(deletionJournal)
}
