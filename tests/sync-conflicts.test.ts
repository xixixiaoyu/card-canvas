import { describe, expect, it } from 'vitest'
import { boardItemPayloadMatchesRemote } from '../src/lib/sync/conflicts'

const payload = {
  cardId: 'card-a',
  boardId: 'board-main',
  x: 120,
  y: 80,
  width: 420,
  color: undefined,
  zoneId: 'zone-a',
}

const remote = {
  id: 'projection-a',
  card_id: 'card-a',
  board_id: 'board-main',
  x: 120,
  y: 80,
  width: 420,
  color: null,
  zone_id: 'zone-a',
  is_deleted: false,
}

describe('legacy sync conflicts', () => {
  it('recognises an identical legacy board-item projection', () => {
    expect(
      boardItemPayloadMatchesRemote(
        {
          recordId: 'projection-a',
          operation: 'upsert',
          payload,
        },
        remote,
      ),
    ).toBe(true)
  })

  it('still reports a real position or zone difference', () => {
    expect(
      boardItemPayloadMatchesRemote(
        {
          recordId: 'projection-a',
          operation: 'upsert',
          payload: { ...payload, x: 121 },
        },
        remote,
      ),
    ).toBe(false)
    expect(
      boardItemPayloadMatchesRemote(
        {
          recordId: 'projection-a',
          operation: 'upsert',
          payload: { ...payload, zoneId: 'zone-b' },
        },
        remote,
      ),
    ).toBe(false)
  })

  it('matches a tombstone only when the remote row is also deleted', () => {
    expect(
      boardItemPayloadMatchesRemote(
        {
          recordId: 'projection-a',
          operation: 'delete',
          payload,
        },
        { ...remote, is_deleted: true },
      ),
    ).toBe(true)
    expect(
      boardItemPayloadMatchesRemote(
        {
          recordId: 'projection-a',
          operation: 'delete',
          payload,
        },
        remote,
      ),
    ).toBe(false)
  })
})
