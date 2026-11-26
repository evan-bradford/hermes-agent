// A sidebar / tile branch forwards the profile stamped on the row it was
// started from. Two profiles can hold the same stored id, so the forwarded
// owner, not whichever same-id row the cache happens to prefer, supplies the
// branch's parent metadata (cwd) and profile.
import { cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getAllSessionMessages, getSession, type SessionInfo } from '@/hermes'
import { $activeGatewayProfile } from '@/store/profile'
import { $projectTree } from '@/store/projects'
import { setSelectedStoredSessionId, setSessions } from '@/store/session'
import { $sessionTiles } from '@/store/session-states'

import type { ClientSessionState } from '../../../types'

import { useSessionActions } from './index'

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
  getAllSessionMessages: vi.fn(),
  getLatestSessionMessages: vi.fn(),
  listAllProfileSessions: vi.fn(),
  setApiRequestProfile: vi.fn(),
  setSessionArchived: vi.fn()
}))

vi.mock('@/store/profile', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureGatewayAgent: vi.fn().mockResolvedValue(undefined),
  ensureGatewayProfile: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/store/gateway', async importOriginal => {
  const original = await importOriginal<Record<string, unknown>>()

  return {
    ...original,
    activeGatewayConnectionId: vi.fn(original.activeGatewayConnectionId as () => null | string),
    requestGatewayForAgent: vi.fn(),
    requestGatewayForProfile: vi.fn(),
    retainGatewayForAgent: vi.fn(async () => () => undefined)
  }
})

vi.mock('@/components/pane-shell/tree/store', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  noteActiveTreeGroup: vi.fn(),
  revealTreePane: vi.fn()
}))

type BranchStoredSession = (storedSessionId: string, sessionProfile?: string | null) => Promise<boolean>

function storedSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    ended_at: null,
    id: 'stored-1',
    input_tokens: 0,
    is_active: false,
    last_active: 1,
    message_count: 0,
    model: null,
    output_tokens: 0,
    preview: null,
    source: 'desktop',
    started_at: 1,
    title: 'stored',
    tool_call_count: 0,
    ...overrides
  }
}

function BranchHarness({
  onReady,
  requestGateway
}: {
  onReady: (branchStoredSession: BranchStoredSession) => void
  requestGateway: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}) {
  const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value })

  const actions = useSessionActions({
    activeSessionId: null,
    activeSessionIdRef: ref<string | null>(null),
    busyRef: ref(false),
    creatingSessionRef: ref(false),
    ensureSessionState: () => ({}) as ClientSessionState,
    getRouteToken: () => 'token',
    getRoutedStoredSessionId: () => null,
    navigate: vi.fn() as never,
    requestGateway,
    resetViewSync: vi.fn(),
    routedSessionId: null,
    runtimeIdByStoredSessionIdRef: ref(new Map<string, string>()),
    selectedStoredSessionId: null,
    selectedStoredSessionIdRef: ref<string | null>(null),
    sessionStateByRuntimeIdRef: ref(new Map<string, ClientSessionState>()),
    syncSessionStateToView: vi.fn(),
    updateSessionState: () => ({}) as ClientSessionState
  })

  useEffect(() => {
    onReady(actions.branchStoredSession)
  }, [actions.branchStoredSession, onReady])

  return null
}

/** Branch `stored-parent` as `profile` and return the backend create params. */
async function branchAs(profile: string): Promise<Record<string, unknown> | undefined> {
  let createParams: Record<string, unknown> | undefined

  const requestGateway = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'session.create' || method === 'session.branch_stored') {
      createParams = params

      return { session_id: 'branch-runtime', stored_session_id: 'branch-stored' } as never
    }

    return {} as never
  })

  let branchStoredSession: BranchStoredSession | null = null

  render(<BranchHarness onReady={branch => (branchStoredSession = branch)} requestGateway={requestGateway} />)
  await waitFor(() => expect(branchStoredSession).not.toBeNull())
  await expect(branchStoredSession!('stored-parent', profile)).resolves.toBe(true)

  return createParams
}

describe('branchStoredSession explicit owner profile', () => {
  beforeEach(() => {
    $activeGatewayProfile.set('default')
    $projectTree.set([])
    vi.mocked(getAllSessionMessages).mockResolvedValue({
      messages: [{ content: 'branch me', role: 'user', timestamp: 1 }],
      session_id: 'stored-parent'
    } as never)
  })

  afterEach(() => {
    cleanup()
    setSessions([])
    $projectTree.set([])
    $sessionTiles.set([])
    setSelectedStoredSessionId(null)
    vi.restoreAllMocks()
  })

  it('uses metadata from the explicitly forwarded owner when two profiles share a session id', async () => {
    setSessions([
      storedSession({ cwd: '/repo/default-worktree', id: 'stored-parent', message_count: 1, profile: 'default' })
    ])
    $projectTree.set([
      {
        id: 'p_work',
        label: 'Work',
        path: '/repo/work-worktree',
        previewSessions: [
          storedSession({ cwd: '/repo/work-worktree', id: 'stored-parent', message_count: 1, profile: 'work' })
        ],
        repos: [],
        sessionCount: 1
      } as never
    ])

    expect(await branchAs('work')).toMatchObject({
      cwd: '/repo/work-worktree',
      parent_session_id: 'stored-parent',
      profile: 'work'
    })
  })

  it('keeps cached parent metadata when the explicit profile is the launch profile', async () => {
    // An ownerless cached copy must not lose cwd / parent when the forwarded
    // profile IS the launch profile and its by-id read misses: an explicit
    // owner other than the active one stays fail-closed, but this is the very
    // profile the app is already on.
    setSessions([storedSession({ cwd: '/repo/default-worktree', id: 'stored-parent', message_count: 1 })])
    vi.mocked(getSession).mockRejectedValueOnce(new Error('404: Session not found'))

    expect(await branchAs('default')).toMatchObject({
      cwd: '/repo/default-worktree',
      parent_session_id: 'stored-parent',
      profile: 'default'
    })
  })
})
