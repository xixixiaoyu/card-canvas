import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { db } from '../db'
import { removeLegacyDemoData } from '../lib/demo-cleanup'
import {
  broadcastWorkspaceChange,
  subscribeWorkspaceChange,
} from '../lib/tab-sync'
import { normalizeTags } from '../lib/tags'
import { parseAtomicMarkdown, toggleTaskLine } from '../lib/atomic-markdown'
import { parseCardHighlights } from '../lib/record-validation'
import { isDailyTodoCard, isEmptyDailyTodoCard } from '../lib/daily-todo'
import { SYNC_META_KEYS } from '../lib/sync/types'
import type {
  BoardItem,
  BoardZone,
  BoardZoneColor,
  Card,
  CardAttachment,
  CardVersion,
  Connection,
} from '../types'
import { plainRecord } from '../lib/plain-record'
import { useToastStore } from './toast'

export type BoardStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface BoardEntry {
  item: BoardItem
  card: Card
}

export interface CaptureCardInput {
  title: string
  content: string
  tags: string[]
}

export interface UpdateCardInput {
  title: string
  content: string
  tags: string[]
  highlights?: Card['highlights']
}

export interface PlaceCardPosition {
  x: number
  y: number
  width?: number
}

export interface DeferDailyTaskInput {
  sourceCardId: string
  sourceLineIndex: number
  targetTitle: string
  targetBoardId: string
  position: PlaceCardPosition
}

export interface DeferDailyTaskResult {
  targetCardId: string
  targetItemId: string
  duplicate: boolean
  sourceCleanup: 'deleted' | 'removed-from-board' | null
}

export interface HistoryEntry {
  id: string
  label: string
  undo: () => Promise<void>
  redo: () => Promise<void>
}

export interface ClearBoardResult {
  cardCount: number
  itemCount: number
  connectionCount: number
  historyId: string
}

export interface CreateBoardZoneInput {
  title: string
  color: BoardZoneColor
  itemIds: string[]
}

const DEFAULT_CARD_WIDTH = 420
const HISTORY_LIMIT = 50
const CARD_VERSION_LIMIT = 8
const CARD_VERSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const LEGACY_PLACEMENT_MIGRATION_KEY = 'legacy-unplaced-migrated'

function normalizeCard(card: Card): Card {
  return {
    ...card,
    tags: normalizeTags(card.tags ?? []),
    highlights: parseCardHighlights(card.highlights),
  }
}

/**
 * IndexedDB structured-clones values before writing. Vue reactive proxies (and
 * proxied nested arrays) are not cloneable, so every store -> Dexie write goes
 * through a plain snapshot.
 */
/**
 * The board store owns the durable graph (cards + spatial projections) that
 * the canvas renders. During a card drag no store writes happen; the final
 * position is committed exactly once on pointerup.
 *
 * Every user-visible mutation is represented by an in-memory history entry so
 * it can be undone/redone without persisting a second command log.
 */
