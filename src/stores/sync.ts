import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js'
import { db } from '../db'
import { softDeleteUnreferencedCards } from '../lib/board-cleanup'
import { removeLegacyDemoData, removeRemoteDemoData } from '../lib/demo-cleanup'
import { plainRecord } from '../lib/plain-record'
import {
  getSupabaseClient,
  isSupabaseConfigured,
  syncClientId,
} from '../lib/supabase'
import { broadcastWorkspaceChange } from '../lib/tab-sync'
import { clearViewport } from '../lib/view-state'
import {
  isRemoteTombstone,
  latestRemoteServerCursor,
  localRecordToRemote,
  outboxKey,
  parsePullCursor,
  pullCursorFilter,
  pullCursorWithOverlap,
  remoteRecordToLocal,
  remoteTableName,
  remoteUpdatedAt,
  shouldAcceptRemoteRevision,
  type RemoteRow,
} from '../lib/sync/mapping'
import { boardItemPayloadMatchesRemote } from '../lib/sync/conflicts'
import {
  queueFullWorkspaceSnapshot,
  queueRecordForSync,
  reconcileOutbox,
  clearSyncDeletionJournal,
  subscribeSyncOutbox,
  withSyncTrackingSuppressed,
} from '../lib/sync/tracker'
import {
  SYNC_META_KEYS,
  SYNC_TABLES,
  tablePullCursorKey,
  tableFullPullKey,
  type PullCursor,
  type SyncConflict,
  type SyncMetaRecord,
  type SyncOutboxRecord,
  type SyncTableName,
} from '../lib/sync/types'
import { isPristineLocalWorkspace } from '../lib/sync/workspace-claim'
import type { Card } from '../types'
import { useBoardStore } from './board'
import { useToastStore } from './toast'
import {
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  useWorkspaceStore,
} from './workspace'

export type SyncPhase =
  'disabled' | 'idle' | 'syncing' | 'synced' | 'offline' | 'error' | 'locked'

const PUSH_DEBOUNCE_MS = 500
const SYNC_RETRY_MS = 30_000
const HEARTBEAT_MS = 60_000
const PULL_PAGE_SIZE = 500
const PULL_OVERLAP_MS = 5 * 60_000
const FULL_RECONCILE_MS = 24 * 60 * 60_000

function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause)
}

function isMissingRemoteTable(errorLike: unknown) {
  if (!errorLike || typeof errorLike !== 'object') return false
  const error = errorLike as { code?: unknown; message?: unknown }
  return (
    error.code === 'PGRST205' ||
    (typeof error.message === 'string' &&
      /relation .* does not exist|could not find the table/i.test(
        error.message,
      ))
  )
}

function isMissingRemoteColumn(errorLike: unknown, column: string) {
  if (!errorLike || typeof errorLike !== 'object') return false
  const error = errorLike as { code?: unknown; message?: unknown }
  return (
    (error.code === 'PGRST204' || error.code === '42703') &&
    typeof error.message === 'string' &&
    error.message.toLowerCase().includes(column.toLowerCase())
  )
}

