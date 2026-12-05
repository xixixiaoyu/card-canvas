import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../src/db'
import { SYNC_META_KEYS } from '../src/lib/sync/types'
import { useBoardStore } from '../src/stores/board'
import type { Board } from '../src/types'

const boards: Board[] = [
  {
    id: 'board-isolation-b',
    name: '隔离 B',
    createdAt: 2,
    updatedAt: 2,
  },
  {
    id: 'board-isolation-c',
    name: '隔离 C',
    createdAt: 3,
    updatedAt: 3,
  },
]

describe('board and card isolation', () => {
  beforeEach(async () => {
    localStorage.clear()
    await db.delete()
    setActivePinia(createPinia())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await db.delete()
  })

  it('keeps same-titled cards, edits and connections inside their own boards', async () => {
    const board = useBoardStore()
    await board.initialize('board-main')
    await db.boards.bulkPut(boards)

    await board.loadBoard('board-isolation-b')
    const b1 = await board.captureAndPlace(
      { title: '同名卡片', content: 'B 内容', tags: ['Board/B'] },
      'board-isolation-b',
      { x: 10, y: 10 },
    )
    const b2 = await board.captureAndPlace(
      { title: 'B 第二张', content: '只在 B', tags: ['Board/B'] },
      'board-isolation-b',
      { x: 500, y: 10 },
    )
    const bConnection = await board.createConnection(b1.card.id, b2.card.id)

    await board.loadBoard('board-isolation-c')
    const c1 = await board.captureAndPlace(
      { title: '同名卡片', content: 'C 内容', tags: ['Board/C'] },
      'board-isolation-c',
      { x: 20, y: 20 },
    )

    expect(b1.card.id).not.toBe(c1.card.id)
    expect(board.entries.map((entry) => entry.card.content)).toEqual(['C 内容'])
    expect(board.connections).toHaveLength(0)

    await board.updateCard(b1.card.id, {
      title: b1.card.title,
      content: 'B 更新',
      tags: b1.card.tags,
    })
    expect((await db.cards.get(c1.card.id))?.content).toBe('C 内容')
    expect((await db.cards.get(b1.card.id))?.content).toBe('B 更新')

    await board.loadBoard('board-main')
    expect(board.entries).toHaveLength(3)
    expect(board.entries.some((entry) => entry.card.title === '同名卡片')).toBe(
      false,
    )
    expect(board.connections).toHaveLength(0)

    await board.loadBoard('board-isolation-b')
    expect(board.entries.map((entry) => entry.card.title).sort()).toEqual([
      'B 第二张',
      '同名卡片',
    ])
    expect(board.connections.map((connection) => connection.id)).toEqual([
      bConnection?.id,
    ])
    expect(
      board.entries.find((entry) => entry.card.id === b1.card.id)?.card.content,
    ).toBe('B 更新')

    await board.loadBoard('board-isolation-c')
    expect(
      board.entries.find((entry) => entry.card.id === c1.card.id)?.card.content,
    ).toBe('C 内容')

    expect(
      await db.boardItems.where('boardId').equals('board-isolation-b').count(),
    ).toBe(2)
    expect(
      await db.boardItems.where('boardId').equals('board-isolation-c').count(),
    ).toBe(1)
  })

  it('never applies a delayed refresh from the previously active board', async () => {
    const board = useBoardStore()
    await board.initialize('board-main')
    await db.boards.bulkPut(boards)

    const a1 = await board.captureAndPlace(
      { title: 'A1', content: '', tags: [] },
      'board-main',
      { x: 0, y: 0 },
    )
    const a2 = await board.captureAndPlace(
      { title: 'A2', content: '', tags: [] },
      'board-main',
      { x: 500, y: 0 },
    )
    await board.createConnection(a1.card.id, a2.card.id)
    await board.createZone({
      title: 'A 区域',
      color: 'amber',
      itemIds: [a1.item.id, a2.item.id],
    })

    await board.loadBoard('board-isolation-b')
    const b1 = await board.captureAndPlace(
      { title: 'B1', content: '', tags: [] },
      'board-isolation-b',
      { x: 0, y: 0 },
    )
    const b2 = await board.captureAndPlace(
      { title: 'B2', content: '', tags: [] },
      'board-isolation-b',
      { x: 500, y: 0 },
    )
    const bConnection = await board.createConnection(b1.card.id, b2.card.id)
    const bZone = await board.createZone({
      title: 'B 区域',
      color: 'sky',
      itemIds: [b1.item.id, b2.item.id],
    })

    await board.loadBoard('board-main')
    const connectionGate: { release: (() => void) | null } = { release: null }
    const connectionRead = new Promise<void>((resolve) => {
      connectionGate.release = resolve
    })
    let whereReadStarted: (() => void) | null = null
    const whereStarted = new Promise<void>((resolve) => {
      whereReadStarted = resolve
    })
    const originalWhere = db.connections.where.bind(db.connections)
    let delayed = false
    vi.spyOn(db.connections, 'where').mockImplementation(((field: string) => {
      if (field === 'boardId' && !delayed) {
        delayed = true
        whereReadStarted?.()
        return {
          equals: () => ({
            toArray: async () => {
              await connectionRead
              return originalWhere(field as never)
                .equals('board-main')
                .toArray()
            },
          }),
        }
      }
      return originalWhere(field as never)
    }) as typeof db.connections.where)

    const refreshing = board.refresh()
    await whereStarted
    await board.loadBoard('board-isolation-b')
    connectionGate.release?.()
    await refreshing

    expect(board.activeBoardId).toBe('board-isolation-b')
    expect(board.connections.map((entry) => entry.id)).toEqual([
      bConnection?.id,
    ])
    expect(board.zones.map((entry) => entry.id)).toEqual([bZone?.id])
    expect(board.entries.every((entry) => entry.card.content === '')).toBe(true)
  })

  it('reloads a board without claiming cards from another board', async () => {
    const board = useBoardStore()
    await board.initialize('board-main')
    await db.boards.bulkPut(boards)

    await board.loadBoard('board-isolation-b')
    await board.captureAndPlace(
      { title: 'B 专属', content: '', tags: [] },
      'board-isolation-b',
      { x: 0, y: 0 },
    )
    await board.loadBoard('board-isolation-c')
    await board.captureAndPlace(
      { title: 'C 专属', content: '', tags: [] },
      'board-isolation-c',
      { x: 0, y: 0 },
    )

    setActivePinia(createPinia())
    const reloaded = useBoardStore()
    await reloaded.initialize('board-isolation-c')

    expect(reloaded.entries.map((entry) => entry.card.title)).toEqual([
      'C 专属',
    ])
    expect(
      await db.boardItems.where('boardId').equals('board-isolation-b').count(),
    ).toBe(1)
    expect(
      await db.boardItems.where('boardId').equals('board-isolation-c').count(),
    ).toBe(1)
  })

  it('keeps cloud cards hidden until their real board projection arrives', async () => {
    await db.open()
    await db.boards.bulkPut(boards)
    await db.syncMeta.put({
      key: SYNC_META_KEYS.ownerId,
      value: 'cloud-owner',
    })
    await db.cards.put({
      id: 'card-partial-cloud-sync',
      title: '价值观卡片',
      content: '只在价值观白板',
      tags: ['心理学'],
      createdAt: 1,
      updatedAt: 1,
    })

    const board = useBoardStore()
    await board.initialize('board-isolation-c')

    expect(board.entries).toHaveLength(0)
    expect(
      await db.boardItems
        .where('cardId')
        .equals('card-partial-cloud-sync')
        .count(),
    ).toBe(0)

    await db.boardItems.put({
      id: 'projection-values-only',
      cardId: 'card-partial-cloud-sync',
      boardId: 'board-isolation-b',
      x: 24,
      y: 32,
      width: 420,
    })

    await board.refresh()
    expect(board.entries).toHaveLength(0)

    await board.loadBoard('board-isolation-b')
    expect(board.entries.map((entry) => entry.card.title)).toEqual([
      '价值观卡片',
    ])
  })
})