export const useBoardStore = defineStore('board', () => {
  const cards = ref<Card[]>([])
  const items = ref<BoardItem[]>([])
  const connections = ref<Connection[]>([])
  const zones = ref<BoardZone[]>([])
  const selectedItemIds = ref<Set<string>>(new Set())
  const selectedConnectionId = ref<string | null>(null)
  const landingItemId = ref<string | null>(null)
  const activeFilterTag = ref<string | null>(null)
  const pulseItemId = ref<string | null>(null)
  const status = ref<BoardStatus>('idle')
  const error = ref<string | null>(null)
  const past = ref<HistoryEntry[]>([])
  const future = ref<HistoryEntry[]>([])

  const activeBoardId = ref<string | null>(null)
  let initialization: Promise<void> | null = null
  let loadToken = 0
  let syncStarted = false
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeSync: (() => void) | null = null
  let applyingHistory = false
  let landingTimer: ReturnType<typeof setTimeout> | null = null
  let pulseTimer: ReturnType<typeof setTimeout> | null = null

  function markLanding(itemId: string) {
    landingItemId.value = itemId
    if (landingTimer) clearTimeout(landingTimer)
    landingTimer = setTimeout(() => {
      if (landingItemId.value === itemId) landingItemId.value = null
    }, 520)
  }

  function pulseItem(itemId: string) {
    pulseItemId.value = itemId
    if (pulseTimer) clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => {
      if (pulseItemId.value === itemId) pulseItemId.value = null
    }, 1200)
  }

  function toggleFilterTag(tag: string) {
    const next = tag.trim()
    if (!next) return

    activeFilterTag.value = activeFilterTag.value === next ? null : next
  }

  function clearFilterTag() {
    activeFilterTag.value = null
  }

  const entries = computed<BoardEntry[]>(() => {
    const cardsById = new Map(cards.value.map((card) => [card.id, card]))

    return items.value.flatMap((item) => {
      const card = cardsById.get(item.cardId)
      return card ? [{ item, card }] : []
    })
  })

  const selectedItems = computed(() =>
    items.value.filter((item) => selectedItemIds.value.has(item.id)),
  )

  const selectedItemId = computed(() =>
    selectedItemIds.value.size === 1
      ? (selectedItems.value[0]?.id ?? null)
      : null,
  )

  const selectedItem = computed(() => selectedItems.value[0] ?? null)

  const selectedConnection = computed(
    () =>
      connections.value.find(
        (connection) => connection.id === selectedConnectionId.value,
      ) ?? null,
  )

  const isHydrated = computed(() => status.value === 'ready')

  const canUndo = computed(() => past.value.length > 0)
  const canRedo = computed(() => future.value.length > 0)
  const undoLabel = computed(() => past.value.at(-1)?.label ?? '')
  const redoLabel = computed(() => future.value.at(-1)?.label ?? '')

  // --- local graph helpers -------------------------------------------------

  function replaceLocalCard(card: Card) {
    const index = cards.value.findIndex((entry) => entry.id === card.id)
    cards.value =
      index === -1
        ? [card, ...cards.value]
        : cards.value.map((entry) => (entry.id === card.id ? card : entry))
  }

  function removeLocalCard(cardId: string) {
    cards.value = cards.value.filter((card) => card.id !== cardId)
  }

  function replaceLocalItem(item: BoardItem) {
    const index = items.value.findIndex((entry) => entry.id === item.id)
    items.value =
      index === -1
        ? [...items.value, item]
        : items.value.map((entry) => (entry.id === item.id ? item : entry))
  }

  function removeLocalItem(itemId: string) {
    items.value = items.value.filter((item) => item.id !== itemId)
  }

  function replaceLocalConnection(connection: Connection) {
    const index = connections.value.findIndex(
      (entry) => entry.id === connection.id,
    )
    connections.value =
      index === -1
        ? [...connections.value, connection]
        : connections.value.map((entry) =>
            entry.id === connection.id ? connection : entry,
          )
  }

  function removeLocalConnection(connectionId: string) {
    connections.value = connections.value.filter(
      (connection) => connection.id !== connectionId,
    )
  }

  function replaceLocalZone(zone: BoardZone) {
    const index = zones.value.findIndex((entry) => entry.id === zone.id)
    zones.value =
      index === -1
        ? [zone, ...zones.value]
        : zones.value.map((entry) => (entry.id === zone.id ? zone : entry))
  }

  function removeLocalZone(zoneId: string) {
    zones.value = zones.value.filter((zone) => zone.id !== zoneId)
  }

  function isSameCardPair(
    first: Connection,
    fromCardId: string,
    toCardId: string,
  ) {
    return (
      (first.fromCardId === fromCardId && first.toCardId === toCardId) ||
      (first.fromCardId === toCardId && first.toCardId === fromCardId)
    )
  }

  function record(entry: Omit<HistoryEntry, 'id'>) {
    if (applyingHistory) return

    const next: HistoryEntry = {
      ...entry,
      id: `history-${crypto.randomUUID()}`,
    }

    past.value = [...past.value.slice(-(HISTORY_LIMIT - 1)), next]
    future.value = []
    return next.id
  }

  function notifyFailure(
    message: string,
    action?: { label: string; run: () => void | Promise<void> },
  ) {
    useToastStore().push(message, { tone: 'error', action })
  }

  async function snapshotCardVersion(card: Card) {
    const existing = await db.cardVersions
      .where('cardId')
      .equals(card.id)
      .sortBy('snapshotAt')
    const latest = existing.at(-1)
    if (
      latest &&
      latest.title === card.title &&
      latest.content === card.content &&
      latest.tags.join('\0') === card.tags.join('\0') &&
      JSON.stringify(latest.highlights ?? []) ===
        JSON.stringify(card.highlights ?? [])
    ) {
      return
    }

    const snapshot: CardVersion = {
      id: `version-${crypto.randomUUID()}`,
      cardId: card.id,
      title: card.title,
      content: card.content,
      tags: [...card.tags],
      highlights: card.highlights
        ? (plainRecord(card.highlights) as CardVersion['highlights'])
        : undefined,
      snapshotAt: Math.max(Date.now(), (latest?.snapshotAt ?? 0) + 1),
    }
    await db.cardVersions.put(snapshot)

    const versions = [...existing, snapshot].sort(
      (a, b) => a.snapshotAt - b.snapshotAt,
    )
    const keepIds = new Set(
      versions
        .slice(-CARD_VERSION_LIMIT)
        .filter(
          (version) =>
            Date.now() - version.snapshotAt <= CARD_VERSION_RETENTION_MS,
        )
        .map((version) => version.id),
    )
    const staleIds = versions
      .filter((version) => !keepIds.has(version.id))
      .map((version) => version.id)
    if (staleIds.length) await db.cardVersions.bulkDelete(staleIds)
  }

  async function purgeExpiredVersions() {
    const cutoff = Date.now() - CARD_VERSION_RETENTION_MS
    const staleIds = (await db.cardVersions.toArray())
      .filter((version) => version.snapshotAt < cutoff)
      .map((version) => version.id)
    if (staleIds.length) await db.cardVersions.bulkDelete(staleIds)
  }

  async function purgeCardData(
    cardId: string,
    purgedAt = Date.now(),
  ): Promise<Card | null> {
    const stored = await db.cards.get(cardId)
    if (!stored?.isDeleted) return null
    const tombstone: Card = {
      id: stored.id,
      title: '',
      content: '',
      tags: [],
      createdAt: stored.createdAt,
      updatedAt: purgedAt,
      isDeleted: true,
      purged: true,
    }

    await db.transaction(
      'rw',
      db.cards,
      db.attachments,
      db.boardItems,
      db.connections,
      db.cardVersions,
      async () => {
        await db.cards.put(tombstone)
        await db.attachments.where('cardId').equals(cardId).delete()
        await db.boardItems.where('cardId').equals(cardId).delete()
        const [outgoing, incoming] = await Promise.all([
          db.connections.where('fromCardId').equals(cardId).toArray(),
          db.connections.where('toCardId').equals(cardId).toArray(),
        ])
        await db.connections.bulkDelete([
          ...new Set([...outgoing, ...incoming].map((entry) => entry.id)),
        ])
        await db.cardVersions.where('cardId').equals(cardId).delete()
      },
    )
    return tombstone
  }

  async function purgeExpiredTrash() {
    const cutoff = Date.now() - CARD_VERSION_RETENTION_MS
    const expired = (await db.cards.toArray()).filter(
      (card) => card.isDeleted && !card.purged && card.updatedAt < cutoff,
    )
    for (const card of expired) await purgeCardData(card.id)
    if (expired.length) broadcastWorkspaceChange('all')
  }

  // --- bootstrap -----------------------------------------------------------

  async function readBoard(boardId: string) {
    const [storedCards, storedItems, storedConnections, storedZones] =
      await Promise.all([
        db.cards.toArray(),
        db.boardItems.where('boardId').equals(boardId).toArray(),
        db.connections.where('boardId').equals(boardId).toArray(),
        db.boardZones.where('boardId').equals(boardId).toArray(),
      ])
    const cards = storedCards
      .filter((card) => !card.isDeleted)
      .map(normalizeCard)
    const cardIds = new Set(cards.map((card) => card.id))

    return {
      cards,
      items: storedItems
        .filter((item) => cardIds.has(item.cardId))
        .sort((a, b) => a.id.localeCompare(b.id)),
      connections: storedConnections.sort((a, b) => a.id.localeCompare(b.id)),
      zones: storedZones
        .filter((zone) => !zone.isDeleted)
        .sort((a, b) => a.id.localeCompare(b.id)),
    }
  }

  /**
   * Before cloud sync existed, removing the inbox could leave a legacy card
   * without a projection. Migrate those records exactly once, and only while
   * this browser is still local-only. Cloud workspaces must wait for both
   * cards and board_items to finish pulling before deciding a card is orphaned.
   */
  async function migrateLegacyUnplacedCardsOnce(
    boardId: string,
  ): Promise<BoardItem[]> {
    try {
      const snapshots = await db.transaction(
        'rw',
        db.cards,
        db.boardItems,
        db.syncMeta,
        async () => {
          const [owner, migration, allCards, allItems] = await Promise.all([
            db.syncMeta.get(SYNC_META_KEYS.ownerId),
            db.syncMeta.get(LEGACY_PLACEMENT_MIGRATION_KEY),
            db.cards.toArray(),
            db.boardItems.toArray(),
          ])
          if (owner || migration?.value === true) return [] as BoardItem[]

          const liveCards = allCards
            .filter((card) => !card.isDeleted)
            .map(normalizeCard)
          const placedCardIds = new Set(allItems.map((item) => item.cardId))
          const missing = liveCards.filter(
            (card) => !placedCardIds.has(card.id),
          )

          const activeItems = allItems.filter(
            (item) => item.boardId === boardId,
          )
          const baseX = activeItems.length
            ? Math.max(
                ...activeItems.map(
                  (item) => item.x + (item.width ?? DEFAULT_CARD_WIDTH),
                ),
              ) + 120
            : 0
          const baseY = activeItems.length
            ? Math.min(...activeItems.map((item) => item.y))
            : -150

          const created: BoardItem[] = missing.map((card, index) => ({
            id: `projection-${crypto.randomUUID()}`,
            cardId: card.id,
            boardId,
            x: baseX + (index % 2) * 460,
            y: baseY + Math.floor(index / 2) * 340,
            width: DEFAULT_CARD_WIDTH,
          }))
          const next = plainRecord(created)

          if (next.length) await db.boardItems.bulkPut(next)
          await db.syncMeta.put({
            key: LEGACY_PLACEMENT_MIGRATION_KEY,
            value: true,
          })
          return next
        },
      )

      if (snapshots.length) {
        broadcastWorkspaceChange('items', boardId)
      }

      return snapshots
    } catch (cause) {
      console.error('[card-canvas] Unable to place unplaced cards', cause)
      return []
    }
  }

  /**
   * Switch the store to another board without re-seeding. Status flips to
   * `loading` so the stage unmounts, fits the new board and restores its own
   * saved viewport instead of briefly framing the previous board.
   */
  async function loadBoard(boardId: string) {
    if (!boardId) return
    if (activeBoardId.value === boardId && status.value === 'ready') return

    const token = ++loadToken
    status.value = 'loading'
    error.value = null

    try {
      await db.open()
      const snapshot = await readBoard(boardId)
      if (token !== loadToken) return

      cards.value = snapshot.cards
      items.value = snapshot.items.sort((a, b) => a.id.localeCompare(b.id))
      connections.value = snapshot.connections
      zones.value = snapshot.zones
      selectedItemIds.value = new Set()
      selectedConnectionId.value = null
      activeFilterTag.value = null
      pulseItemId.value = null
      activeBoardId.value = boardId
      past.value = []
      future.value = []
      status.value = 'ready'
    } catch (cause) {
      if (token === loadToken) {
        status.value = 'error'
        error.value = cause instanceof Error ? cause.message : String(cause)
      }
      throw cause
    }
  }

  function initialize(boardId: string) {
    if (initialization) return initialization
    if (status.value === 'ready' && activeBoardId.value === boardId) {
      return Promise.resolve()
    }

    const task = (async () => {
      status.value = 'loading'
      error.value = null

      try {
        await db.open()
        await purgeExpiredVersions()
        await purgeExpiredTrash()

        if (import.meta.env.PROD) {
          await removeLegacyDemoData()
        }

        const [cardCount, itemCount] = await Promise.all([
          db.cards.count(),
          db.boardItems.count(),
        ])

        if (!import.meta.env.PROD && cardCount === 0 && itemCount === 0) {
          const { seedBoardItems, seedCards } = await import('../data/seed')
          await db.transaction('rw', db.cards, db.boardItems, async () => {
            await db.cards.bulkPut(seedCards)
            await db.boardItems.bulkPut(seedBoardItems)
          })
        }

        // Repair partial databases: projections whose card no longer exists
        // are invisible in the UI and would otherwise linger forever.
        const [allCards, allItems] = await Promise.all([
          db.cards.toArray(),
          db.boardItems.toArray(),
        ])
        const existingCardIds = new Set(allCards.map((card) => card.id))
        const orphanItemIds = allItems
          .filter((item) => !existingCardIds.has(item.cardId))
          .map((item) => item.id)

        if (orphanItemIds.length) {
          await db.boardItems.bulkDelete(orphanItemIds)
        }

        await migrateLegacyUnplacedCardsOnce(boardId)
        await loadBoard(boardId)
      } catch (cause) {
        status.value = 'error'
        error.value = cause instanceof Error ? cause.message : String(cause)
        throw cause
      }
    })()

    initialization = task.finally(() => {
      initialization = null
    })

    return initialization
  }

  // --- capture -------------------------------------------------------------

  function buildCard(input: CaptureCardInput): Card {
    const now = Date.now()

    return {
      id: `card-${crypto.randomUUID()}`,
      title: input.title.trim(),
      content: input.content.trim(),
      tags: normalizeTags(input.tags),
      createdAt: now,
      updatedAt: now,
    }
  }

  async function captureCard(input: CaptureCardInput): Promise<Card> {
    const card = buildCard(input)

    replaceLocalCard(card)

    const snapshot = plainRecord(card)

    try {
      await db.cards.put(snapshot)
      broadcastWorkspaceChange('cards')
    } catch (cause) {
      removeLocalCard(card.id)

      console.error('[card-canvas] Unable to persist captured card', cause)
      throw cause instanceof Error ? cause : new Error(String(cause))
    }

    record({
      label: '速记',
      undo: async () => {
        await db.cards.delete(card.id)
        removeLocalCard(card.id)
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.cards.put(snapshot)
        replaceLocalCard(snapshot)
        broadcastWorkspaceChange('all')
      },
    })

    return card
  }

  /**
   * Capture and place in one atomic user action. With the inbox removed, a
   * captured card must always land on the active board.
   */
  async function captureAndPlace(
    input: CaptureCardInput,
    boardId: string,
    position: PlaceCardPosition,
    inputAttachments: CardAttachment[] = [],
  ): Promise<{
    card: Card
    item: BoardItem
    attachments: CardAttachment[]
  }> {
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
      throw new Error('Invalid placement position')
    }

    const card = buildCard(input)
    const item: BoardItem = {
      id: `projection-${crypto.randomUUID()}`,
      cardId: card.id,
      boardId,
      x: position.x,
      y: position.y,
      width: position.width ?? DEFAULT_CARD_WIDTH,
    }
    const cardSnapshot = plainRecord(card)
    const itemSnapshot = plainRecord(item)
    const attachmentSnapshots = inputAttachments.map((attachment) =>
      plainRecord({
        ...attachment,
        cardId: card.id,
        isDeleted: undefined,
      }),
    )

    replaceLocalCard(card)
    if (!activeBoardId.value || boardId === activeBoardId.value) {
      replaceLocalItem(item)
      selectItem(item.id)
      markLanding(item.id)
    }

    try {
      await db.transaction(
        'rw',
        db.cards,
        db.boardItems,
        db.attachments,
        async () => {
          await db.cards.put(cardSnapshot)
          await db.boardItems.put(itemSnapshot)
          if (attachmentSnapshots.length) {
            await db.attachments.bulkPut(attachmentSnapshots)
          }
        },
      )
      broadcastWorkspaceChange('all')
    } catch (cause) {
      removeLocalCard(card.id)
      if (!activeBoardId.value || boardId === activeBoardId.value) {
        removeLocalItem(item.id)
        removeSelectedItem(item.id)
      }

      console.error('[card-canvas] Unable to capture and place card', cause)
      throw cause instanceof Error ? cause : new Error(String(cause))
    }

    record({
      label: '速记上板',
      undo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.attachments,
          async () => {
            await db.cards.delete(card.id)
            await db.boardItems.delete(item.id)
            if (attachmentSnapshots.length) {
              await db.attachments.bulkDelete(
                attachmentSnapshots.map((attachment) => attachment.id),
              )
            }
          },
        )
        removeLocalCard(card.id)
        if (!activeBoardId.value || boardId === activeBoardId.value) {
          removeLocalItem(item.id)
          removeSelectedItem(item.id)
        }
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.attachments,
          async () => {
            await db.cards.put(cardSnapshot)
            await db.boardItems.put(itemSnapshot)
            if (attachmentSnapshots.length) {
              await db.attachments.bulkPut(attachmentSnapshots)
            }
          },
        )
        replaceLocalCard(cardSnapshot)
        if (!activeBoardId.value || boardId === activeBoardId.value) {
          replaceLocalItem(itemSnapshot)
          selectItem(item.id)
          markLanding(item.id)
        }
        selectItem(itemSnapshot.id)
        broadcastWorkspaceChange('all')
      },
    })

    return { card, item, attachments: attachmentSnapshots }
  }

  async function updateCard(
    cardId: string,
    input: UpdateCardInput,
    historyLabel = '编辑卡片',
  ): Promise<Card | null> {
    const previous = cards.value.find((card) => card.id === cardId)
    if (!previous) return null

    const before = plainRecord(previous)
    const next: Card = normalizeCard({
      ...before,
      title: input.title.trim(),
      content: input.content.trim(),
      tags: normalizeTags(input.tags),
      highlights:
        input.highlights === undefined
          ? previous.highlights
          : plainRecord(input.highlights),
      updatedAt: Date.now(),
    })
    const after = plainRecord(next)

    await snapshotCardVersion(before)
    replaceLocalCard(next)

    try {
      await db.cards.put(after)
      broadcastWorkspaceChange('cards')
    } catch (cause) {
      replaceLocalCard(previous)

      console.error('[card-canvas] Unable to update card', cause)
      throw cause instanceof Error ? cause : new Error(String(cause))
    }

    record({
      label: historyLabel,
      undo: async () => {
        await db.cards.put(before)
        replaceLocalCard(before)
        broadcastWorkspaceChange('cards')
      },
      redo: async () => {
        await db.cards.put(after)
        replaceLocalCard(after)
        broadcastWorkspaceChange('cards')
      },
    })

    return next
  }

  async function toggleCardTask(cardId: string, lineIndex: number) {
    const card = cards.value.find((entry) => entry.id === cardId)
    if (!card) return false

    const toggled = toggleTaskLine(card.content, lineIndex)
    if (!toggled) return false

    const updated = await updateCard(
      cardId,
      {
        title: card.title,
        content: toggled.content,
        tags: card.tags,
      },
      toggled.checked ? '完成待办' : '取消完成待办',
    )

    return Boolean(updated)
  }

  async function deferDailyTask(
    input: DeferDailyTaskInput,
  ): Promise<DeferDailyTaskResult | null> {
    if (input.targetBoardId !== activeBoardId.value) return null

    const source = cards.value.find((card) => card.id === input.sourceCardId)
    if (!source) return null
    const sourceEntry = entries.value.find(
      (entry) =>
        entry.item.cardId === source.id &&
        entry.item.boardId === input.targetBoardId,
    )
    if (!sourceEntry) return null

    const sourceLines = source.content.split(/\r?\n/)
    const sourceLine = sourceLines[input.sourceLineIndex]
    if (typeof sourceLine !== 'string') return null

    const sourceTask = parseAtomicMarkdown(source.content)
      .flatMap((block) => (block.type === 'list' ? block.items : []))
      .find(
        (item) =>
          item.lineIndex === input.sourceLineIndex &&
          item.type === 'task' &&
          !item.checked,
      )
    if (!sourceTask) return null

    const targetEntry = entries.value.find((entry) =>
      isDailyTodoCard(entry.card, input.targetTitle),
    )
    const duplicate = targetEntry
      ? parseAtomicMarkdown(targetEntry.card.content)
          .flatMap((block) => (block.type === 'list' ? block.items : []))
          .some(
            (item) =>
              item.type === 'task' &&
              item.text.trim().toLocaleLowerCase() ===
                sourceTask.text.trim().toLocaleLowerCase(),
          )
      : false

    const now = Date.now()
    const sourceBefore = plainRecord(source)
    const targetBefore = targetEntry ? plainRecord(targetEntry.card) : null
    const nextSourceLines = [...sourceLines]
    nextSourceLines.splice(input.sourceLineIndex, 1)
    const sourceNewline = source.content.includes('\r\n') ? '\r\n' : '\n'
    const sourceAfter: Card = {
      ...sourceBefore,
      content: nextSourceLines.join(sourceNewline),
      updatedAt: now,
    }

    const [
      sourceProjections,
      sourceConnectionsFrom,
      sourceConnectionsTo,
      activeAttachmentCount,
    ] = await Promise.all([
      db.boardItems.where('cardId').equals(source.id).toArray(),
      db.connections.where('fromCardId').equals(source.id).toArray(),
      db.connections.where('toCardId').equals(source.id).toArray(),
      db.attachments
        .where('cardId')
        .equals(source.id)
        .filter((attachment) => !attachment.isDeleted)
        .count(),
    ])
    const sourceHasConnections =
      sourceConnectionsFrom.length > 0 || sourceConnectionsTo.length > 0
    const otherSourceProjections = sourceProjections.filter(
      (item) => item.id !== sourceEntry.item.id,
    )
    const sourceHasCurrentBoardDuplicate = otherSourceProjections.some(
      (item) => item.boardId === input.targetBoardId,
    )
    const sourceHasOtherBoardProjection = otherSourceProjections.some(
      (item) => item.boardId !== input.targetBoardId,
    )
    const canCleanupSource =
      isEmptyDailyTodoCard(sourceAfter) &&
      !sourceEntry.item.zoneId &&
      !sourceHasConnections &&
      activeAttachmentCount === 0 &&
      !sourceHasCurrentBoardDuplicate
    const sourceCleanup: DeferDailyTaskResult['sourceCleanup'] =
      canCleanupSource
        ? sourceHasOtherBoardProjection
          ? 'removed-from-board'
          : 'deleted'
        : null
    const cleanupItemsById = new Map<string, BoardItem>()
    if (sourceCleanup === 'deleted') {
      for (const item of sourceProjections) {
        cleanupItemsById.set(item.id, item)
      }
      cleanupItemsById.set(sourceEntry.item.id, sourceEntry.item)
    } else if (sourceCleanup === 'removed-from-board') {
      cleanupItemsById.set(sourceEntry.item.id, sourceEntry.item)
    }
    const cleanupItemSnapshots = [...cleanupItemsById.values()].map((item) =>
      plainRecord(item),
    )
    const cleanupItemIds = cleanupItemSnapshots.map((item) => item.id)
    const sourceAfterStored: Card =
      sourceCleanup === 'deleted'
        ? { ...sourceAfter, isDeleted: true }
        : sourceAfter

    const targetLine = sourceLine.trim()
    const targetNewline = targetBefore?.content.includes('\r\n') ? '\r\n' : '\n'
    const createdTarget = !targetBefore
    const targetAfter: Card = targetBefore
      ? {
          ...targetBefore,
          content:
            duplicate || !targetLine
              ? targetBefore.content
              : `${targetBefore.content.trimEnd()}${
                  targetBefore.content.trim() ? targetNewline : ''
                }${targetLine}`,
          updatedAt: duplicate ? targetBefore.updatedAt : now,
        }
      : {
          id: `card-${crypto.randomUUID()}`,
          title: input.targetTitle,
          content: targetLine,
          tags: [],
          createdAt: now,
          updatedAt: now,
        }
    const targetItem: BoardItem = targetEntry
      ? plainRecord(targetEntry.item)
      : {
          id: `projection-${crypto.randomUUID()}`,
          cardId: targetAfter.id,
          boardId: input.targetBoardId,
          x: input.position.x,
          y: input.position.y,
          width: input.position.width ?? DEFAULT_CARD_WIDTH,
        }

    await snapshotCardVersion(sourceBefore)
    if (targetBefore && !duplicate) await snapshotCardVersion(targetBefore)

    if (sourceCleanup === 'deleted') removeLocalCard(source.id)
    else replaceLocalCard(sourceAfter)
    replaceLocalCard(targetAfter)
    for (const itemId of cleanupItemIds) removeLocalItem(itemId)
    if (createdTarget) replaceLocalItem(targetItem)
    if (cleanupItemIds.length) pruneSelectedItems()

    try {
      await db.transaction('rw', [db.cards, db.boardItems], async () => {
        await db.cards.bulkPut([sourceAfterStored, targetAfter])
        if (cleanupItemIds.length) {
          await db.boardItems.bulkDelete(cleanupItemIds)
        }
        if (createdTarget) await db.boardItems.put(targetItem)
      })
      broadcastWorkspaceChange('all')
    } catch (cause) {
      replaceLocalCard(sourceBefore)
      for (const item of cleanupItemSnapshots) replaceLocalItem(item)
      if (cleanupItemSnapshots.length) pruneSelectedItems()
      if (targetBefore) replaceLocalCard(targetBefore)
      else removeLocalCard(targetAfter.id)
      if (createdTarget) removeLocalItem(targetItem.id)

      console.error('[card-canvas] Unable to defer daily task', cause)
      return null
    }

    pulseItem(targetItem.id)

    record({
      label: `${createdTarget ? '顺延任务、创建待办卡' : '顺延任务'}${
        sourceCleanup ? '并清理空待办卡' : ''
      }`,
      undo: async () => {
        await db.transaction('rw', [db.cards, db.boardItems], async () => {
          await db.cards.put(sourceBefore)
          if (cleanupItemSnapshots.length) {
            await db.boardItems.bulkPut(cleanupItemSnapshots)
          }
          if (targetBefore) await db.cards.put(targetBefore)
          else {
            await db.cards.delete(targetAfter.id)
            await db.boardItems.delete(targetItem.id)
          }
        })
        replaceLocalCard(sourceBefore)
        for (const item of cleanupItemSnapshots) replaceLocalItem(item)
        if (cleanupItemSnapshots.length) pruneSelectedItems()
        if (targetBefore) replaceLocalCard(targetBefore)
        else {
          removeLocalCard(targetAfter.id)
          removeLocalItem(targetItem.id)
        }
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction('rw', [db.cards, db.boardItems], async () => {
          await db.cards.bulkPut([sourceAfterStored, targetAfter])
          if (cleanupItemIds.length) {
            await db.boardItems.bulkDelete(cleanupItemIds)
          }
          if (createdTarget) await db.boardItems.put(targetItem)
        })
        if (sourceCleanup === 'deleted') removeLocalCard(source.id)
        else replaceLocalCard(sourceAfter)
        replaceLocalCard(targetAfter)
        for (const itemId of cleanupItemIds) removeLocalItem(itemId)
        if (createdTarget) replaceLocalItem(targetItem)
        if (cleanupItemIds.length) pruneSelectedItems()
        broadcastWorkspaceChange('all')
      },
    })

    return {
      targetCardId: targetAfter.id,
      targetItemId: targetItem.id,
      duplicate,
      sourceCleanup,
    }
  }

  // --- board zones ---------------------------------------------------------

  async function createZone(
    input: CreateBoardZoneInput,
  ): Promise<BoardZone | null> {
    const boardId = activeBoardId.value
    if (!boardId) return null

    const requestedIds = new Set(input.itemIds)
    const memberItems = items.value.filter((item) => requestedIds.has(item.id))
    if (memberItems.length < 2) return null

    const now = Date.now()
    const zone: BoardZone = {
      id: `zone-${crypto.randomUUID()}`,
      boardId,
      title: input.title.trim() || '未命名区域',
      color: input.color,
      createdAt: now,
      updatedAt: now,
    }
    const itemSnapshots = memberItems.map((item) => plainRecord(item))
    const detachedZoneIds = new Set(
      memberItems.flatMap((item) => (item.zoneId ? [item.zoneId] : [])),
    )
    const emptiedZones = zones.value
      .filter(
        (entry) =>
          detachedZoneIds.has(entry.id) &&
          !items.value.some(
            (item) => item.zoneId === entry.id && !requestedIds.has(item.id),
          ),
      )
      .map((entry) => plainRecord(entry))
    const itemsAfter = memberItems.map((item) =>
      plainRecord({ ...item, zoneId: zone.id, updatedAt: now }),
    )

    for (const emptiedZone of emptiedZones) removeLocalZone(emptiedZone.id)
    replaceLocalZone(zone)
    for (const item of itemsAfter) replaceLocalItem(item)

    try {
      await db.transaction('rw', db.boardZones, db.boardItems, async () => {
        if (emptiedZones.length) {
          await db.boardZones.bulkDelete(
            emptiedZones.map((emptiedZone) => emptiedZone.id),
          )
        }
        await db.boardZones.put(zone)
        await db.boardItems.bulkPut(itemsAfter)
      })
      broadcastWorkspaceChange('all')
    } catch (cause) {
      removeLocalZone(zone.id)
      for (const emptiedZone of emptiedZones) replaceLocalZone(emptiedZone)
      for (const item of itemSnapshots) replaceLocalItem(item)
      console.error('[card-canvas] Unable to create board zone', cause)
      notifyFailure('创建区域失败，已恢复。')
      return null
    }

    record({
      label: `创建区域「${zone.title}」`,
      undo: async () => {
        await db.transaction('rw', db.boardZones, db.boardItems, async () => {
          await db.boardZones.delete(zone.id)
          if (emptiedZones.length) {
            await db.boardZones.bulkPut(emptiedZones)
          }
          await db.boardItems.bulkPut(itemSnapshots)
        })
        removeLocalZone(zone.id)
        for (const emptiedZone of emptiedZones) replaceLocalZone(emptiedZone)
        for (const item of itemSnapshots) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction('rw', db.boardZones, db.boardItems, async () => {
          await db.boardZones.put(zone)
          if (emptiedZones.length) {
            await db.boardZones.bulkDelete(
              emptiedZones.map((emptiedZone) => emptiedZone.id),
            )
          }
          await db.boardItems.bulkPut(itemsAfter)
        })
        for (const emptiedZone of emptiedZones) removeLocalZone(emptiedZone.id)
        replaceLocalZone(zone)
        for (const item of itemsAfter) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
    })

    return zone
  }

  async function renameZone(zoneId: string, title: string) {
    const zone = zones.value.find((entry) => entry.id === zoneId)
    if (!zone) return false

    const before = plainRecord(zone)
    const after = plainRecord({
      ...zone,
      title: title.trim() || '未命名区域',
      updatedAt: Date.now(),
    })

    replaceLocalZone(after)
    try {
      await db.boardZones.put(after)
      broadcastWorkspaceChange('all')
    } catch (cause) {
      replaceLocalZone(before)
      console.error('[card-canvas] Unable to rename board zone', cause)
      notifyFailure('重命名区域失败，已恢复。')
      return false
    }

    record({
      label: '重命名区域',
      undo: async () => {
        await db.boardZones.put(before)
        replaceLocalZone(before)
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.boardZones.put(after)
        replaceLocalZone(after)
        broadcastWorkspaceChange('all')
      },
    })
    return true
  }

  async function moveZone(zoneId: string, deltaX: number, deltaY: number) {
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) return false
    if (deltaX === 0 && deltaY === 0) return false
    const zone = zones.value.find((entry) => entry.id === zoneId)
    if (!zone) return false

    const memberItems = items.value.filter((item) => item.zoneId === zoneId)
    if (!memberItems.length) return false
    const before = memberItems.map((item) => plainRecord(item))
    const now = Date.now()
    const after = memberItems.map((item) =>
      plainRecord({
        ...item,
        x: item.x + deltaX,
        y: item.y + deltaY,
        updatedAt: now,
      }),
    )

    for (const item of after) replaceLocalItem(item)

    try {
      await db.transaction('rw', db.boardItems, async () => {
        await db.boardItems.bulkPut(after)
      })
      broadcastWorkspaceChange('all')
    } catch (cause) {
      for (const item of before) replaceLocalItem(item)
      console.error('[card-canvas] Unable to move board zone', cause)
      notifyFailure('移动区域失败，已恢复。')
      return false
    }

    record({
      label: `移动区域「${zone.title}」`,
      undo: async () => {
        await db.boardItems.bulkPut(before)
        for (const item of before) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.boardItems.bulkPut(after)
        for (const item of after) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
    })
    return true
  }

  async function dissolveZone(zoneId: string) {
    const zone = zones.value.find((entry) => entry.id === zoneId)
    if (!zone) return false

    const memberItems = items.value.filter((item) => item.zoneId === zoneId)
    const beforeItems = memberItems.map((item) => plainRecord(item))
    const now = Date.now()
    const afterItems = memberItems.map((item) => {
      const next = plainRecord({ ...item, updatedAt: now })
      delete next.zoneId
      return next
    })
    const zoneSnapshot = plainRecord(zone)

    removeLocalZone(zone.id)
    for (const item of afterItems) replaceLocalItem(item)

    try {
      await db.transaction('rw', db.boardZones, db.boardItems, async () => {
        await db.boardZones.delete(zone.id)
        if (afterItems.length) await db.boardItems.bulkPut(afterItems)
      })
      broadcastWorkspaceChange('all')
    } catch (cause) {
      replaceLocalZone(zoneSnapshot)
      for (const item of beforeItems) replaceLocalItem(item)
      console.error('[card-canvas] Unable to dissolve board zone', cause)
      notifyFailure('解散区域失败，已恢复。')
      return false
    }

    record({
      label: `解散区域「${zone.title}」`,
      undo: async () => {
        await db.transaction('rw', db.boardZones, db.boardItems, async () => {
          await db.boardZones.put(zoneSnapshot)
          if (beforeItems.length) await db.boardItems.bulkPut(beforeItems)
        })
        replaceLocalZone(zoneSnapshot)
        for (const item of beforeItems) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction('rw', db.boardZones, db.boardItems, async () => {
          await db.boardZones.delete(zone.id)
          if (afterItems.length) await db.boardItems.bulkPut(afterItems)
        })
        removeLocalZone(zone.id)
        for (const item of afterItems) replaceLocalItem(item)
        broadcastWorkspaceChange('all')
      },
    })
    return true
  }

  // --- projections ---------------------------------------------------------

  async function placeCard(
    cardId: string,
    boardId: string,
    position: PlaceCardPosition,
  ): Promise<BoardItem | null> {
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y))
      return null
    if (!cards.value.some((card) => card.id === cardId)) return null
    if (items.value.some((item) => item.cardId === cardId)) return null

    const item: BoardItem = {
      id: `projection-${crypto.randomUUID()}`,
      cardId,
      boardId,
      x: position.x,
      y: position.y,
      width: position.width ?? DEFAULT_CARD_WIDTH,
    }

    const snapshot = plainRecord(item)

    replaceLocalItem(item)
    selectItem(item.id)

    try {
      await db.boardItems.put(snapshot)
      broadcastWorkspaceChange('items', boardId)
    } catch (cause) {
      removeLocalItem(item.id)
      removeSelectedItem(item.id)

      console.error('[card-canvas] Unable to persist board item', cause)
      notifyFailure('投放未能写入本地库，已撤销。', {
        label: '重试',
        run: () => {
          if (activeBoardId.value !== boardId) return
          void placeCard(cardId, boardId, position)
        },
      })
      return null
    }

    record({
      label: '投放卡片',
      undo: async () => {
        await db.boardItems.delete(item.id)
        removeLocalItem(item.id)
        removeSelectedItem(item.id)
        broadcastWorkspaceChange('items', boardId)
      },
      redo: async () => {
        await db.boardItems.put(snapshot)
        replaceLocalItem(snapshot)
        selectItem(snapshot.id)
        broadcastWorkspaceChange('items', boardId)
      },
    })

    return item
  }

  async function addCardToBoard(
    cardId: string,
    boardId: string,
    width = DEFAULT_CARD_WIDTH,
  ): Promise<BoardItem | null> {
    const card = cards.value.find(
      (entry) => entry.id === cardId && !entry.isDeleted,
    )
    if (!card) return null

    const [storedCards, targetItems] = await Promise.all([
      db.cards.toArray(),
      db.boardItems.where('boardId').equals(boardId).toArray(),
    ])
    const liveCardIds = new Set(
      storedCards.filter((entry) => !entry.isDeleted).map((entry) => entry.id),
    )
    const activeTargetItems = targetItems.filter((item) =>
      liveCardIds.has(item.cardId),
    )
    if (activeTargetItems.some((item) => item.cardId === cardId)) {
      useToastStore().push('这张卡片已经在目标白板中。', {
        tone: 'info',
        timeout: 2400,
      })
      return null
    }

    const baseX = activeTargetItems.length
      ? Math.max(
          ...activeTargetItems.map(
            (item) => item.x + (item.width ?? DEFAULT_CARD_WIDTH),
          ),
        ) + 120
      : 0
    const baseY = activeTargetItems.length
      ? Math.min(...activeTargetItems.map((item) => item.y))
      : -150
    const item: BoardItem = {
      id: `projection-${crypto.randomUUID()}`,
      cardId,
      boardId,
      x: baseX,
      y: baseY,
      width,
    }
    const snapshot = plainRecord(item)

    if (boardId === activeBoardId.value) {
      replaceLocalItem(item)
      selectItem(item.id)
    }

    try {
      await db.boardItems.put(snapshot)
      broadcastWorkspaceChange('items', boardId)
    } catch (cause) {
      if (boardId === activeBoardId.value) {
        removeLocalItem(item.id)
        removeSelectedItem(item.id)
      }
      console.error('[card-canvas] Unable to add card to board', cause)
      notifyFailure('卡片未能加入目标白板。')
      return null
    }

    record({
      label: '加入其他白板',
      undo: async () => {
        await db.boardItems.delete(item.id)
        if (boardId === activeBoardId.value) {
          removeLocalItem(item.id)
          removeSelectedItem(item.id)
        }
        broadcastWorkspaceChange('items', boardId)
      },
      redo: async () => {
        await db.boardItems.put(snapshot)
        if (boardId === activeBoardId.value) {
          replaceLocalItem(snapshot)
          selectItem(snapshot.id)
        }
        broadcastWorkspaceChange('items', boardId)
      },
    })

    return item
  }

  async function deleteCards(cardIds: string[]): Promise<boolean> {
    const requestedIds = new Set(cardIds)
    const cardSnapshots = cards.value
      .filter((card) => requestedIds.has(card.id))
      .map((card) => plainRecord(card))
    if (!cardSnapshots.length) return false

    const ids = new Set(cardSnapshots.map((card) => card.id))
    const deletedAt = Date.now()
    const deletedCards: Card[] = cardSnapshots.map((card) => ({
      ...card,
      isDeleted: true,
      updatedAt: deletedAt,
    }))
    for (const cardSnapshot of cardSnapshots) {
      await snapshotCardVersion(cardSnapshot)
    }

    const connectionQueries = [...ids].flatMap((cardId) => [
      db.connections.where('fromCardId').equals(cardId).toArray(),
      db.connections.where('toCardId').equals(cardId).toArray(),
    ])
    const [itemQueries, connectionLists] = await Promise.all([
      Promise.all(
        [...ids].map((cardId) =>
          db.boardItems.where('cardId').equals(cardId).toArray(),
        ),
      ),
      Promise.all(connectionQueries),
    ])
    const relatedItems = itemQueries.flat()
    const relatedConnections = [
      ...new Map(
        connectionLists
          .flat()
          .map((connection) => [connection.id, plainRecord(connection)]),
      ).values(),
    ]
    const localItems = items.value.filter((item) => ids.has(item.cardId))
    const localConnections = connections.value.filter(
      (connection) =>
        ids.has(connection.fromCardId) || ids.has(connection.toCardId),
    )

    for (const cardId of ids) removeLocalCard(cardId)
    for (const item of localItems) removeLocalItem(item.id)
    for (const connection of localConnections) {
      removeLocalConnection(connection.id)
    }
    pruneSelectedItems()
    if (
      selectedConnectionId.value &&
      !connections.value.some(
        (connection) => connection.id === selectedConnectionId.value,
      )
    ) {
      selectedConnectionId.value = null
    }

    try {
      await db.transaction('rw', db.cards, async () => {
        await db.cards.bulkPut(plainRecord(deletedCards))
      })
      broadcastWorkspaceChange('all')
    } catch (cause) {
      for (const cardSnapshot of cardSnapshots) {
        replaceLocalCard(cardSnapshot)
      }
      for (const item of localItems) replaceLocalItem(plainRecord(item))
      for (const connection of localConnections) {
        replaceLocalConnection(plainRecord(connection))
      }

      console.error('[card-canvas] Unable to delete card', cause)
      notifyFailure('删除卡片失败，已恢复。')
      return false
    }

    // A visibility refresh can race the delete transaction. Re-apply the
    // durable result after commit so a stale read cannot resurrect the card.
    for (const cardId of ids) removeLocalCard(cardId)
    for (const item of relatedItems) removeLocalItem(item.id)
    for (const connection of relatedConnections) {
      removeLocalConnection(connection.id)
    }
    pruneSelectedItems()

    record({
      label:
        cardSnapshots.length === 1
          ? '删除卡片'
          : `删除 ${cardSnapshots.length} 张卡片`,
      undo: async () => {
        const restoredCards: Card[] = cardSnapshots.map((cardSnapshot) => {
          const restored: Card = { ...cardSnapshot }
          delete restored.isDeleted
          return restored
        })

        await db.transaction('rw', db.cards, async () => {
          await db.cards.bulkPut(plainRecord(restoredCards))
        })

        for (const restored of restoredCards) replaceLocalCard(restored)
        for (const item of relatedItems) {
          if (item.boardId === activeBoardId.value) replaceLocalItem(item)
        }
        for (const connection of relatedConnections) {
          if (connection.boardId === activeBoardId.value) {
            replaceLocalConnection(connection)
          }
        }
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction('rw', db.cards, async () => {
          await db.cards.bulkPut(plainRecord(deletedCards))
        })

        for (const cardId of ids) removeLocalCard(cardId)
        for (const item of relatedItems) removeLocalItem(item.id)
        for (const connection of relatedConnections) {
          removeLocalConnection(connection.id)
        }
        broadcastWorkspaceChange('all')
      },
    })

    return true
  }

  async function removeCardsFromBoard(
    cardIds: string[],
    boardId = activeBoardId.value,
  ): Promise<boolean> {
    if (!boardId) return false
    const requestedIds = new Set(cardIds)
    if (!requestedIds.size) return false

    const [itemLists, boardConnections] = await Promise.all([
      Promise.all(
        [...requestedIds].map((cardId) =>
          db.boardItems.where('cardId').equals(cardId).toArray(),
        ),
      ),
      db.connections.where('boardId').equals(boardId).toArray(),
    ])
    const allItems = itemLists.flat()
    const items = allItems.filter((item) => item.boardId === boardId)
    if (!items.length) return false

    const affectedIds = new Set(items.map((item) => item.cardId))
    const cardSnapshots = cards.value
      .filter((card) => affectedIds.has(card.id))
      .map((card) => plainRecord(card))
    if (!cardSnapshots.length) return false

    const allConnections = boardConnections.filter(
      (connection) =>
        affectedIds.has(connection.fromCardId) ||
        affectedIds.has(connection.toCardId),
    )
    const retainedProjectionIds = new Set(
      allItems
        .filter(
          (item) => item.boardId !== boardId && affectedIds.has(item.cardId),
        )
        .map((item) => item.cardId),
    )
    const deletedAt = Date.now()
    const deletedCards: Card[] = cardSnapshots
      .filter((card) => !retainedProjectionIds.has(card.id))
      .map((card) => ({
        ...card,
        isDeleted: true,
        updatedAt: deletedAt,
      }))
    const deletedCardIds = new Set(deletedCards.map((card) => card.id))

    for (const cardSnapshot of cardSnapshots) {
      if (deletedCardIds.has(cardSnapshot.id)) {
        await snapshotCardVersion(cardSnapshot)
      }
    }
    for (const cardId of affectedIds) removeLocalCard(cardId)
    for (const item of items) removeLocalItem(item.id)
    for (const connection of allConnections) {
      removeLocalConnection(connection.id)
    }
    pruneSelectedItems()

    try {
      await db.transaction(
        'rw',
        db.cards,
        db.boardItems,
        db.connections,
        async () => {
          if (deletedCards.length) {
            await db.cards.bulkPut(plainRecord(deletedCards))
          }
          await db.boardItems.bulkDelete(items.map((item) => item.id))
          if (allConnections.length) {
            await db.connections.bulkDelete(
              allConnections.map((connection) => connection.id),
            )
          }
        },
      )
      broadcastWorkspaceChange('all')
    } catch (cause) {
      for (const cardSnapshot of cardSnapshots) {
        replaceLocalCard(cardSnapshot)
      }
      if (boardId === activeBoardId.value) {
        for (const item of items) replaceLocalItem(plainRecord(item))
        for (const connection of allConnections) {
          replaceLocalConnection(plainRecord(connection))
        }
      }
      console.error('[card-canvas] Unable to remove card from board', cause)
      notifyFailure('无法从当前白板移除卡片。')
      return false
    }

    record({
      label:
        cardSnapshots.length === 1
          ? '从白板移除'
          : `从当前白板移除 ${cardSnapshots.length} 张卡片`,
      undo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.connections,
          async () => {
            if (deletedCards.length) {
              const restoredCards = deletedCards.map((card) => {
                const restored: Card = { ...card }
                delete restored.isDeleted
                return restored
              })
              await db.cards.bulkPut(plainRecord(restoredCards))
            }
            await db.boardItems.bulkPut(items.map(plainRecord))
            if (allConnections.length) {
              await db.connections.bulkPut(allConnections.map(plainRecord))
            }
          },
        )
        for (const cardSnapshot of cardSnapshots) {
          replaceLocalCard(cardSnapshot)
        }
        if (boardId === activeBoardId.value) {
          for (const item of items) replaceLocalItem(plainRecord(item))
          for (const connection of allConnections) {
            replaceLocalConnection(plainRecord(connection))
          }
        }
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.connections,
          async () => {
            if (deletedCards.length) {
              await db.cards.bulkPut(plainRecord(deletedCards))
            }
            await db.boardItems.bulkDelete(items.map((item) => item.id))
            if (allConnections.length) {
              await db.connections.bulkDelete(
                allConnections.map((connection) => connection.id),
              )
            }
          },
        )
        for (const cardId of affectedIds) removeLocalCard(cardId)
        for (const item of items) removeLocalItem(item.id)
        for (const connection of allConnections) {
          removeLocalConnection(connection.id)
        }
        broadcastWorkspaceChange('all')
      },
    })

    return true
  }

  async function deleteCard(cardId: string): Promise<boolean> {
    return deleteCards([cardId])
  }

  async function removeCardFromBoard(
    cardId: string,
    boardId = activeBoardId.value,
  ): Promise<boolean> {
    return removeCardsFromBoard([cardId], boardId)
  }

  async function restoreCard(
    cardId: string,
    boardId = activeBoardId.value,
  ): Promise<BoardItem | null> {
    const stored = await db.cards.get(cardId)
    if (!stored?.isDeleted || stored.purged) return null
    const restored: Card = {
      ...plainRecord(stored),
      updatedAt: Date.now(),
    }
    delete restored.isDeleted

    let targetItem: BoardItem | null = null
    if (boardId) {
      const [targetItems, cardItems] = await Promise.all([
        db.boardItems.where('boardId').equals(boardId).toArray(),
        db.boardItems.where('cardId').equals(cardId).toArray(),
      ])
      targetItem = cardItems.find((item) => item.boardId === boardId) ?? null
      if (!targetItem) {
        const liveCardIds = new Set(
          (await db.cards.toArray())
            .filter((card) => !card.isDeleted)
            .map((card) => card.id),
        )
        const visibleItems = targetItems.filter((item) =>
          liveCardIds.has(item.cardId),
        )
        targetItem = {
          id: `projection-${crypto.randomUUID()}`,
          cardId,
          boardId,
          x: visibleItems.length
            ? Math.max(
                ...visibleItems.map(
                  (item) => item.x + (item.width ?? DEFAULT_CARD_WIDTH),
                ),
              ) + 120
            : 0,
          y: visibleItems.length
            ? Math.min(...visibleItems.map((item) => item.y))
            : -150,
          width: DEFAULT_CARD_WIDTH,
        }
      }
    }

    await db.transaction('rw', db.cards, db.boardItems, async () => {
      await db.cards.put(restored)
      if (targetItem) await db.boardItems.put(plainRecord(targetItem))
    })
    replaceLocalCard(restored)
    if (targetItem && targetItem.boardId === activeBoardId.value) {
      replaceLocalItem(plainRecord(targetItem))
      selectItem(targetItem.id)
    }
    broadcastWorkspaceChange('all')
    return targetItem
  }

  async function purgeCard(cardId: string): Promise<boolean> {
    const tombstone = await purgeCardData(cardId)
    if (!tombstone) return false

    removeLocalCard(cardId)
    for (const item of items.value.filter((entry) => entry.cardId === cardId)) {
      removeLocalItem(item.id)
    }
    for (const connection of connections.value.filter(
      (entry) => entry.fromCardId === cardId || entry.toCardId === cardId,
    )) {
      removeLocalConnection(connection.id)
    }
    pruneSelectedItems()
    clearHistory()
    broadcastWorkspaceChange('all')
    return true
  }

  async function restoreCardVersion(cardId: string, versionId: string) {
    const version = await db.cardVersions.get(versionId)
    if (!version || version.cardId !== cardId) return null
    return updateCard(
      cardId,
      {
        title: version.title,
        content: version.content,
        tags: version.tags,
        highlights: version.highlights,
      },
      '恢复历史版本',
    )
  }

  async function clearBoard(): Promise<ClearBoardResult | null> {
    const boardId = activeBoardId.value
    if (!boardId) return null

    let snapshots: {
      items: BoardItem[]
      connections: Connection[]
      cards: Card[]
      deletedCards: Card[]
      zones: BoardZone[]
    } | null = null

    try {
      snapshots = await db.transaction(
        'rw',
        db.cards,
        db.boardItems,
        db.connections,
        db.boardZones,
        async () => {
          const boardItems = await db.boardItems
            .where('boardId')
            .equals(boardId)
            .toArray()
          const boardConnections = await db.connections
            .where('boardId')
            .equals(boardId)
            .toArray()
          const boardZones = await db.boardZones
            .where('boardId')
            .equals(boardId)
            .toArray()
          const allItems = await db.boardItems.toArray()
          const currentCardIds = new Set(boardItems.map((item) => item.cardId))
          const referencedElsewhere = new Set(
            allItems
              .filter((item) => item.boardId !== boardId)
              .map((item) => item.cardId),
          )
          const uniqueCardIds = [...currentCardIds].filter(
            (cardId) => !referencedElsewhere.has(cardId),
          )
          const storedCards = (await db.cards.bulkGet(uniqueCardIds)).filter(
            (card): card is Card => card !== undefined && !card.isDeleted,
          )

          if (
            !boardItems.length &&
            !boardConnections.length &&
            !boardZones.length &&
            !storedCards.length
          ) {
            return null
          }

          const deletedAt = Date.now()
          const deletedCards = storedCards.map((card) => ({
            ...card,
            isDeleted: true as const,
            updatedAt: deletedAt,
          }))

          if (deletedCards.length) {
            await db.cards.bulkPut(deletedCards)
          }
          if (boardItems.length) {
            await db.boardItems.bulkDelete(boardItems.map((item) => item.id))
          }
          if (boardConnections.length) {
            await db.connections.bulkDelete(
              boardConnections.map((connection) => connection.id),
            )
          }
          if (boardZones.length) {
            await db.boardZones.bulkDelete(boardZones.map((zone) => zone.id))
          }

          return {
            items: boardItems.map((item) => plainRecord(item)),
            connections: boardConnections.map((connection) =>
              plainRecord(connection),
            ),
            cards: storedCards.map((card) => plainRecord(card)),
            deletedCards,
            zones: boardZones.map((zone) => plainRecord(zone)),
          }
        },
      )
    } catch (cause) {
      console.error('[card-canvas] Unable to clear board', cause)
      notifyFailure('清空白板失败，数据未改动。')
      return null
    }

    if (!snapshots) return null

    const removedItemIds = new Set(snapshots.items.map((item) => item.id))
    const removedConnectionIds = new Set(
      snapshots.connections.map((connection) => connection.id),
    )
    const removedCardIds = new Set(
      snapshots.deletedCards.map((card) => card.id),
    )

    function removeClearedRecords() {
      cards.value = cards.value.filter((card) => !removedCardIds.has(card.id))
      items.value = items.value.filter((item) => !removedItemIds.has(item.id))
      connections.value = connections.value.filter(
        (connection) => !removedConnectionIds.has(connection.id),
      )
      zones.value = []
      clearSelection()
      clearFilterTag()
      pulseItemId.value = null
    }

    removeClearedRecords()
    broadcastWorkspaceChange('all')

    const historyId = record({
      label: '清空白板',
      undo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.connections,
          db.boardZones,
          async () => {
            if (snapshots.cards.length) {
              await db.cards.bulkPut(snapshots.cards)
            }
            if (snapshots.items.length) {
              await db.boardItems.bulkPut(snapshots.items)
            }
            if (snapshots.connections.length) {
              await db.connections.bulkPut(snapshots.connections)
            }
            if (snapshots.zones.length) {
              await db.boardZones.bulkPut(snapshots.zones)
            }
          },
        )

        for (const card of snapshots.cards) replaceLocalCard(card)
        if (activeBoardId.value === boardId) {
          for (const item of snapshots.items) replaceLocalItem(item)
          for (const connection of snapshots.connections) {
            replaceLocalConnection(connection)
          }
          for (const zone of snapshots.zones) replaceLocalZone(zone)
        }
        broadcastWorkspaceChange('all')
      },
      redo: async () => {
        await db.transaction(
          'rw',
          db.cards,
          db.boardItems,
          db.connections,
          db.boardZones,
          async () => {
            if (snapshots.deletedCards.length) {
              await db.cards.bulkPut(snapshots.deletedCards)
            }
            if (snapshots.items.length) {
              await db.boardItems.bulkDelete(
                snapshots.items.map((item) => item.id),
              )
            }
            if (snapshots.connections.length) {
              await db.connections.bulkDelete(
                snapshots.connections.map((connection) => connection.id),
              )
            }
            if (snapshots.zones.length) {
              await db.boardZones.bulkDelete(
                snapshots.zones.map((zone) => zone.id),
              )
            }
          },
        )

        if (activeBoardId.value === boardId) removeClearedRecords()
        broadcastWorkspaceChange('all')
      },
    })

    if (!historyId) {
      throw new Error('无法创建清空白板的历史记录。')
    }

    return {
      cardCount: snapshots.deletedCards.length,
      itemCount: snapshots.items.length,
      connectionCount: snapshots.connections.length,
      historyId,
    }
  }

  // --- connections ---------------------------------------------------------

  async function createConnection(
    fromCardId: string,
    toCardId: string,
    label?: string,
  ): Promise<Connection | null> {
    const boardId = activeBoardId.value
    if (!boardId) return null
    if (fromCardId === toCardId) return null

    const hasFrom = items.value.some((item) => item.cardId === fromCardId)
    const hasTo = items.value.some((item) => item.cardId === toCardId)
    if (!hasFrom || !hasTo) return null

    if (
      connections.value.some((connection) =>
        isSameCardPair(connection, fromCardId, toCardId),
      )
    ) {
      useToastStore().push('这两张卡片之间已有连线。', {
        tone: 'info',
        timeout: 2500,
      })
      return null
    }

    const connection: Connection = {
      id: `connection-${crypto.randomUUID()}`,
      boardId,
      fromCardId,
      toCardId,
    }
    const normalizedLabel = label?.replace(/\s+/g, ' ').trim()
    if (normalizedLabel) connection.label = normalizedLabel
    const snapshot = plainRecord(connection)

    replaceLocalConnection(connection)
    selectConnection(connection.id)

    try {
      await db.connections.put(snapshot)
      broadcastWorkspaceChange('connections', boardId)
    } catch (cause) {
      removeLocalConnection(connection.id)
      if (selectedConnectionId.value === connection.id) {
        selectedConnectionId.value = null
      }

      console.error('[card-canvas] Unable to persist connection', cause)
      notifyFailure('连线未能写入本地库，已撤销。')
      return null
    }

    record({
      label: '建立连线',
      undo: async () => {
        await db.connections.delete(connection.id)
        removeLocalConnection(connection.id)
        if (selectedConnectionId.value === connection.id) {
          selectedConnectionId.value = null
        }
        broadcastWorkspaceChange('connections', boardId)
      },
      redo: async () => {
        await db.connections.put(snapshot)
        replaceLocalConnection(snapshot)
        selectConnection(snapshot.id)
        broadcastWorkspaceChange('connections', boardId)
      },
    })

    return connection
  }

  async function deleteConnection(connectionId: string): Promise<boolean> {
    const found = connections.value.find(
      (connection) => connection.id === connectionId,
    )
    if (!found) return false

    const connection = plainRecord(found)

    removeLocalConnection(connection.id)
    if (selectedConnectionId.value === connection.id) {
      selectedConnectionId.value = null
    }

    try {
      await db.connections.delete(connection.id)
      broadcastWorkspaceChange('connections', connection.boardId)
    } catch (cause) {
      replaceLocalConnection(connection)

      console.error('[card-canvas] Unable to delete connection', cause)
      notifyFailure('删除连线失败，已恢复。')
      return false
    }

    record({
      label: '删除连线',
      undo: async () => {
        await db.connections.put(connection)
        replaceLocalConnection(connection)
        selectConnection(connection.id)
        broadcastWorkspaceChange('connections', connection.boardId)
      },
      redo: async () => {
        await db.connections.delete(connection.id)
        removeLocalConnection(connection.id)
        if (selectedConnectionId.value === connection.id) {
          selectedConnectionId.value = null
        }
        broadcastWorkspaceChange('connections', connection.boardId)
      },
    })

    return true
  }

  async function updateConnectionLabel(
    connectionId: string,
    label: string,
  ): Promise<Connection | null> {
    const found = connections.value.find(
      (connection) => connection.id === connectionId,
    )
    if (!found) return null

    const normalized = label.trim() || undefined
    if (found.label === normalized) return found

    const before = plainRecord(found)
    const after: Connection = { ...before, label: normalized }
    if (normalized === undefined) delete after.label

    replaceLocalConnection(after)

    try {
      await db.connections.put(after)
      broadcastWorkspaceChange('connections', after.boardId)
    } catch (cause) {
      replaceLocalConnection(before)

      console.error('[card-canvas] Unable to update connection label', cause)
      notifyFailure('连线说明保存失败，已恢复。')
      return null
    }

    record({
      label: '编辑连线说明',
      undo: async () => {
        await db.connections.put(before)
        replaceLocalConnection(before)
        broadcastWorkspaceChange('connections', before.boardId)
      },
      redo: async () => {
        await db.connections.put(after)
        replaceLocalConnection(after)
        broadcastWorkspaceChange('connections', after.boardId)
      },
    })

    return after
  }

  // --- positioning ---------------------------------------------------------

  function nudgeItem(itemId: string, dx: number, dy: number) {
    const item = items.value.find((entry) => entry.id === itemId)
    if (!item) return Promise.resolve(false)

    return commitItemPosition(itemId, item.x + dx, item.y + dy)
  }

  async function commitItemPositions(
    positions: Array<{ itemId: string; x: number; y: number }>,
    historyLabel?: string,
  ): Promise<boolean> {
    const unique = new Map<string, { itemId: string; x: number; y: number }>()
    for (const position of positions) {
      if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) continue
      unique.set(position.itemId, position)
    }

    const changes = [...unique.values()].flatMap((position) => {
      const item = items.value.find((entry) => entry.id === position.itemId)
      if (!item || (item.x === position.x && item.y === position.y)) return []
      return [{ item, before: plainRecord(item), x: position.x, y: position.y }]
    })

    if (!changes.length) return true

    const after = changes.map((change) =>
      plainRecord({ ...change.item, x: change.x, y: change.y }),
    )
    const before = changes.map((change) => change.before)
    const boardId = after[0]?.boardId

    for (const item of after) replaceLocalItem(item)

    try {
      await db.transaction('rw', db.boardItems, async () => {
        await db.boardItems.bulkPut(after)
      })
      if (boardId) broadcastWorkspaceChange('items', boardId)
    } catch (cause) {
      for (const item of before) replaceLocalItem(item)
      console.error('[card-canvas] Unable to persist group positions', cause)
      notifyFailure('卡片位置保存失败，已恢复。', {
        label: '重试',
        run: () => {
          void commitItemPositions(
            after.map((item) => ({
              itemId: item.id,
              x: item.x,
              y: item.y,
            })),
          )
        },
      })
      return false
    }

    record({
      label: historyLabel ?? `移动 ${after.length} 张卡片`,
      undo: async () => {
        await db.transaction('rw', db.boardItems, async () => {
          await db.boardItems.bulkPut(before)
        })
        for (const item of before) replaceLocalItem(item)
        if (boardId) broadcastWorkspaceChange('items', boardId)
      },
      redo: async () => {
        await db.transaction('rw', db.boardItems, async () => {
          await db.boardItems.bulkPut(after)
        })
        for (const item of after) replaceLocalItem(item)
        if (boardId) broadcastWorkspaceChange('items', boardId)
      },
    })

    return true
  }

  async function commitItemPosition(itemId: string, x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false

    const item = items.value.find((entry) => entry.id === itemId)
    if (!item || (item.x === x && item.y === y)) return false

    const previous = { x: item.x, y: item.y }
    const moved = { ...item, x, y }

    replaceLocalItem(moved)

    try {
      await db.boardItems.update(itemId, { x, y })
      broadcastWorkspaceChange('items', item.boardId)
    } catch (cause) {
      replaceLocalItem(item)

      console.error(
        '[card-canvas] Unable to persist board item position',
        cause,
      )
      notifyFailure('卡片位置保存失败，已恢复。', {
        label: '重试',
        run: async () => {
          await commitItemPosition(itemId, x, y)
        },
      })
      return false
    }

    record({
      label: '移动卡片',
      undo: async () => {
        await db.boardItems.update(itemId, previous)
        replaceLocalItem({ ...item, ...previous })
        broadcastWorkspaceChange('items', item.boardId)
      },
      redo: async () => {
        await db.boardItems.update(itemId, { x, y })
        replaceLocalItem({ ...item, x, y })
        broadcastWorkspaceChange('items', item.boardId)
      },
    })

    return true
  }

  // --- history -------------------------------------------------------------

  async function undo() {
    if (applyingHistory) return
    const entry = past.value.at(-1)
    if (!entry) return

    applyingHistory = true
    past.value = past.value.slice(0, -1)

    try {
      await entry.undo()
      future.value = [...future.value, entry]
    } catch (cause) {
      past.value = [...past.value, entry]
      console.error('[card-canvas] Unable to undo', cause)
      notifyFailure(`撤销「${entry.label}」失败。`)
    } finally {
      applyingHistory = false
    }
  }

  async function redo() {
    if (applyingHistory) return
    const entry = future.value.at(-1)
    if (!entry) return

    applyingHistory = true
    future.value = future.value.slice(0, -1)

    try {
      await entry.redo()
      past.value = [...past.value, entry]
    } catch (cause) {
      future.value = [...future.value, entry]
      console.error('[card-canvas] Unable to redo', cause)
      notifyFailure(`重做「${entry.label}」失败。`)
    } finally {
      applyingHistory = false
    }
  }

  async function undoIfLatest(historyId: string) {
    if (past.value.at(-1)?.id !== historyId) return false
    await undo()
    return true
  }

  function clearHistory() {
    past.value = []
    future.value = []
  }

  // --- cross-tab sync ------------------------------------------------------

  function scheduleRefresh() {
    if (refreshTimer !== null) return

    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refreshFromDb()
    }, 80)
  }

  async function refreshFromDb() {
    const boardId = activeBoardId.value
    if (!boardId || status.value !== 'ready') return

    try {
      const [storedCards, storedItems, storedZones] = await Promise.all([
        db.cards.toArray(),
        db.boardItems.where('boardId').equals(boardId).toArray(),
        db.boardZones.where('boardId').equals(boardId).toArray(),
      ])

      if (activeBoardId.value !== boardId || status.value !== 'ready') return

      const liveCards = storedCards
        .filter((card) => !card.isDeleted)
        .map(normalizeCard)
      const liveCardIds = new Set(liveCards.map((card) => card.id))

      cards.value = liveCards
      items.value = storedItems
        .filter((item) => liveCardIds.has(item.cardId))
        .sort((a, b) => a.id.localeCompare(b.id))
      connections.value = await db.connections
        .where('boardId')
        .equals(boardId)
        .toArray()
      zones.value = storedZones
        .filter((zone) => !zone.isDeleted)
        .sort((a, b) => a.id.localeCompare(b.id))

      pruneSelectedItems()

      if (
        selectedConnectionId.value &&
        !connections.value.some(
          (connection) => connection.id === selectedConnectionId.value,
        )
      ) {
        selectedConnectionId.value = null
      }
    } catch (cause) {
      console.error('[card-canvas] Unable to refresh from another tab', cause)
    }
  }

  function handleVisibilityChange() {
    if (document.visibilityState === 'visible') scheduleRefresh()
  }

  function startSync() {
    if (syncStarted) return
    syncStarted = true

    unsubscribeSync = subscribeWorkspaceChange((change) => {
      if (change.type === 'boards') return
      if (!activeBoardId.value) return
      if (change.boardId && change.boardId !== activeBoardId.value) return
      clearHistory()
      scheduleRefresh()
    })

    document.addEventListener('visibilitychange', handleVisibilityChange)
  }

  function stopSync() {
    if (!syncStarted) return
    syncStarted = false
    unsubscribeSync?.()
    unsubscribeSync = null
    document.removeEventListener('visibilitychange', handleVisibilityChange)
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
  }

  // --- selection -----------------------------------------------------------

  function removeSelectedItem(itemId: string) {
    if (!selectedItemIds.value.has(itemId)) return

    const next = new Set(selectedItemIds.value)
    next.delete(itemId)
    selectedItemIds.value = next
  }

  function pruneSelectedItems() {
    const next = new Set(
      [...selectedItemIds.value].filter((itemId) =>
        items.value.some((item) => item.id === itemId),
      ),
    )
    if (next.size !== selectedItemIds.value.size) {
      selectedItemIds.value = next
    }
  }

  function selectItem(itemId: string) {
    selectItems([itemId])
  }

  function selectItems(itemIds: Iterable<string>) {
    const next = new Set(
      [...itemIds].filter((itemId) =>
        items.value.some((item) => item.id === itemId),
      ),
    )
    selectedItemIds.value = next
    selectedConnectionId.value = null
  }

  function selectConnection(connectionId: string) {
    selectedConnectionId.value = connectionId
    selectedItemIds.value = new Set()
  }

  function clearSelection() {
    selectedItemIds.value = new Set()
    selectedConnectionId.value = null
  }

  return {
    cards,
    items,
    connections,
    zones,
    entries,
    selectedItemIds,
    selectedItemId,
    selectedItems,
    selectedItem,
    landingItemId,
    activeFilterTag,
    pulseItemId,
    selectedConnectionId,
    selectedConnection,
    status,
    error,
    isHydrated,
    activeBoardId,
    canUndo,
    canRedo,
    undoLabel,
    redoLabel,
    initialize,
    loadBoard,
    refresh: refreshFromDb,
    startSync,
    stopSync,
    selectItem,
    selectItems,
    selectConnection,
    clearSelection,
    toggleFilterTag,
    clearFilterTag,
    pulseItem,
    commitItemPosition,
    commitItemPositions,
    nudgeItem,
    captureCard,
    updateCard,
    toggleCardTask,
    deferDailyTask,
    createZone,
    renameZone,
    moveZone,
    dissolveZone,
    placeCard,
    addCardToBoard,
    captureAndPlace,
    deleteCards,
    deleteCard,
    removeCardsFromBoard,
    removeCardFromBoard,
    restoreCard,
    purgeCard,
    restoreCardVersion,
    clearBoard,
    createConnection,
    deleteConnection,
    updateConnectionLabel,
    undo,
    redo,
    undoIfLatest,
    clearHistory,
  }
})