export const useSyncStore = defineStore('sync', () => {
  const toast = useToastStore()
  const phase = ref<SyncPhase>('idle')
  const pendingCount = ref(0)
  const lastSyncedAt = ref<number | null>(null)
  const error = ref<string | null>(null)
  const conflicts = ref<SyncConflict[]>([])
  const ownerId = ref<string | null>(null)
  const attachmentCloudMissing = ref(false)
  const zoneCloudMissing = ref(false)

  let activeUserId: string | null = null
  let running: Promise<void> | null = null
  let generation = 0
  let rerunRequested = false
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let unsubscribeOutbox: (() => void) | null = null
  let channel: RealtimeChannel | null = null
  let realtimeClient: SupabaseClient | null = null
  let visibilityAttached = false
  let onlineAttached = false
  let pendingRemoteDemoCleanupUserId: string | null = null
  let attachmentWarningShown = false
  let zoneWarningShown = false
  let zoneTableMissing = false
  let zoneMembershipColumnMissing = false

  const isActive = computed(() => Boolean(activeUserId))
  const isBusy = computed(() => phase.value === 'syncing')
  const label = computed(() => {
    if (phase.value === 'disabled') return '仅本地'
    if (phase.value === 'locked') return '账号不匹配'
    if (phase.value === 'syncing') return '同步中'
    if (phase.value === 'synced') return '已同步'
    if (phase.value === 'offline') return '离线，待同步'
    if (phase.value === 'error') return '等待重试'
    return '尚未同步'
  })

  async function readMeta(key: string) {
    const entry = await db.syncMeta.get(key)
    return entry?.value ?? null
  }

  async function writeMeta(key: string, value: SyncMetaRecord['value']) {
    await db.syncMeta.put({ key, value })
  }

  async function refreshPendingCount() {
    pendingCount.value = await db.syncOutbox.count()
  }

  async function refreshConflicts() {
    conflicts.value = await db.syncConflicts
      .orderBy('detectedAt')
      .reverse()
      .toArray()
  }

  function markAttachmentCloudMissing(showWarning = true) {
    attachmentCloudMissing.value = true
    if (!showWarning || attachmentWarningShown) return
    attachmentWarningShown = true
    toast.push(
      '图片已保存在本机；Supabase 附件表尚未安装，跨设备图片同步暂未启用。',
      { tone: 'info', timeout: 7000 },
    )
  }

  function markAttachmentCloudReady() {
    attachmentCloudMissing.value = false
    attachmentWarningShown = false
  }

  function markZoneCloudMissing(showWarning = true) {
    zoneTableMissing = true
    refreshZoneCloudMissing(showWarning)
  }

  function markZoneMembershipMissing(showWarning = true) {
    zoneMembershipColumnMissing = true
    refreshZoneCloudMissing(showWarning)
  }

  function refreshZoneCloudMissing(showWarning = true) {
    zoneCloudMissing.value = true
    if (!showWarning || zoneWarningShown) return
    zoneWarningShown = true
    toast.push(
      '区域已保存在本机；Supabase 区域表尚未安装，跨设备区域同步暂未启用。请执行最新 schema.sql。',
      { tone: 'info', timeout: 8000 },
    )
  }

  function markZoneCloudReady() {
    zoneTableMissing = false
    refreshZoneCloudState()
  }

  function markZoneMembershipReady() {
    zoneMembershipColumnMissing = false
    refreshZoneCloudState()
  }

  function refreshZoneCloudState() {
    zoneCloudMissing.value = zoneTableMissing || zoneMembershipColumnMissing
    if (!zoneCloudMissing.value) zoneWarningShown = false
  }

  async function queueZonedBoardItemsForSync() {
    const zonedItems = (await db.boardItems.toArray()).filter((item) =>
      Boolean(item.zoneId),
    )
    for (const item of zonedItems) {
      await queueRecordForSync('boardItems', item.id)
    }
  }

  async function probeZoneCloudSchema(
    supabase: SupabaseClient,
    userId: string,
  ) {
    for (const [table, column] of [
      ['board_zones', 'id'],
      ['board_items', 'zone_id'],
    ] as const) {
      const { error } = await supabase
        .from(table)
        .select(column)
        .eq('user_id', userId)
        .limit(1)
      if (error) return false
    }
    return true
  }

  async function clearLocalWorkspace() {
    await withSyncTrackingSuppressed(async () => {
      await db.transaction(
        'rw',
        [
          db.boards,
          db.boardZones,
          db.cards,
          db.attachments,
          db.boardItems,
          db.connections,
          db.syncOutbox,
          db.cardVersions,
          db.syncMeta,
          db.syncConflicts,
        ],
        async () => {
          await Promise.all([
            db.boards.clear(),
            db.boardZones.clear(),
            db.cards.clear(),
            db.attachments.clear(),
            db.boardItems.clear(),
            db.connections.clear(),
            db.syncOutbox.clear(),
            db.cardVersions.clear(),
            db.syncMeta.clear(),
            db.syncConflicts.clear(),
          ])
        },
      )
    })
    ownerId.value = null
    clearSyncDeletionJournal()
    pendingCount.value = 0
    conflicts.value = []
    lastSyncedAt.value = null
  }

  async function clearPristineLocalWorkspace() {
    await clearLocalWorkspace()
    broadcastWorkspaceChange('all')
  }

  async function probeOwner() {
    await db.open()
    const stored = await readMeta(SYNC_META_KEYS.ownerId)
    ownerId.value = typeof stored === 'string' ? stored : null
    return ownerId.value
  }

  async function clearPullCursors() {
    await db.syncMeta.bulkDelete(
      SYNC_TABLES.flatMap((table) => [
        tablePullCursorKey(table),
        tableFullPullKey(table),
      ]),
    )
  }

  async function hasPristineLocalWorkspace() {
    const [boards, boardZones, cards, attachments, boardItems, connections] =
      await Promise.all([
        db.boards.toArray(),
        db.boardZones.toArray(),
        db.cards.toArray(),
        db.attachments.toArray(),
        db.boardItems.toArray(),
        db.connections.toArray(),
      ])

    return isPristineLocalWorkspace(
      { boards, boardZones, cards, attachments, boardItems, connections },
      { id: DEFAULT_BOARD_ID, name: DEFAULT_BOARD_NAME },
    )
  }

  function clearPushTimer() {
    if (pushTimer !== null) {
      clearTimeout(pushTimer)
      pushTimer = null
    }
  }

  function clearRetryTimer() {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  function hasActiveOwnership() {
    if (!activeUserId) return false
    if (!ownerId.value || ownerId.value !== activeUserId) {
      phase.value = 'locked'
      error.value = '本机数据已绑定另一个云端账号，为避免数据混用已暂停同步。'
      return false
    }
    return phase.value !== 'locked'
  }

  function scheduleSync(delay = PUSH_DEBOUNCE_MS) {
    if (!activeUserId || !isSupabaseConfigured || !hasActiveOwnership()) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      phase.value = 'offline'
      return
    }

    clearPushTimer()
    pushTimer = setTimeout(() => {
      pushTimer = null
      void synchronize()
    }, delay)
  }

  async function removePushedEntries(entries: SyncOutboxRecord[]) {
    await db.transaction('rw', db.syncOutbox, async () => {
      for (const entry of entries) {
        const current = await db.syncOutbox.get(entry.key)
        const unchanged = current?.changeId
          ? current.changeId === entry.changeId
          : current?.updatedAt === entry.updatedAt
        if (unchanged) {
          await db.syncOutbox.delete(entry.key)
        }
      }
    })
  }

  async function acknowledgeServerRevisions(
    table: SyncTableName,
    entries: SyncOutboxRecord[],
    rows: RemoteRow[],
  ) {
    if (!rows.length) return
    const rowsById = new Map(
      rows.flatMap((row) =>
        typeof row.id === 'string' ? [[row.id, row] as const] : [],
      ),
    )

    await withSyncTrackingSuppressed(async () => {
      await db.transaction(
        'rw',
        [
          db.boards,
          db.boardZones,
          db.cards,
          db.attachments,
          db.boardItems,
          db.connections,
          db.syncOutbox,
          db.cardVersions,
        ],
        async () => {
          for (const entry of entries) {
            const remote = rowsById.get(entry.recordId)
            if (!remote) continue
            const current = await db.syncOutbox.get(entry.key)
            const unchanged = current?.changeId
              ? current.changeId === entry.changeId
              : current?.updatedAt === entry.updatedAt
            if (!unchanged) continue
            const updatedAt = remoteUpdatedAt(remote)
            if (!updatedAt) continue
            const serverUpdatedAt =
              typeof remote.server_updated_at === 'string'
                ? remote.server_updated_at
                : undefined

            if (table === 'boards') {
              const local = await db.boards.get(entry.recordId)
              if (local) {
                await db.boards.put({ ...local, updatedAt, serverUpdatedAt })
              }
            } else if (table === 'boardZones') {
              const local = await db.boardZones.get(entry.recordId)
              if (local) {
                await db.boardZones.put({
                  ...local,
                  updatedAt,
                  serverUpdatedAt,
                })
              }
            } else if (table === 'cards') {
              const local = await db.cards.get(entry.recordId)
              if (local) {
                await db.cards.put({ ...local, updatedAt, serverUpdatedAt })
              }
            } else if (table === 'attachments') {
              const local = await db.attachments.get(entry.recordId)
              if (local) {
                await db.attachments.put({
                  ...local,
                  updatedAt,
                  serverUpdatedAt,
                })
              }
            } else if (table === 'boardItems') {
              const local = await db.boardItems.get(entry.recordId)
              if (local) {
                await db.boardItems.put({
                  ...local,
                  updatedAt,
                  serverUpdatedAt,
                })
              }
            } else {
              const local = await db.connections.get(entry.recordId)
              if (local) {
                await db.connections.put({
                  ...local,
                  updatedAt,
                  serverUpdatedAt,
                })
              }
            }
          }
        },
      )
    })
  }

  function isTombstoneEntry(entry: SyncOutboxRecord) {
    return entry.operation === 'delete' || entry.payload.isDeleted === true
  }

  async function fetchRemoteRow(
    supabase: SupabaseClient,
    table: SyncTableName,
    userId: string,
    recordId: string,
  ) {
    const { data, error } = await supabase
      .from(remoteTableName(table))
      .select('*')
      .eq('user_id', userId)
      .eq('id', recordId)
      .limit(1)
    if (error) throw new Error(error.message)
    return (data?.[0] as RemoteRow | undefined) ?? null
  }

  async function recordConflict(
    entry: SyncOutboxRecord,
    remote: RemoteRow | null,
  ) {
    await db.syncConflicts.put({
      key: entry.key,
      table: entry.table,
      recordId: entry.recordId,
      local: plainRecord(entry),
      remote: remote ? plainRecord(remote) : null,
      detectedAt: Date.now(),
    })
    await refreshConflicts()
  }

  async function adoptRemoteEntry(
    table: SyncTableName,
    remote: RemoteRow,
    key: string,
  ) {
    await applyRemoteRows(table, [remote], { force: true })
    await db.syncOutbox.delete(key)
    await db.syncConflicts.delete(key)
  }

  async function repairRedundantBoardItemConflicts(
    supabase: SupabaseClient,
    userId: string,
  ) {
    const stored = await db.syncConflicts
      .where('table')
      .equals('boardItems')
      .toArray()
    if (!stored.length) return false

    let repaired = 0
    for (const conflict of stored) {
      const [remote, current] = await Promise.all([
        fetchRemoteRow(supabase, 'boardItems', userId, conflict.recordId),
        db.syncOutbox.get(conflict.key),
      ])
      const entry = current ?? conflict.local
      if (!remote || !boardItemPayloadMatchesRemote(entry, remote)) continue
      await adoptRemoteEntry('boardItems', remote, conflict.key)
      repaired += 1
    }

    if (repaired) {
      await refreshConflicts()
      await refreshPendingCount()
      broadcastWorkspaceChange('all')
    }
    return repaired > 0
  }

  async function writeRemoteEntry(
    supabase: SupabaseClient,
    userId: string,
    entry: SyncOutboxRecord,
    omitZone = false,
  ) {
    const row = localRecordToRemote(entry, userId, syncClientId)
    if (omitZone && entry.table === 'boardItems') {
      delete (row as Record<string, unknown>).zone_id
    }

    const table = supabase.from(remoteTableName(entry.table)) as any
    if (entry.baseServerUpdatedAt) {
      return table
        .update(row)
        .eq('user_id', userId)
        .eq('id', entry.recordId)
        .eq('server_updated_at', entry.baseServerUpdatedAt)
        .select('*')
    }
    if (entry.operation === 'delete' || entry.payload.isDeleted === true) {
      return table.upsert(row, { onConflict: 'user_id,id' }).select('*')
    }
    return table.insert(row).select('*')
  }

  async function pushEntry(
    supabase: SupabaseClient,
    userId: string,
    entry: SyncOutboxRecord,
  ) {
    if (!entry.baseServerUpdatedAt) {
      let remote: RemoteRow | null = null
      try {
        remote = await fetchRemoteRow(
          supabase,
          entry.table,
          userId,
          entry.recordId,
        )
      } catch {
        // A failed preflight read must not block a tombstone or a new insert.
      }
      if (!remote && entry.operation === 'delete') {
        await removePushedEntries([entry])
        return { skipped: false, usedZoneMembershipFallback: false }
      }
      const localTombstone =
        entry.operation === 'delete' || entry.payload.isDeleted === true
      if (remote && localTombstone && remote.is_deleted === true) {
        if (entry.operation === 'delete') {
          await removePushedEntries([entry])
        } else {
          await adoptRemoteEntry(entry.table, remote, entry.key)
        }
        return { skipped: false, usedZoneMembershipFallback: false }
      }
      if (remote) {
        if (
          entry.table === 'boardItems' &&
          boardItemPayloadMatchesRemote(entry, remote)
        ) {
          await adoptRemoteEntry(entry.table, remote, entry.key)
          return { skipped: false, usedZoneMembershipFallback: false }
        }
        await recordConflict(entry, remote)
        throw new Error(
          '检测到跨设备同步冲突。本机修改已保留，请在云端账号菜单中处理。',
        )
      }
    }

    let result = await writeRemoteEntry(supabase, userId, entry)
    let usedZoneMembershipFallback = false

    if (
      result.error &&
      entry.table === 'boardItems' &&
      isMissingRemoteColumn(result.error, 'zone_id')
    ) {
      console.warn(
        '[card-canvas] board_items.zone_id is not installed; syncing positions without zone membership',
      )
      markZoneMembershipMissing()
      usedZoneMembershipFallback = true
      result = await writeRemoteEntry(supabase, userId, entry, true)
    }

    if (result.error) {
      if (entry.table === 'attachments' && isMissingRemoteTable(result.error)) {
        markAttachmentCloudMissing()
        return { skipped: true, usedZoneMembershipFallback }
      }
      if (entry.table === 'boardZones' && isMissingRemoteTable(result.error)) {
        markZoneCloudMissing()
        return { skipped: true, usedZoneMembershipFallback }
      }
      if (
        entry.table === 'cards' &&
        isMissingRemoteColumn(result.error, 'purged')
      ) {
        throw new Error(
          'Supabase cards.purged 尚未安装，永久删除标记仍保存在本机。请执行最新 schema.sql。',
        )
      }
      if (result.error.code !== '23505') {
        throw new Error(result.error.message)
      }
    }

    const pushedRows = (result.data ?? []) as RemoteRow[]
    if (pushedRows.length) {
      await acknowledgeServerRevisions(entry.table, [entry], pushedRows)
      await removePushedEntries([entry])
      await db.syncConflicts.delete(entry.key)
      if (entry.table === 'attachments') markAttachmentCloudReady()
      if (entry.table === 'boardZones') markZoneCloudReady()
      if (entry.table === 'boardItems' && !usedZoneMembershipFallback) {
        markZoneMembershipReady()
      }
      return { skipped: false, usedZoneMembershipFallback }
    }

    const remote = await fetchRemoteRow(
      supabase,
      entry.table,
      userId,
      entry.recordId,
    )
    if (!remote && entry.operation === 'delete') {
      await removePushedEntries([entry])
      return { skipped: false, usedZoneMembershipFallback }
    }

    await recordConflict(entry, remote)
    throw new Error(
      '检测到跨设备同步冲突。本机修改已保留，请在云端账号菜单中处理。',
    )
  }

  async function pushOutbox(
    userId: string,
    shouldPush: (entry: SyncOutboxRecord) => boolean = () => true,
  ) {
    const supabase = await getSupabaseClient()
    if (!supabase) return
    const entries = (await db.syncOutbox.orderBy('updatedAt').toArray()).filter(
      shouldPush,
    )
    if (!entries.length) return

    for (const table of SYNC_TABLES) {
      for (const entry of entries.filter((item) => item.table === table)) {
        if (await db.syncConflicts.get(entry.key)) continue
        await pushEntry(supabase, userId, entry)
      }
    }
  }

  async function removeLocalConflictRecord(
    table: SyncTableName,
    recordId: string,
  ) {
    if (table === 'boards') await db.boards.delete(recordId)
    else if (table === 'boardZones') await db.boardZones.delete(recordId)
    else if (table === 'cards') {
      const local = await db.cards.get(recordId)
      if (local) {
        await db.cards.put({
          id: local.id,
          title: '',
          content: '',
          tags: [],
          createdAt: local.createdAt,
          updatedAt: Date.now(),
          isDeleted: true,
          purged: true,
        })
      }
    } else if (table === 'attachments') {
      await db.attachments.delete(recordId)
    } else if (table === 'boardItems') {
      await db.boardItems.delete(recordId)
    } else {
      await db.connections.delete(recordId)
    }
  }

  async function resolveConflicts(
    keys: string[],
    strategy: 'local' | 'remote',
  ): Promise<boolean> {
    if (!hasActiveOwnership()) return false
    const remoteRows = new Map<SyncTableName, RemoteRow[]>()
    const localDeletions: Array<{
      table: SyncTableName
      recordId: string
    }> = []
    let resolved = 0
    let blocked = 0

    for (const key of keys) {
      const conflict = await db.syncConflicts.get(key)
      if (!conflict) continue
      const latestLocal = (await db.syncOutbox.get(key)) ?? conflict.local
      const localPermanentlyDeletes =
        latestLocal.operation === 'delete' ||
        latestLocal.payload.purged === true

      if (
        strategy === 'local' &&
        conflict.table === 'cards' &&
        conflict.remote?.purged === true &&
        !localPermanentlyDeletes
      ) {
        blocked += 1
        continue
      }

      if (strategy === 'remote') {
        await db.syncOutbox.delete(conflict.key)
        await db.syncConflicts.delete(conflict.key)
        if (conflict.remote) {
          remoteRows.set(conflict.table, [
            ...(remoteRows.get(conflict.table) ?? []),
            conflict.remote,
          ])
        } else {
          localDeletions.push({
            table: conflict.table,
            recordId: conflict.recordId,
          })
        }
      } else {
        const remoteTime =
          conflict.remote &&
          typeof conflict.remote.server_updated_at === 'string'
            ? conflict.remote.server_updated_at
            : undefined
        await db.syncOutbox.put({
          ...latestLocal,
          payload:
            conflict.table === 'cards' &&
            latestLocal.operation !== 'delete' &&
            latestLocal.payload.purged !== true
              ? { ...latestLocal.payload, purged: false }
              : latestLocal.payload,
          baseServerUpdatedAt: remoteTime,
          changeId: `change-${crypto.randomUUID()}`,
          updatedAt: Date.now(),
        })
        await db.syncConflicts.delete(conflict.key)
      }
      resolved += 1
    }

    if (localDeletions.length) {
      await withSyncTrackingSuppressed(async () => {
        for (const local of localDeletions) {
          await removeLocalConflictRecord(local.table, local.recordId)
        }
      })
    }
    for (const [table, rows] of remoteRows) {
      await applyRemoteRows(table, rows, { force: true })
    }

    await refreshPendingCount()
    await refreshConflicts()
    if (resolved) await broadcastResolvedWorkspace()
    if (blocked) {
      error.value =
        '部分冲突涉及云端永久删除，不能用旧设备内容恢复，只能采用云端结果。'
    }
    if (strategy === 'local' && resolved) await synchronize()
    return resolved > 0
  }

  function resolveConflict(key: string, strategy: 'local' | 'remote') {
    return resolveConflicts([key], strategy)
  }

  async function resolveAllConflicts(strategy: 'local' | 'remote') {
    const keys = (await db.syncConflicts.toArray()).map((entry) => entry.key)
    if (!keys.length) return false
    return resolveConflicts(keys, strategy)
  }

  async function broadcastResolvedWorkspace() {
    broadcastWorkspaceChange('all')
    await useWorkspaceStore().loadBoards()
    const boardStore = useBoardStore()
    await boardStore.refresh()
    boardStore.clearHistory()
  }

  async function shouldApplyRemote(table: SyncTableName, row: RemoteRow) {
    const recordId = typeof row.id === 'string' ? row.id : ''
    if (!recordId) return false

    const key = outboxKey(table, recordId)
    const queued = await db.syncOutbox.get(key)
    const remoteTime = remoteUpdatedAt(row)

    const local = await db[table].get(recordId)
    if (
      !shouldAcceptRemoteRevision(
        remoteTime,
        local?.updatedAt,
        queued?.updatedAt,
      )
    ) {
      return false
    }
    if (queued) await db.syncOutbox.delete(key)

    return true
  }

  async function applyRemoteRows(
    table: SyncTableName,
    rows: RemoteRow[],
    options: {
      force?: boolean
      cursor?: PullCursor | null
      fullPullAt?: number
    } = {},
  ) {
    if (!rows.length) return false
    let changed = false
    const cardsToRetombstone: Card[] = []

    await withSyncTrackingSuppressed(async () => {
      await db.transaction(
        'rw',
        [
          db.boards,
          db.boardZones,
          db.cards,
          db.attachments,
          db.boardItems,
          db.connections,
          db.syncOutbox,
          db.cardVersions,
          db.syncMeta,
        ],
        async () => {
          for (const row of rows) {
            if (!options.force && !(await shouldApplyRemote(table, row))) {
              continue
            }

            const recordId = String(row.id)
            if (isRemoteTombstone(row)) {
              if (table === 'boards') {
                const boardItems = await db.boardItems
                  .where('boardId')
                  .equals(recordId)
                  .toArray()
                const candidateCardIds = [
                  ...new Set(boardItems.map((item) => item.cardId)),
                ]
                await db.boards.delete(recordId)
                await db.boardZones.where('boardId').equals(recordId).delete()
                await db.boardItems.where('boardId').equals(recordId).delete()
                await db.connections.where('boardId').equals(recordId).delete()
                cardsToRetombstone.push(
                  ...(await softDeleteUnreferencedCards(
                    candidateCardIds,
                    remoteUpdatedAt(row),
                  )),
                )
                clearViewport(recordId)
              } else if (table === 'cards') {
                const remote = remoteRecordToLocal('cards', row) as Card
                await db.cards.put(remote)
                if (remote.purged) {
                  await db.attachments.where('cardId').equals(recordId).delete()
                  await db.boardItems.where('cardId').equals(recordId).delete()
                  const [outgoing, incoming] = await Promise.all([
                    db.connections
                      .where('fromCardId')
                      .equals(recordId)
                      .toArray(),
                    db.connections.where('toCardId').equals(recordId).toArray(),
                  ])
                  await db.connections.bulkDelete([
                    ...new Set(
                      [...outgoing, ...incoming].map(
                        (connection) => connection.id,
                      ),
                    ),
                  ])
                  await db.cardVersions
                    .where('cardId')
                    .equals(recordId)
                    .delete()
                }
              } else if (table === 'boardZones') {
                await db.boardZones.delete(recordId)
              } else if (table === 'attachments') {
                await db.attachments.delete(recordId)
              } else if (table === 'boardItems') {
                await db.boardItems.delete(recordId)
              } else {
                await db.connections.delete(recordId)
              }
              changed = true
              continue
            }

            const local = remoteRecordToLocal(table, row)
            if (table === 'boards') {
              await db.boards.put(local as never)
            } else if (table === 'boardZones') {
              await db.boardZones.put(local as never)
            } else if (table === 'cards') {
              await db.cards.put(local as never)
            } else if (table === 'attachments') {
              await db.attachments.put(local as never)
            } else if (table === 'boardItems') {
              await db.boardItems.put(local as never)
            } else {
              await db.connections.put(local as never)
            }
            changed = true
          }

          if (options.cursor) {
            await db.syncMeta.put({
              key: tablePullCursorKey(table),
              value: JSON.stringify(options.cursor),
            })
          }
          if (options.fullPullAt) {
            await db.syncMeta.put({
              key: tableFullPullKey(table),
              value: options.fullPullAt,
            })
          }
        },
      )
    })

    if (cardsToRetombstone.length) {
      // Board tombstones also cascade to cards that existed only on that
      // board. Reapply outside suppression so those deletes enter the outbox.
      await db.cards.bulkPut(cardsToRetombstone)
    }

    return changed
  }

  async function pullRemote(
    userId: string,
    isCurrent: () => boolean = () => true,
  ) {
    const supabase = await getSupabaseClient()
    if (!supabase) return false
    let changed = false
    let completed = false

    try {
      for (const table of SYNC_TABLES) {
        const cursorKey = tablePullCursorKey(table)
        const storedCursor = await readMeta(cursorKey)
        const cursor = parsePullCursor(
          typeof storedCursor === 'string' ? storedCursor : null,
        )
        const storedFullPullAt = await readMeta(tableFullPullKey(table))
        const fullPullDue =
          typeof storedFullPullAt !== 'number' ||
          Date.now() - storedFullPullAt >= FULL_RECONCILE_MS
        const pageSize = table === 'attachments' ? 20 : PULL_PAGE_SIZE
        let pageCursor = fullPullDue
          ? null
          : pullCursorWithOverlap(cursor, PULL_OVERLAP_MS)
        const fullScan = pageCursor === null

        while (true) {
          let query = supabase
            .from(remoteTableName(table))
            .select('*')
            .eq('user_id', userId)

          if (pageCursor) query = query.or(pullCursorFilter(pageCursor))

          const { data, error: pullError } = await query
            .order('server_updated_at', { ascending: true })
            .order('id', { ascending: true })
            .limit(pageSize)
          if (pullError) {
            if (table === 'attachments' && isMissingRemoteTable(pullError)) {
              console.warn(
                '[card-canvas] Attachment table is not installed; skipping image download',
              )
              markAttachmentCloudMissing(false)
              break
            }
            if (table === 'boardZones' && isMissingRemoteTable(pullError)) {
              console.warn(
                '[card-canvas] Zone table is not installed; skipping zone download',
              )
              markZoneCloudMissing(false)
              break
            }
            throw new Error(pullError.message)
          }
          if (table === 'attachments') markAttachmentCloudReady()
          if (table === 'boardZones') markZoneCloudReady()

          const rows = (data ?? []) as RemoteRow[]
          if (!isCurrent()) return changed
          const rowsCursor = latestRemoteServerCursor(rows)
          const finished = rows.length < pageSize
          changed =
            (await applyRemoteRows(table, rows, {
              cursor: rowsCursor,
              fullPullAt: finished && fullScan ? Date.now() : undefined,
            })) || changed
          if (finished) {
            if (!rows.length && fullScan) {
              await writeMeta(tableFullPullKey(table), Date.now())
            }
            break
          }
          if (!rowsCursor) {
            throw new Error(`无法读取 ${table} 的同步分页游标。`)
          }
          pageCursor = rowsCursor
        }
      }
      if (
        zoneCloudMissing.value &&
        (await probeZoneCloudSchema(supabase, userId))
      ) {
        zoneTableMissing = false
        zoneMembershipColumnMissing = false
        refreshZoneCloudState()
        await queueZonedBoardItemsForSync()
      }
      // Cards are pulled before their board projections. Publishing a partial
      // pass would briefly make them look like orphaned cards to the board UI.
      completed = true
    } finally {
      if (completed && changed && isCurrent()) {
        broadcastWorkspaceChange('all')
        await useWorkspaceStore().loadBoards()
        const boardStore = useBoardStore()
        try {
          await boardStore.refresh()
        } finally {
          boardStore.clearHistory()
        }
      }
    }

    return changed
  }

  async function synchronize() {
    if (!activeUserId || !isSupabaseConfigured) return
    if (!hasActiveOwnership()) return
    if (running) {
      rerunRequested = true
      return running
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      phase.value = 'offline'
      return
    }

    clearRetryTimer()
    phase.value = 'syncing'
    error.value = null
    const userId = activeUserId
    const runGeneration = generation
    const isCurrentRun = () =>
      generation === runGeneration && activeUserId === userId

    running = (async () => {
      let succeeded = false
      try {
        const supabase = await getSupabaseClient()
        if (!supabase) return
        if (!isCurrentRun()) return
        await reconcileOutbox()
        if (!isCurrentRun()) return
        if (pendingRemoteDemoCleanupUserId === userId) {
          await removeRemoteDemoData(supabase, userId)
          if (!isCurrentRun()) return
          pendingRemoteDemoCleanupUserId = null
        }
        let pullError: unknown = null
        try {
          await pullRemote(userId, isCurrentRun)
        } catch (cause) {
          pullError = cause
        }
        if (!isCurrentRun()) return
        if (!pullError) {
          await repairRedundantBoardItemConflicts(supabase, userId)
          if (!isCurrentRun()) return
        }
        try {
          // Tombstones must not be trapped behind a failing pull. Only upload
          // deletes while the pull is incomplete so stale live edits cannot
          // overwrite newer remote data.
          await pushOutbox(userId, pullError ? isTombstoneEntry : undefined)
        } catch (cause) {
          if (!pullError) throw cause
          console.error(
            '[card-canvas] Unable to flush delete tombstones after pull failure',
            cause,
          )
        }
        if (pullError) throw pullError
        if (!isCurrentRun()) return
        await refreshPendingCount()
        await refreshConflicts()
        if (conflicts.value.length) {
          throw new Error(
            '仍有未处理的跨设备同步冲突，请在云端账号菜单中处理。',
          )
        }
        lastSyncedAt.value = Date.now()
        phase.value = 'synced'
        succeeded = true
      } catch (cause) {
        if (!isCurrentRun()) return
        error.value = errorMessage(cause)
        phase.value =
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'offline'
            : 'error'
        clearRetryTimer()
        retryTimer = setTimeout(() => {
          retryTimer = null
          void synchronize()
        }, SYNC_RETRY_MS)
      } finally {
        if (generation === runGeneration) {
          running = null
          const shouldRerun =
            rerunRequested && succeeded && activeUserId === userId
          rerunRequested = false
          if (shouldRerun) {
            queueMicrotask(() => {
              if (activeUserId === userId && generation === runGeneration) {
                void synchronize()
              }
            })
          }
        }
        if (activeUserId === userId) {
          await refreshPendingCount().catch(() => {})
        }
      }
    })()

    return running
  }

  async function subscribeRealtime(userId: string) {
    if (channel) return
    const supabase = await getSupabaseClient()
    if (!supabase) return

    realtimeClient = supabase
    const nextChannel = supabase.channel(
      `card-canvas:${userId}:${syncClientId}`,
    )
    channel = nextChannel
    for (const table of SYNC_TABLES) {
      nextChannel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: remoteTableName(table),
          filter: `user_id=eq.${userId}`,
        },
        (payload) => {
          const next = payload.new as RemoteRow | undefined
          const previous = payload.old as RemoteRow | undefined
          const sourceClient = next?.sync_client_id ?? previous?.sync_client_id
          if (sourceClient === syncClientId) return
          scheduleSync(120)
        },
      )
    }
    await new Promise<void>((resolve) => {
      nextChannel.subscribe((status) => {
        if (
          status === 'SUBSCRIBED' ||
          status === 'CHANNEL_ERROR' ||
          status === 'TIMED_OUT' ||
          status === 'CLOSED'
        ) {
          resolve()
        }
      })
    })
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'visible') void synchronize()
  }

  function handleOnline() {
    if (activeUserId) void synchronize()
  }

  function handleOffline() {
    if (activeUserId) phase.value = 'offline'
  }

  function start(userId: string) {
    if (!userId) return stop()
    if (activeUserId === userId && phase.value !== 'locked') {
      return synchronize()
    }

    stop()
    const startGeneration = generation
    const isCurrentStart = () =>
      generation === startGeneration &&
      (activeUserId === null || activeUserId === userId)

    if (!isSupabaseConfigured) {
      phase.value = 'disabled'
      return Promise.resolve()
    }

    return (async () => {
      try {
        await db.open()
        await refreshConflicts()
        if (!isCurrentStart()) return
        const storedOwnerId = await readMeta(SYNC_META_KEYS.ownerId)
        ownerId.value = typeof storedOwnerId === 'string' ? storedOwnerId : null
        if (!isCurrentStart()) return
        let pristineClaim = false
        if (!storedOwnerId) {
          activeUserId = userId
          pristineClaim = await hasPristineLocalWorkspace()
          if (!isCurrentStart()) return
          if (pristineClaim) await clearPristineLocalWorkspace()
          if (!isCurrentStart()) return
          await clearPullCursors()
          if (!isCurrentStart()) return
          await writeMeta(SYNC_META_KEYS.ownerId, userId)
          ownerId.value = userId
        } else if (storedOwnerId !== userId) {
          activeUserId = null
          phase.value = 'locked'
          error.value =
            '本机数据已绑定另一个云端账号，为避免数据混用已暂停同步。'
          return
        } else {
          activeUserId = userId
        }

        const removedLocalDemo = await removeLegacyDemoData()
        if (!isCurrentStart()) return
        if (removedLocalDemo) {
          broadcastWorkspaceChange('all')
          await useBoardStore().refresh()
          if (!isCurrentStart()) return
        }
        if (!storedOwnerId && !pristineClaim) {
          await queueFullWorkspaceSnapshot()
        }
        if (!isCurrentStart()) return

        pendingRemoteDemoCleanupUserId = userId
        unsubscribeOutbox = subscribeSyncOutbox(scheduleSync)
        document.addEventListener('visibilitychange', handleVisibilityChange)
        window.addEventListener('online', handleOnline)
        window.addEventListener('offline', handleOffline)
        visibilityAttached = true
        onlineAttached = true
        heartbeatTimer = setInterval(() => void synchronize(), HEARTBEAT_MS)

        await refreshPendingCount()
        await refreshConflicts()
        if (!isCurrentStart()) return
        await subscribeRealtime(userId)
        if (!isCurrentStart()) return
        await synchronize()
        if (!isCurrentStart()) return

        if (pristineClaim && (await db.boards.count()) === 0) {
          await useWorkspaceStore().loadBoards()
          if (!isCurrentStart()) return
          await useBoardStore().refresh()
          if (!isCurrentStart()) return
          await synchronize()
        }
      } catch (cause) {
        if (!isCurrentStart()) return
        error.value = errorMessage(cause)
        phase.value =
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'offline'
            : 'error'
        clearRetryTimer()
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (activeUserId && activeUserId !== userId) return
          stop()
          void Promise.resolve(start(userId)).catch((retryCause: unknown) => {
            console.error(
              '[card-canvas] Unable to restart synchronization',
              retryCause,
            )
          })
        }, SYNC_RETRY_MS)
      }
    })()
  }

  function stop() {
    generation += 1
    running = null
    rerunRequested = false
    clearPushTimer()
    clearRetryTimer()
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    unsubscribeOutbox?.()
    unsubscribeOutbox = null
    if (channel && realtimeClient) {
      void realtimeClient.removeChannel(channel)
      channel = null
    }
    realtimeClient = null
    if (visibilityAttached) {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      visibilityAttached = false
    }
    if (onlineAttached) {
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      onlineAttached = false
    }
    activeUserId = null
    pendingRemoteDemoCleanupUserId = null
    attachmentCloudMissing.value = false
    attachmentWarningShown = false
    zoneCloudMissing.value = false
    zoneWarningShown = false
    zoneTableMissing = false
    zoneMembershipColumnMissing = false
    phase.value = 'idle'
    error.value = null
    conflicts.value = []
  }

  return {
    phase,
    pendingCount,
    lastSyncedAt,
    error,
    conflicts,
    ownerId,
    attachmentCloudMissing,
    zoneCloudMissing,
    isActive,
    isBusy,
    label,
    start,
    stop,
    synchronize,
    refreshPendingCount,
    refreshConflicts,
    resolveConflict,
    resolveAllConflicts,
    probeOwner,
    clearLocalWorkspace,
  }
})
