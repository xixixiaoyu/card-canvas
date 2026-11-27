import { db } from '../db'
import type {
  Board,
  BoardItem,
  BoardZone,
  BoardZoneColor,
  Card,
  CardAttachment,
  CardVersion,
  Connection,
} from '../types'
import { isRecordId, parseCardHighlights } from './record-validation'
import { normalizeTags } from './tags'

const DEFAULT_CARD_WIDTH = 420

export interface BackupPayload {
  app: 'card-canvas'
  version: 4
  exportedAt: string
  cards: Card[]
  boardItems: BoardItem[]
  connections: Connection[]
  boards: Board[]
  boardZones: BoardZone[]
  cardVersions: CardVersion[]
  attachments: CardAttachment[]
}

export interface BackupCounts {
  cards: number
  boardItems: number
  connections: number
  boards: number
  boardZones: number
  cardVersions: number
  attachments: number
}

export interface BackupImportCounts extends BackupCounts {
  skipped: BackupCounts
}

export type BackupImportMode = 'merge' | 'overwrite'

const EMPTY_COUNTS: BackupCounts = {
  cards: 0,
  boardItems: 0,
  connections: 0,
  boards: 0,
  boardZones: 0,
  cardVersions: 0,
  attachments: 0,
}

interface TimedRecord {
  updatedAt?: number
}

function newerImport(
  incoming: TimedRecord,
  existing: TimedRecord | undefined,
  mode: BackupImportMode,
) {
  if (!existing || mode === 'overwrite') return true
  return (incoming.updatedAt ?? 0) > (existing.updatedAt ?? 0)
}

function importCard(
  incoming: Card,
  existing: Card | undefined,
  mode: BackupImportMode,
) {
  if (incoming.purged) {
    return !existing?.purged || incoming.updatedAt > existing.updatedAt
  }
  if (existing?.purged) {
    return false
  }
  if (!existing || mode === 'overwrite') return true
  if (existing.isDeleted && !incoming.isDeleted) return false
  return incoming.updatedAt > existing.updatedAt
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function serverTimestamp(value: unknown) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? value
    : undefined
}

function requireRecordId(value: unknown, message: string) {
  if (!isRecordId(value)) throw new Error(message)
  return value
}

function parseCard(value: unknown): Card {
  if (!isRecord(value)) throw new Error('备份中的卡片格式无效')
  const id = requireRecordId(value.id, '备份中的卡片 id 无效')
  if (typeof value.title !== 'string') throw new Error('备份中的卡片缺少标题')
  if (typeof value.content !== 'string') throw new Error('备份中的卡片缺少正文')

  const now = Date.now()
  const purged = value.purged === true
  const deleted = purged || value.isDeleted === true

  return {
    id,
    title: purged ? '' : value.title,
    content: purged ? '' : value.content,
    tags:
      !purged && Array.isArray(value.tags)
        ? normalizeTags(value.tags.filter(isString))
        : [],
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : now,
    updatedAt: isFiniteNumber(value.updatedAt)
      ? value.updatedAt
      : isFiniteNumber(value.createdAt)
        ? value.createdAt
        : 0,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
    isDeleted: deleted ? true : undefined,
    purged: purged ? true : undefined,
    highlights: purged
      ? undefined
      : parseCardHighlights(value.highlights, true),
  }
}

function parseBoardItem(value: unknown): BoardItem {
  if (!isRecord(value)) throw new Error('备份中的投影格式无效')
  const id = requireRecordId(value.id, '备份中的投影 id 无效')
  const cardId = requireRecordId(value.cardId, '备份中的投影 cardId 无效')
  const boardId = requireRecordId(value.boardId, '备份中的投影 boardId 无效')
  if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) {
    throw new Error('备份中的投影坐标无效')
  }

  return {
    id,
    cardId,
    boardId,
    x: value.x,
    y: value.y,
    width: isFiniteNumber(value.width) ? value.width : undefined,
    color: typeof value.color === 'string' ? value.color : undefined,
    zoneId: isRecordId(value.zoneId) ? value.zoneId : undefined,
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : undefined,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
  }
}

