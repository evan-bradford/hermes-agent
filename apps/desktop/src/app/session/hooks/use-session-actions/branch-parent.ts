import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import type { SessionInfo } from '@/types/hermes'

import { cachedSessionRow, resolveStoredSession } from './utils'

export interface BranchParent {
  /** Profile the branch is created on: the forwarded owner, else the parent row's own stamp. */
  profile?: string
  /** The parent row whose cwd and connection route the branch inherits. */
  stored?: SessionInfo
}

/**
 * The parent row a stored-session branch copies its workspace and owner from.
 *
 * A forwarded owner profile (the sidebar or tile row's own stamp) is
 * fail-closed: two profiles can hold the same session id, and borrowing the
 * other one's row would create the branch with that profile's workspace. Only
 * an ownerless cached copy may stand in when the owner IS the launch profile
 * and its by-id read misses. Without a forwarded owner, a self-describing
 * cached row wins and an ownerless one is re-resolved across profiles (#67603)
 * before it is used as the last resort.
 */
export async function resolveBranchParent(
  storedSessionId: string,
  sessionProfile?: null | string
): Promise<BranchParent> {
  const cached = cachedSessionRow(storedSessionId)
  const selfDescribing = Boolean(cached?.profile?.trim() || cached?.connection_id)
  const explicitProfile = sessionProfile?.trim() || undefined

  if (explicitProfile === undefined) {
    const stored = selfDescribing ? cached : ((await resolveStoredSession(storedSessionId)) ?? cached)

    return { profile: stored?.profile, stored }
  }

  const launchProfileCopy =
    !selfDescribing && normalizeProfileKey(explicitProfile) === normalizeProfileKey($activeGatewayProfile.get())

  const stored =
    (await resolveStoredSession(storedSessionId, explicitProfile)) ?? (launchProfileCopy ? cached : undefined)

  return { profile: explicitProfile, stored }
}
