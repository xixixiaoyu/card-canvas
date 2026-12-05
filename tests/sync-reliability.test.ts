import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import {
  SYNC_META_KEYS,
  tableFullPullKey,
  tablePullCursorKey,
} from '../src/lib/sync/types'

const supabaseApi = vi.hoisted(() => ({
  getSupabaseClient: vi.fn(),
}))

vi.mock('../src/lib/supabase', () => ({
  isSupabaseConfigured: true,
  syncClientId: 'test-client',
  getSupabaseClient: supabaseApi.getSupabaseClient,
}))

import { useSyncStore } from '../src/stores/sync'

interface MockOptions {
  pullError?: { message: string } | null
  pullErrorTable?: string
  missingTables?: string[]
  missingColumns?: Record<string, string[]>
  serverUpdatedAt?: string
  remoteRows?: Record<string, Array<Record<string, unknown>>>
  updateMisses?: string[]
}

function createSupabaseMock(options: MockOptions = {}) {
  const missingTableError = {
    code: 'PGRST205',
    message: 'Could not find the table in the schema cache',
  }
  const write = vi.fn(
    (
      kind: 'insert' | 'update' | 'upsert',
      table: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      const missingColumn = options.missingColumns?.[table]?.find((column) =>
        rows.some((row) => column in row),
      )
      const missed =
        kind === 'update' &&
        rows.some((row) => options.updateMisses?.includes(String(row.id)))
      return Promise.resolve({
        data:
          options.missingTables?.includes(table) || missed
            ? []
            : rows.map((row) => ({
                ...row,
                id: row.id,
                server_updated_at:
                  options.serverUpdatedAt ?? '2026-11-14T08:30:00.000Z',
              })),
        error: options.missingTables?.includes(table)
          ? missingTableError
          : missingColumn
            ? {
                code: 'PGRST204',
                message: `Could not find the '${missingColumn}' column of '${table}' in the schema cache`,
              }
            : null,
      })
    },
  )
  const insert = vi.fn(
    (
      table: string,
      rows: Array<Record<string, unknown>> | Record<string, unknown>,
    ) => ({
      select: () => write('insert', table, Array.isArray(rows) ? rows : [rows]),
    }),
  )
  const update = vi.fn((table: string, row: Record<string, unknown>) => {
    const query = {
      eq: () => query,
      select: () => write('update', table, [row]),
    }
    return query
  })
  const client = {
    from(table: string) {
      return {
        select(column?: string) {
          const query = {
            eq: () => query,
            or: () => query,
            order: () => query,
            gt: () => query,
            limit: () =>
              Promise.resolve({
                data: options.remoteRows?.[table] ?? [],
                error: options.missingTables?.includes(table)
                  ? missingTableError
                  : column && options.missingColumns?.[table]?.includes(column)
                    ? {
                        code: '42703',
                        message: `column ${table}.${column} does not exist`,
                      }
                    : options.pullError &&
                        (!options.pullErrorTable ||
                          options.pullErrorTable === table)
                      ? options.pullError
                      : null,
              }),
            range: () =>
              Promise.resolve({
                data: options.remoteRows?.[table] ?? [],
                error: options.missingTables?.includes(table)
                  ? missingTableError
                  : options.pullError &&
                      (!options.pullErrorTable ||
                        options.pullErrorTable === table)
                    ? options.pullError
                    : null,
              }),
          }
          return query
        },
        delete() {
          const query = {
            eq: () => query,
            in: () => Promise.resolve({ error: null }),
          }
          return query
        },
        insert: (
          rows: Array<Record<string, unknown>> | Record<string, unknown>,
        ) => insert(table, rows),
        upsert: (
          rows: Array<Record<string, unknown>> | Record<string, unknown>,
        ) => ({
          select: () =>
            write('upsert', table, Array.isArray(rows) ? rows : [rows]),
        }),
        update: (row: Record<string, unknown>) => update(table, row),
      }
    },
    channel() {
      const channel = {
        on: () => channel,
        subscribe: (listener: (status: string) => void) => {
          listener('SUBSCRIBED')
          return channel
        },
      }
      return channel
    },
    removeChannel: () => Promise.resolve(),
  }
  return { client, write }
}