function plainItemWithoutZone(item: BoardItem): BoardItem {
  const repaired = { ...item }
  delete repaired.zoneId
  return repaired
}

const BOARD_ZONE_COLORS: BoardZoneColor[] = ['amber', 'sage', 'sky', 'rose']

function parseBoardZone(value: unknown): BoardZone {
  if (!isRecord(value)) throw new Error('备份中的区域格式无效')
  const id = requireRecordId(value.id, '备份中的区域 id 无效')
  const boardId = requireRecordId(value.boardId, '备份中的区域 boardId 无效')

  const now = Date.now()
  const color = BOARD_ZONE_COLORS.includes(value.color as BoardZoneColor)
    ? (value.color as BoardZoneColor)
    : 'amber'

  return {
    id,
    boardId,
    title:
      typeof value.title === 'string' && value.title.trim()
        ? value.title.trim()
        : '未命名区域',
    color,
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : now,
    updatedAt: isFiniteNumber(value.updatedAt)
      ? value.updatedAt
      : isFiniteNumber(value.createdAt)
        ? value.createdAt
        : 0,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
    isDeleted: value.isDeleted === true ? true : undefined,
  }
}

function parseBoard(value: unknown): Board {
  if (!isRecord(value)) throw new Error('备份中的白板格式无效')
  const id = requireRecordId(value.id, '备份中的白板 id 无效')
  if (typeof value.name !== 'string') throw new Error('备份中的白板缺少名称')

  const now = Date.now()

  return {
    id,
    name: value.name.trim() || '未命名白板',
    createdAt: isFiniteNumber(value.createdAt) ? value.createdAt : now,
    updatedAt: isFiniteNumber(value.updatedAt)
      ? value.updatedAt
      : isFiniteNumber(value.createdAt)
        ? value.createdAt
        : 0,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
  }
}

function parseConnection(value: unknown): Connection {
  if (!isRecord(value)) throw new Error('备份中的连线格式无效')
  const id = requireRecordId(value.id, '备份中的连线 id 无效')
  const boardId = requireRecordId(value.boardId, '备份中的连线 boardId 无效')
  const fromCardId = requireRecordId(value.fromCardId, '备份中的连线起点无效')
  const toCardId = requireRecordId(value.toCardId, '备份中的连线终点无效')

  return {
    id,
    boardId,
    fromCardId,
    toCardId,
    label: typeof value.label === 'string' ? value.label : undefined,
    updatedAt: isFiniteNumber(value.updatedAt) ? value.updatedAt : undefined,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
  }
}

function parseCardVersion(value: unknown): CardVersion {
  if (!isRecord(value)) throw new Error('备份中的历史版本格式无效')
  const id = requireRecordId(value.id, '备份中的历史版本 id 无效')
  const cardId = requireRecordId(value.cardId, '备份中的历史版本 cardId 无效')
  if (typeof value.title !== 'string' || typeof value.content !== 'string') {
    throw new Error('备份中的历史版本内容无效')
  }
  if (!isFiniteNumber(value.snapshotAt)) {
    throw new Error('备份中的历史版本时间无效')
  }

  return {
    id,
    cardId,
    title: value.title,
    content: value.content,
    tags: Array.isArray(value.tags)
      ? normalizeTags(value.tags.filter(isString))
      : [],
    highlights: parseCardHighlights(value.highlights, true),
    snapshotAt: value.snapshotAt,
  }
}

