import type { CardHighlight } from '../types'

const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u
const MAX_HIGHLIGHTS = 100

export function isRecordId(value: unknown): value is string {
  return typeof value === 'string' && RECORD_ID_PATTERN.test(value)
}

function highlightFrom(value: unknown): CardHighlight | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  if (
    typeof source.order !== 'string' ||
    typeof source.label !== 'string' ||
    typeof source.text !== 'string'
  ) {
    return null
  }

  return {
    order: source.order.slice(0, 32),
    label: source.label.slice(0, 200),
    text: source.text.slice(0, 4000),
  }
}

export function parseCardHighlights(
  value: unknown,
  strict = false,
): CardHighlight[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    if (strict) throw new Error('备份中的卡片重点格式无效')
    return undefined
  }

  const highlights: CardHighlight[] = []
  const seenOrders = new Set<string>()
  for (const candidate of value) {
    const highlight = highlightFrom(candidate)
    if (!highlight) {
      if (strict) throw new Error('备份中的卡片重点格式无效')
      continue
    }
    if (seenOrders.has(highlight.order)) {
      if (strict) throw new Error('备份中的卡片重点编号重复')
      continue
    }
    seenOrders.add(highlight.order)
    highlights.push(highlight)
    if (highlights.length >= MAX_HIGHLIGHTS) break
  }

  return highlights.length ? highlights : undefined
}