describe('sync reliability', () => {
  beforeEach(async () => {
    await db.delete()
    await db.open()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    await db.syncMeta.put({
      key: SYNC_META_KEYS.ownerId,
      value: 'user-a',
    })
  })

  afterEach(async () => {
    useSyncStore().stop()
    await db.delete()
  })

  it('uploads delete tombstones even when a pull fails', async () => {
    const tombstone = {
      id: 'card-delete',
      title: '',
      content: '',
      tags: [],
      createdAt: 1000,
      updatedAt: 5000,
      isDeleted: true,
    }
    await db.cards.put(tombstone)
    await db.syncOutbox.put({
      key: 'cards:card-delete',
      table: 'cards',
      recordId: 'card-delete',
      operation: 'upsert',
      payload: tombstone,
      updatedAt: 5000,
    })
    const { client, write } = createSupabaseMock({
      pullError: { message: 'temporary pull failure' },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(write).toHaveBeenCalledTimes(1)
    expect(write.mock.calls[0]?.[0]).toBe('upsert')
    expect(write.mock.calls[0]?.[2]).toEqual([
      expect.objectContaining({
        id: 'card-delete',
        title: '',
        content: '',
        is_deleted: true,
      }),
    ])
    expect(await db.syncOutbox.count()).toBe(0)
    expect(sync.error).toContain('temporary pull failure')
  })

  it('replaces a skewed local timestamp with the server revision time', async () => {
    const futureTime = Date.now() + 86_400_000
    const card = {
      id: 'card-local',
      title: '本地修改',
      content: '等待同步',
      tags: [],
      createdAt: 1000,
      updatedAt: futureTime,
    }
    await db.cards.put(card)
    await db.syncOutbox.put({
      key: 'cards:card-local',
      table: 'cards',
      recordId: 'card-local',
      operation: 'upsert',
      payload: card,
      updatedAt: futureTime,
    })
    const { client } = createSupabaseMock({
      serverUpdatedAt: '2026-11-14T09:00:00.000Z',
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.error).toBeNull()
    expect(sync.phase).toBe('synced')
    expect(await db.syncOutbox.count()).toBe(0)
    expect((await db.cards.get('card-local'))?.updatedAt).toBe(
      Date.parse('2026-11-14T09:00:00.000Z'),
    )
  })

  it('does not refresh the full-reconciliation time on an incremental pull', async () => {
    const fullPullAt = Date.now() - 60 * 60_000
    await db.syncMeta.bulkPut([
      { key: tableFullPullKey('cards'), value: fullPullAt },
      {
        key: tablePullCursorKey('cards'),
        value: JSON.stringify({
          updatedAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
          id: '',
        }),
      },
    ])
    const { client } = createSupabaseMock()
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(await db.syncMeta.get(tableFullPullKey('cards'))).toMatchObject({
      value: fullPullAt,
    })
  })

  it('adopts an identical legacy board-item projection without a conflict', async () => {
    const item = {
      id: 'projection-legacy-clean',
      cardId: 'card-a',
      boardId: 'board-main',
      x: 120,
      y: 80,
      width: 420,
      updatedAt: 5000,
    }
    await db.boardItems.put(item)
    await db.syncOutbox.put({
      key: 'boardItems:projection-legacy-clean',
      table: 'boardItems',
      recordId: item.id,
      operation: 'upsert',
      payload: item,
      updatedAt: item.updatedAt,
    })
    const { client } = createSupabaseMock({
      remoteRows: {
        board_items: [
          {
            id: item.id,
            card_id: item.cardId,
            board_id: item.boardId,
            x: item.x,
            y: item.y,
            width: item.width,
            zone_id: null,
            color: null,
            is_deleted: false,
            updated_at: 5000,
            server_updated_at: '2026-11-15T10:00:00.000Z',
          },
        ],
      },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.conflicts).toHaveLength(0)
    expect(
      await db.syncOutbox.get('boardItems:projection-legacy-clean'),
    ).toBeUndefined()
    expect(await db.boardItems.get(item.id)).toMatchObject({
      x: 120,
      y: 80,
      serverUpdatedAt: '2026-11-15T10:00:00.000Z',
    })
  })

  it('repairs existing identical legacy board-item conflicts automatically', async () => {
    const item = {
      id: 'projection-legacy-existing',
      cardId: 'card-a',
      boardId: 'board-main',
      x: 240,
      y: 160,
      width: 420,
      updatedAt: 5000,
    }
    const entry = {
      key: 'boardItems:projection-legacy-existing',
      table: 'boardItems' as const,
      recordId: item.id,
      operation: 'upsert' as const,
      payload: item,
      updatedAt: item.updatedAt,
    }
    const remote = {
      id: item.id,
      card_id: item.cardId,
      board_id: item.boardId,
      x: item.x,
      y: item.y,
      width: item.width,
      zone_id: null,
      color: null,
      is_deleted: false,
      updated_at: 5000,
      server_updated_at: '2026-11-15T10:00:00.000Z',
    }
    await db.boardItems.put(item)
    await db.syncOutbox.put(entry)
    await db.syncConflicts.put({
      key: entry.key,
      table: 'boardItems',
      recordId: item.id,
      local: entry,
      remote,
      detectedAt: 6000,
    })
    const { client } = createSupabaseMock({
      remoteRows: { board_items: [remote] },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.conflicts).toHaveLength(0)
    expect(await db.syncOutbox.get(entry.key)).toBeUndefined()
    expect(await db.syncConflicts.get(entry.key)).toBeUndefined()
  })

  it('can resolve a batch of real layout conflicts with the cloud version', async () => {
    const makeItem = (suffix: string, x: number) => ({
      id: `projection-batch-${suffix}`,
      cardId: `card-${suffix}`,
      boardId: 'board-main',
      x,
      y: 0,
      width: 420,
      updatedAt: 5000,
    })
    const localA = makeItem('a', 10)
    const localB = makeItem('b', 20)
    const remotes = [localA, localB].map((item) => ({
      id: item.id,
      card_id: item.cardId,
      board_id: item.boardId,
      x: item.x + 100,
      y: item.y,
      width: item.width,
      zone_id: null,
      color: null,
      is_deleted: false,
      updated_at: 5000,
      server_updated_at: '2026-11-15T10:00:00.000Z',
    }))
    for (const [index, item] of [localA, localB].entries()) {
      const key = `boardItems:${item.id}`
      const entry = {
        key,
        table: 'boardItems' as const,
        recordId: item.id,
        operation: 'upsert' as const,
        payload: item,
        updatedAt: item.updatedAt,
      }
      await db.boardItems.put(item)
      await db.syncOutbox.put(entry)
      await db.syncConflicts.put({
        key,
        table: 'boardItems',
        recordId: item.id,
        local: entry,
        remote: remotes[index]!,
        detectedAt: 6000 + index,
      })
    }
    const { client } = createSupabaseMock({
      remoteRows: { board_items: remotes },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)
    const sync = useSyncStore()
    await sync.start('user-a')
    expect(sync.conflicts).toHaveLength(2)

    await expect(sync.resolveAllConflicts('remote')).resolves.toBe(true)

    expect(sync.conflicts).toHaveLength(0)
    expect(await db.syncOutbox.count()).toBe(0)
    expect(await db.boardItems.get(localA.id)).toMatchObject({ x: 110 })
    expect(await db.boardItems.get(localB.id)).toMatchObject({ x: 120 })
  })

  it('keeps local work and exposes a conflict instead of overwriting a newer remote revision', async () => {
    const base = '2026-11-13T08:00:00.000Z'
    const remoteTime = '2026-11-14T10:00:00.000Z'
    const card = {
      id: 'card-conflict',
      title: '本机旧编辑',
      content: '本机草稿',
      tags: [],
      createdAt: 1000,
      updatedAt: Date.parse('2026-11-13T09:00:00.000Z'),
      serverUpdatedAt: base,
    }
    await db.cards.put(card)
    await db.syncOutbox.put({
      key: 'cards:card-conflict',
      table: 'cards',
      recordId: card.id,
      operation: 'upsert',
      payload: card,
      updatedAt: card.updatedAt,
      baseServerUpdatedAt: base,
      changeId: 'change-conflict',
    })
    const remote = {
      id: card.id,
      title: '云端新编辑',
      content: '云端正文',
      tags: [],
      highlights: null,
      created_at: 1000,
      updated_at: Date.parse(remoteTime),
      is_deleted: false,
      server_updated_at: remoteTime,
    }
    const { client } = createSupabaseMock({
      updateMisses: [card.id],
      remoteRows: { cards: [remote] },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.error).toContain('跨设备同步冲突')
    expect(await db.syncOutbox.get('cards:card-conflict')).toBeDefined()
    expect(sync.conflicts).toHaveLength(1)
    expect((await db.cards.get(card.id))?.content).toBe('本机草稿')

    await sync.resolveConflict('cards:card-conflict', 'remote')
    expect(await db.syncOutbox.get('cards:card-conflict')).toBeUndefined()
    expect(await db.syncConflicts.get('cards:card-conflict')).toBeUndefined()
    expect((await db.cards.get(card.id))?.content).toBe('云端正文')
  })

  it('uses the latest local outbox when resolving a conflict in favor of local', async () => {
    const base = '2026-11-13T08:00:00.000Z'
    const remoteTime = '2026-11-14T10:00:00.000Z'
    const card = {
      id: 'card-conflict-latest',
      title: '本机第一版',
      content: '第一版正文',
      tags: [],
      createdAt: 1000,
      updatedAt: Date.parse('2026-11-13T09:00:00.000Z'),
      serverUpdatedAt: base,
    }
    await db.cards.put(card)
    await db.syncOutbox.put({
      key: 'cards:card-conflict-latest',
      table: 'cards',
      recordId: card.id,
      operation: 'upsert',
      payload: card,
      updatedAt: card.updatedAt,
      baseServerUpdatedAt: base,
      changeId: 'change-first',
    })
    const options: MockOptions = {
      updateMisses: [card.id],
      remoteRows: {
        cards: [
          {
            id: card.id,
            title: '云端版本',
            content: '云端正文',
            tags: [],
            highlights: null,
            created_at: 1000,
            updated_at: Date.parse(remoteTime),
            is_deleted: false,
            server_updated_at: remoteTime,
          },
        ],
      },
    }
    const { client, write } = createSupabaseMock(options)
    supabaseApi.getSupabaseClient.mockResolvedValue(client)
    const sync = useSyncStore()
    await sync.start('user-a')
    expect(sync.conflicts).toHaveLength(1)

    const latest = {
      ...card,
      title: '本机第二版',
      content: '第二版最新正文',
      updatedAt: Date.now() + 1000,
    }
    await db.cards.put(latest)
    await db.syncOutbox.put({
      key: 'cards:card-conflict-latest',
      table: 'cards',
      recordId: card.id,
      operation: 'upsert',
      payload: latest,
      updatedAt: latest.updatedAt,
      baseServerUpdatedAt: base,
      changeId: 'change-second',
    })
    options.updateMisses = []

    await expect(
      sync.resolveConflict('cards:card-conflict-latest', 'local'),
    ).resolves.toBe(true)

    const pushed = write.mock.calls
      .filter((call) => call[0] === 'update')
      .at(-1)?.[2] as Array<Record<string, unknown>> | undefined
    expect(pushed).toEqual([
      expect.objectContaining({
        id: card.id,
        title: '本机第二版',
        content: '第二版最新正文',
      }),
    ])
    expect(
      await db.syncOutbox.get('cards:card-conflict-latest'),
    ).toBeUndefined()
  })

  it('refuses to resurrect a card permanently deleted on another device', async () => {
    const base = '2026-11-13T08:00:00.000Z'
    const card = {
      id: 'card-conflict-purged',
      title: '旧设备正文',
      content: '不应恢复',
      tags: [],
      createdAt: 1000,
      updatedAt: Date.parse('2026-11-13T09:00:00.000Z'),
      serverUpdatedAt: base,
    }
    await db.cards.put(card)
    await db.syncOutbox.put({
      key: 'cards:card-conflict-purged',
      table: 'cards',
      recordId: card.id,
      operation: 'upsert',
      payload: card,
      updatedAt: card.updatedAt,
      baseServerUpdatedAt: base,
      changeId: 'change-old-device',
    })
    const remoteTime = '2026-11-14T10:00:00.000Z'
    const { client } = createSupabaseMock({
      updateMisses: [card.id],
      remoteRows: {
        cards: [
          {
            id: card.id,
            title: '',
            content: '',
            tags: [],
            highlights: null,
            created_at: 1000,
            updated_at: Date.parse(remoteTime),
            is_deleted: true,
            purged: true,
            server_updated_at: remoteTime,
          },
        ],
      },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')
    expect(sync.conflicts).toHaveLength(1)

    await expect(
      sync.resolveConflict('cards:card-conflict-purged', 'local'),
    ).resolves.toBe(false)
    expect(sync.error).toContain('永久删除')
    expect(await db.syncOutbox.get('cards:card-conflict-purged')).toBeDefined()
    expect((await db.cards.get(card.id))?.content).toBe('不应恢复')
  })

  it('applies a permanent remote tombstone by clearing every reachable local copy', async () => {
    await db.cards.put({
      id: 'card-purged-remote',
      title: '待永久删除',
      content: '敏感正文',
      tags: ['敏感'],
      createdAt: 1000,
      updatedAt: 2000,
      serverUpdatedAt: new Date(2000).toISOString(),
    })
    await db.attachments.put({
      id: 'attachment-purged',
      cardId: 'card-purged-remote',
      fileName: 'image.webp',
      mimeType: 'image/webp',
      size: 1,
      width: 1,
      height: 1,
      dataUrl: 'data:image/webp;base64,AA==',
      createdAt: 1000,
      updatedAt: 2000,
    })
    await db.cardVersions.put({
      id: 'version-purged',
      cardId: 'card-purged-remote',
      title: '旧标题',
      content: '旧正文',
      tags: [],
      snapshotAt: 1500,
    })
    const { client } = createSupabaseMock({
      remoteRows: {
        cards: [
          {
            id: 'card-purged-remote',
            title: '',
            content: '',
            tags: [],
            highlights: null,
            created_at: 1000,
            updated_at: 3000,
            is_deleted: true,
            purged: true,
            server_updated_at: '2026-11-15T10:00:00.000Z',
          },
        ],
      },
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(await db.cards.get('card-purged-remote')).toMatchObject({
      title: '',
      content: '',
      tags: [],
      isDeleted: true,
      purged: true,
    })
    expect(await db.attachments.get('attachment-purged')).toBeUndefined()
    expect(await db.cardVersions.get('version-purged')).toBeUndefined()
  })

  it('turns startup failures into a recoverable sync error', async () => {
    supabaseApi.getSupabaseClient.mockRejectedValue(
      new Error('unable to start sync'),
    )
    const sync = useSyncStore()

    await expect(sync.start('user-a')).resolves.toBeUndefined()
    expect(sync.phase).toBe('error')
    expect(sync.error).toContain('unable to start sync')
  })

  it('keeps zone changes pending without blocking regular sync when its table is missing', async () => {
    const zone = {
      id: 'zone-missing',
      boardId: 'board-main',
      title: '暂不跨设备',
      color: 'amber' as const,
      createdAt: 1000,
      updatedAt: 5000,
    }
    const card = {
      id: 'card-syncable',
      title: '仍可同步',
      content: '',
      tags: [],
      createdAt: 1000,
      updatedAt: 5000,
    }
    await db.boardZones.put(zone)
    await db.cards.put(card)
    await db.syncOutbox.bulkPut([
      {
        key: 'boardZones:zone-missing',
        table: 'boardZones',
        recordId: zone.id,
        operation: 'upsert',
        payload: zone,
        updatedAt: 5000,
      },
      {
        key: 'cards:card-syncable',
        table: 'cards',
        recordId: card.id,
        operation: 'upsert',
        payload: card,
        updatedAt: 5000,
      },
    ])
    const { client, write } = createSupabaseMock({
      missingTables: ['board_zones'],
    })
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.error).toBeNull()
    expect(sync.phase).toBe('synced')
    expect(sync.zoneCloudMissing).toBe(true)
    expect(write).toHaveBeenCalledWith(
      'insert',
      'board_zones',
      expect.arrayContaining([expect.objectContaining({ id: zone.id })]),
    )
    expect(write).toHaveBeenCalledWith(
      'insert',
      'cards',
      expect.arrayContaining([expect.objectContaining({ id: card.id })]),
    )
    expect(await db.syncOutbox.get('boardZones:zone-missing')).toBeDefined()
    expect(await db.syncOutbox.get('cards:card-syncable')).toBeUndefined()
  })

  it('syncs item positions without zone_id and backfills membership after migration', async () => {
    const item = {
      id: 'projection-zoned',
      cardId: 'card-a',
      boardId: 'board-main',
      x: 12,
      y: 24,
      zoneId: 'zone-a',
      updatedAt: 5000,
    }
    await db.boardItems.put(item)
    await db.syncOutbox.put({
      key: 'boardItems:projection-zoned',
      table: 'boardItems',
      recordId: item.id,
      operation: 'upsert',
      payload: item,
      updatedAt: 5000,
    })
    const options: MockOptions = {
      missingColumns: { board_items: ['zone_id'] },
    }
    const { client, write } = createSupabaseMock(options)
    supabaseApi.getSupabaseClient.mockResolvedValue(client)

    const sync = useSyncStore()
    await sync.start('user-a')

    expect(sync.error).toBeNull()
    expect(sync.zoneCloudMissing).toBe(true)
    expect(
      await db.syncOutbox.get('boardItems:projection-zoned'),
    ).toBeUndefined()
    const fallbackRows = write.mock.calls.find(
      (call) =>
        call[0] === 'insert' &&
        call[1] === 'board_items' &&
        call[2].every((row) => !Object.hasOwn(row, 'zone_id')),
    )?.[2]
    expect(fallbackRows).toEqual([
      expect.objectContaining({ id: item.id, x: 12, y: 24 }),
    ])

    options.missingColumns = {}
    await sync.synchronize()

    expect(sync.zoneCloudMissing).toBe(false)
    expect(write).toHaveBeenCalledWith('insert', 'board_items', [
      expect.objectContaining({ id: item.id, zone_id: item.zoneId }),
    ])
  })
})