function parseAttachment(value: unknown): CardAttachment {
  if (!isRecord(value)) throw new Error('备份中的图片附件格式无效')
  const id = requireRecordId(value.id, '备份中的图片附件 id 无效')
  const cardId = requireRecordId(value.cardId, '备份中的图片附件 cardId 无效')
  if (
    typeof value.fileName !== 'string' ||
    typeof value.mimeType !== 'string' ||
    typeof value.dataUrl !== 'string'
  ) {
    throw new Error('备份中的图片附件内容无效')
  }
  if (
    !value.mimeType.startsWith('image/') ||
    !value.dataUrl.startsWith('data:image/')
  ) {
    throw new Error('备份中的图片附件类型无效')
  }
  if (
    !isFiniteNumber(value.size) ||
    !isFiniteNumber(value.width) ||
    !isFiniteNumber(value.height) ||
    !isFiniteNumber(value.createdAt) ||
    !isFiniteNumber(value.updatedAt)
  ) {
    throw new Error('备份中的图片附件元数据无效')
  }

  return {
    id,
    cardId,
    fileName: value.fileName,
    mimeType: value.mimeType,
    size: value.size,
    width: value.width,
    height: value.height,
    dataUrl: value.dataUrl,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    serverUpdatedAt: serverTimestamp(value.serverUpdatedAt),
    isDeleted: value.isDeleted === true ? true : undefined,
  }
}

/** Build a portable snapshot of every durable table. */
export async function createBackup(): Promise<BackupPayload> {
  const [
    cards,
    boardItems,
    connections,
    boards,
    boardZones,
    cardVersions,
    attachments,
  ] = await Promise.all([
    db.cards.toArray(),
    db.boardItems.toArray(),
    db.connections.toArray(),
    db.boards.toArray(),
    db.boardZones.toArray(),
    db.cardVersions.toArray(),
    db.attachments.toArray(),
  ])

  return {
    app: 'card-canvas',
    version: 4,
    exportedAt: new Date().toISOString(),
    cards,
    boardItems,
    connections,
    boards,
    boardZones,
    cardVersions,
    attachments,
  }
}

export function backupFileName(date = new Date()) {
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-')

  return `card-canvas-backup-${stamp}.json`
}

/**
 * Validate and safely merge a backup. Newer records win, and an existing local
 * tombstone is never resurrected by an older live copy.
 */
