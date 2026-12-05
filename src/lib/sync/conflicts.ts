import type { RemoteRow } from './mapping'
import type { SyncOutboxRecord } from './types'

function optionalValue(value: unknown) {
  return value === null ? undefined : value
}

/**
 * Legacy board-item outbox entries had no server baseline. If the remote row
 * already contains the exact same projection, it is a migration artifact
 * rather than a real edit conflict.
 */
export function boardItemPayloadMatchesRemote(
  entry: Pick<SyncOutboxRecord, 'recordId' | 'operation' | 'payload'>,
  remote: RemoteRow,
) {
  if (remote.id !== entry.recordId) return false
  const localDeleted =
    entry.operation === 'delete' || entry.payload.isDeleted === true
  const remoteDeleted = remote.is_deleted === true
  if (localDeleted || remoteDeleted) return localDeleted === remoteDeleted

  const source = entry.payload
  return (
    source.cardId === remote.card_id &&
    source.boardId === remote.board_id &&
    source.x === remote.x &&
    source.y === remote.y &&
    optionalValue(source.width) === optionalValue(remote.width) &&
    optionalValue(source.color) === optionalValue(remote.color) &&
    optionalValue(source.zoneId) === optionalValue(remote.zone_id)
  )
}
