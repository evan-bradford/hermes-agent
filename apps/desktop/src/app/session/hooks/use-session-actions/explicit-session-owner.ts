import type { ProfileScope } from '@/hermes'
import { normalizeProfileKey } from '@/store/profile'
import type { SessionOwnerScope } from '@/store/session-request-router'
import type { SessionInfo } from '@/types/hermes'

/**
 * An owner a stored-session probe must not widen: an exact route (connection +
 * profile) or a bare profile forwarded from the row that owns the session (the
 * sidebar / tile row's own stamp). Both are fail-closed: when the owner's own
 * read misses, the probe never borrows a same-id row, and that row's
 * workspace, from another connection or profile.
 */
export interface ExplicitSessionOwner {
  /** Profile a cached row must be stamped with to be considered at all. */
  cacheProfile?: string
  /** Whether the best cached row can stand in for the by-id read. */
  owns: (row: SessionInfo) => boolean
  /** REST scope of the by-id read. */
  scope: ProfileScope
  /** Ownership stamped onto the by-id result before it is cached. */
  stamp: Pick<SessionInfo, 'connection_id' | 'profile'>
}

/** A row stamped with `profile`; any row when no profile is required. */
export function rowStampedForProfile(row: SessionInfo, profile?: string): boolean {
  if (profile === undefined) {
    return true
  }

  return Boolean(row.profile?.trim()) && normalizeProfileKey(row.profile) === normalizeProfileKey(profile)
}

export function explicitSessionOwner(owner: SessionOwnerScope): ExplicitSessionOwner | undefined {
  if (typeof owner === 'string') {
    if (!owner.trim()) {
      return undefined
    }

    const profile = normalizeProfileKey(owner)

    return {
      cacheProfile: profile,
      owns: row => rowStampedForProfile(row, profile),
      scope: profile,
      stamp: { profile }
    }
  }

  if (!owner) {
    return undefined
  }

  return {
    owns: row =>
      row.connection_id === owner.connectionId &&
      (!row.profile || normalizeProfileKey(row.profile) === normalizeProfileKey(owner.profile)),
    scope: { connectionId: owner.connectionId, profile: owner.targetProfile || owner.profile },
    stamp: { connection_id: owner.connectionId, profile: normalizeProfileKey(owner.profile) }
  }
}