export async function importBackupText(
  text: string,
  fallbackBoardId?: string,
  mode: BackupImportMode = 'merge',
): Promise<BackupImportCounts> {
  let raw: unknown

  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('文件不是有效的 JSON')
  }

  if (!isRecord(raw)) throw new Error('备份根节点格式无效')
  if (raw.app !== 'card-canvas') throw new Error('不是 Card Canvas 备份')
  if (!Array.isArray(raw.cards)) throw new Error('备份缺少 cards')
  if (!Array.isArray(raw.boardItems)) throw new Error('备份缺少 boardItems')
  if (raw.connections !== undefined && !Array.isArray(raw.connections)) {
    throw new Error('备份中的 connections 格式无效')
  }
  if (raw.boards !== undefined && !Array.isArray(raw.boards)) {
    throw new Error('备份中的 boards 格式无效')
  }
  if (raw.boardZones !== undefined && !Array.isArray(raw.boardZones)) {
    throw new Error('备份中的 boardZones 格式无效')
  }
  if (raw.cardVersions !== undefined && !Array.isArray(raw.cardVersions)) {
    throw new Error('备份中的 cardVersions 格式无效')
  }
  if (raw.attachments !== undefined && !Array.isArray(raw.attachments)) {
    throw new Error('备份中的 attachments 格式无效')
  }

  const cards = raw.cards.map(parseCard)
  const boardItems = raw.boardItems.map(parseBoardItem)
  const connections = (raw.connections ?? []).map(parseConnection)
  const boards = (raw.boards ?? []).map(parseBoard)
  const boardZones = (raw.boardZones ?? []).map(parseBoardZone)
  const cardVersions = (raw.cardVersions ?? []).map(parseCardVersion)
  const attachments = (raw.attachments ?? []).map(parseAttachment)
  let importedBoardItems = boardItems
  const skipped = { ...EMPTY_COUNTS }

  await db.transaction(
    'rw',
    [
      db.cards,
      db.boardItems,
      db.connections,
      db.boards,
      db.boardZones,
      db.cardVersions,
      db.attachments,
    ],
    async () => {
      const existingBoards = await db.boards.bulkGet(
        boards.map((board) => board.id),
      )
      const boardsById = new Map(
        existingBoards.flatMap((board) =>
          board ? [[board.id, board] as const] : [],
        ),
      )
      const acceptedBoards = boards.filter((board) =>
        newerImport(board, boardsById.get(board.id), mode),
      )
      skipped.boards += boards.length - acceptedBoards.length
      if (acceptedBoards.length) await db.boards.bulkPut(acceptedBoards)

      const existingZones = await db.boardZones.bulkGet(
        boardZones.map((zone) => zone.id),
      )
      const zonesById = new Map(
        existingZones.flatMap((zone) =>
          zone ? [[zone.id, zone] as const] : [],
        ),
      )
      const storedBoards = await db.boards.toArray()
      const storedBoardIds = new Set(storedBoards.map((board) => board.id))
      const acceptedZones = boardZones.filter(
        (zone) =>
          storedBoardIds.has(zone.boardId) &&
          !zone.isDeleted &&
          newerImport(zone, zonesById.get(zone.id), mode),
      )
      skipped.boardZones += boardZones.length - acceptedZones.length
      if (acceptedZones.length) await db.boardZones.bulkPut(acceptedZones)

      const existingCards = await db.cards.bulkGet(cards.map((card) => card.id))
      const cardsById = new Map(
        existingCards.flatMap((card) =>
          card ? [[card.id, card] as const] : [],
        ),
      )
      const acceptedCards = cards.filter((card) =>
        importCard(card, cardsById.get(card.id), mode),
      )
      skipped.cards += cards.length - acceptedCards.length
      if (acceptedCards.length) await db.cards.bulkPut(acceptedCards)

      const purgedCardIds = acceptedCards
        .filter((card) => card.purged)
        .map((card) => card.id)
      for (const cardId of purgedCardIds) {
        await db.attachments.where('cardId').equals(cardId).delete()
        await db.boardItems.where('cardId').equals(cardId).delete()
        await db.cardVersions.where('cardId').equals(cardId).delete()
        const [outgoing, incoming] = await Promise.all([
          db.connections.where('fromCardId').equals(cardId).toArray(),
          db.connections.where('toCardId').equals(cardId).toArray(),
        ])
        await db.connections.bulkDelete([
          ...new Set(
            [...outgoing, ...incoming].map((connection) => connection.id),
          ),
        ])
      }

      const storedCards = await db.cards.toArray()
      const storedCardsById = new Map(
        storedCards.map((card) => [card.id, card]),
      )
      const liveCardIds = new Set(
        storedCards.filter((card) => !card.isDeleted).map((card) => card.id),
      )
      const storedZones = await db.boardZones.toArray()
      const liveZonesById = new Map(
        storedZones
          .filter((zone) => !zone.isDeleted)
          .map((zone) => [zone.id, zone]),
      )

      const existingItems = await db.boardItems.bulkGet(
        boardItems.map((item) => item.id),
      )
      const itemsById = new Map(
        existingItems.flatMap((item) =>
          item ? [[item.id, item] as const] : [],
        ),
      )
      const acceptedItems = boardItems.flatMap((item) => {
        if (
          !liveCardIds.has(item.cardId) ||
          !newerImport(item, itemsById.get(item.id), mode)
        ) {
          return []
        }

        const zone = item.zoneId ? liveZonesById.get(item.zoneId) : undefined
        if (item.zoneId && zone?.boardId !== item.boardId) {
          const repaired = plainItemWithoutZone(item)
          return [repaired]
        }
        return [item]
      })
      skipped.boardItems += boardItems.length - acceptedItems.length

      const existingConnections = await db.connections.bulkGet(
        connections.map((connection) => connection.id),
      )
      const connectionsById = new Map(
        existingConnections.flatMap((connection) =>
          connection ? [[connection.id, connection] as const] : [],
        ),
      )
      const acceptedConnections = connections.filter(
        (connection) =>
          liveCardIds.has(connection.fromCardId) &&
          liveCardIds.has(connection.toCardId) &&
          newerImport(connection, connectionsById.get(connection.id), mode),
      )
      skipped.connections += connections.length - acceptedConnections.length

      const existingVersions = await db.cardVersions.bulkGet(
        cardVersions.map((version) => version.id),
      )
      const versionsById = new Set(
        existingVersions.flatMap((version) => (version ? [version.id] : [])),
      )
      const acceptedVersions = cardVersions.filter(
        (version) =>
          storedCardsById.has(version.cardId) &&
          !storedCardsById.get(version.cardId)?.purged &&
          (mode === 'overwrite' || !versionsById.has(version.id)),
      )
      skipped.cardVersions += cardVersions.length - acceptedVersions.length

      const existingAttachments = await db.attachments.bulkGet(
        attachments.map((attachment) => attachment.id),
      )
      const attachmentsById = new Map(
        existingAttachments.flatMap((attachment) =>
          attachment ? [[attachment.id, attachment] as const] : [],
        ),
      )
      const acceptedAttachments = attachments.filter(
        (attachment) =>
          storedCardsById.has(attachment.cardId) &&
          !storedCardsById.get(attachment.cardId)?.purged &&
          newerImport(attachment, attachmentsById.get(attachment.id), mode),
      )
      skipped.attachments += attachments.length - acceptedAttachments.length

      const allItems = await db.boardItems.toArray()
      const projectedCardIds = new Set(
        [...allItems, ...acceptedItems].map((item) => item.cardId),
      )
      const fallbackItems: BoardItem[] = []

      if (fallbackBoardId) {
        const targetItems = [...allItems, ...acceptedItems].filter(
          (item) => item.boardId === fallbackBoardId,
        )
        const baseX = targetItems.length
          ? Math.max(
              ...targetItems.map(
                (item) => item.x + (item.width ?? DEFAULT_CARD_WIDTH),
              ),
            ) + 120
          : 0
        const baseY = targetItems.length
          ? Math.min(...targetItems.map((item) => item.y))
          : -150

        for (const card of acceptedCards) {
          if (card.isDeleted || projectedCardIds.has(card.id)) continue
          projectedCardIds.add(card.id)
          fallbackItems.push({
            id: `projection-${crypto.randomUUID()}`,
            cardId: card.id,
            boardId: fallbackBoardId,
            x: baseX + (fallbackItems.length % 2) * 460,
            y: baseY + Math.floor(fallbackItems.length / 2) * 340,
            width: DEFAULT_CARD_WIDTH,
            updatedAt: Date.now(),
          })
        }
      }

      importedBoardItems = [...acceptedItems, ...fallbackItems]
      if (importedBoardItems.length) {
        await db.boardItems.bulkPut(importedBoardItems)
      }
      if (acceptedConnections.length) {
        await db.connections.bulkPut(acceptedConnections)
      }
      if (acceptedVersions.length) {
        await db.cardVersions.bulkPut(acceptedVersions)
      }
      if (acceptedAttachments.length) {
        await db.attachments.bulkPut(acceptedAttachments)
      }
    },
  )

  return {
    cards: cards.length - skipped.cards,
    boardItems: importedBoardItems.length,
    connections: connections.length - skipped.connections,
    boards: boards.length - skipped.boards,
    boardZones: boardZones.length - skipped.boardZones,
    cardVersions: cardVersions.length - skipped.cardVersions,
    attachments: attachments.length - skipped.attachments,
    skipped,
  }
}

export async function importBackupFile(
  file: File,
  fallbackBoardId?: string,
  mode: BackupImportMode = 'merge',
) {
  return importBackupText(await file.text(), fallbackBoardId, mode)
}

/** Trigger a browser download for a backup snapshot. */
export async function downloadBackup() {
  const payload = await createBackup()
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json',
  })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')

  anchor.href = url
  anchor.download = backupFileName()
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()

  setTimeout(() => URL.revokeObjectURL(url), 0)

  return {
    cards: payload.cards.length,
    boardItems: payload.boardItems.length,
    connections: payload.connections.length,
    boards: payload.boards.length,
    boardZones: payload.boardZones.length,
    cardVersions: payload.cardVersions.length,
    attachments: payload.attachments.length,
  }
}
