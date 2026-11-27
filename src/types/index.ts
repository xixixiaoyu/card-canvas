/**
 * Core domain contracts.
 *
 * A Card is the source of truth. A BoardItem is only a spatial projection of
 * that card onto a board, which keeps content independent from layout.
 */
export interface Card {
  id: string
  title: string
  content: string
  tags: string[]
  createdAt: number
  updatedAt: number
  serverUpdatedAt?: string
  isDeleted?: boolean
  /** Permanent tombstone. Purged cards can never be restored or reimported. */
  purged?: boolean
  /** Presentation blocks persisted with the card. */
  highlights?: CardHighlight[]
}

export interface CardAttachment {
  id: string
  cardId: string
  fileName: string
  mimeType: string
  size: number
  width: number
  height: number
  dataUrl: string
  createdAt: number
  updatedAt: number
  serverUpdatedAt?: string
  isDeleted?: boolean
}

export interface BoardItem {
  id: string
  cardId: string
  boardId: string
  x: number
  y: number
  width?: number
  color?: string
  zoneId?: string
  updatedAt?: number
  serverUpdatedAt?: string
}

export type BoardZoneColor = 'amber' | 'sage' | 'sky' | 'rose'

export interface BoardZone {
  id: string
  boardId: string
  title: string
  color: BoardZoneColor
  createdAt: number
  updatedAt: number
  serverUpdatedAt?: string
  isDeleted?: boolean
}

export interface Board {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  serverUpdatedAt?: string
}

export interface Viewport {
  panX: number
  panY: number
  scale: number
}

export interface Connection {
  id: string
  boardId: string
  fromCardId: string
  toCardId: string
  label?: string
  updatedAt?: number
  serverUpdatedAt?: string
}

/** Presentation-only structure used by the phase-one card preview. */
export interface CardHighlight {
  order: string
  label: string
  text: string
}

/** Local-only recovery snapshot captured before a card content mutation. */
export interface CardVersion {
  id: string
  cardId: string
  title: string
  content: string
  tags: string[]
  highlights?: CardHighlight[]
  snapshotAt: number
}
