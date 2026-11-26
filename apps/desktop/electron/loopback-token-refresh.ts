/**
 * A URL-mode desktop launched through a loopback SSH tunnel can safely learn
 * the dashboard token served by that same loopback endpoint. The dashboard
 * rotates its ephemeral token on restart, while an already-running desktop
 * otherwise keeps the launch-time token and loops on HTTP 401 forever.
 *
 * Keep this deliberately narrow: only env-selected, token-authenticated,
 * loopback remotes qualify. Saved internet-facing remotes and OAuth gateways
 * must never replace their configured credentials from public page content.
 */
import { isReauthRequiredError } from './backend-health'
import { buildGatewayWsUrl } from './connection-config'
import { resolveServedDashboardToken } from './dashboard-token'
import { DEFAULT_FETCH_TIMEOUT_MS } from './hardening'

interface RefreshableConnection {
  authMode?: string
  baseUrl?: string
  source?: string
  token?: unknown
}

interface TokenRefreshOptions {
  resolveToken: (baseUrl: string, fallbackToken: string) => Promise<unknown>
}

/** A connection descriptor whose token, and the WebSocket URL embedding it, can be replaced in place. */
interface LoopbackDescriptor extends RefreshableConnection {
  headers?: Record<string, string>
  wsUrl?: string
}

/** Main-process seams an adopted token is published through. */
export interface LoopbackTokenDeps {
  log: (line: string) => void
  /** The remote WebSocket header store, re-keyed to the new WebSocket URL. */
  rememberWsHeaders: (wsUrl: string, headers?: Record<string, string>) => void
  /** Reads the token the loopback dashboard serves; defaults to its index page. */
  resolveToken?: TokenRefreshOptions['resolveToken']
}

const refreshes = new WeakMap<object, Promise<string | null>>()

function statusText(error: unknown): string {
  // A credentialed readiness probe turns the 401 into a reauth error that keeps
  // the HTTP status line only in its `detail` (backend-health waitForHermesReady).
  if (isReauthRequiredError(error)) {
    return String((error as { detail?: unknown }).detail ?? '')
  }

  return error instanceof Error ? error.message : String(error ?? '')
}

export function isUnauthorizedResponse(error: unknown): boolean {
  if (error && typeof error === 'object' && Number((error as { statusCode?: unknown }).statusCode) === 401) {
    return true
  }

  return /^401:/.test(statusText(error))
}

export function isLoopbackUrl(rawUrl: unknown): boolean {
  try {
    const hostname = new URL(String(rawUrl || '')).hostname.toLowerCase()

    return hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1' || hostname === 'localhost'
  } catch {
    return false
  }
}

export function canRefreshLoopbackSessionToken(connection: RefreshableConnection, error: unknown): boolean {
  return canDiscoverLoopbackSessionToken(connection) && isUnauthorizedResponse(error)
}

export function canDiscoverLoopbackSessionToken(connection: RefreshableConnection): boolean {
  return (
    connection?.source === 'env' &&
    connection?.authMode === 'token' &&
    typeof connection?.token === 'string' &&
    Boolean(connection.token) &&
    isLoopbackUrl(connection.baseUrl)
  )
}

/**
 * Reconcile one served token per descriptor at a time. This may run during
 * boot before an authenticated request fails: readiness endpoints can be
 * public, and the renderer needs the current token embedded in its initial
 * WebSocket URL. Returns null when the route is ineligible or unchanged.
 */
export async function reconcileLoopbackSessionToken(
  connection: RefreshableConnection,
  options: TokenRefreshOptions
): Promise<string | null> {
  if (!canDiscoverLoopbackSessionToken(connection)) {
    return null
  }

  const key = connection as object
  const pending = refreshes.get(key)

  if (pending) {
    return pending
  }

  const fallbackToken = connection.token as string

  const refresh = Promise.resolve(options.resolveToken(connection.baseUrl as string, fallbackToken))
    .then(token => {
      const resolved = typeof token === 'string' ? token.trim() : ''

      return resolved && resolved !== fallbackToken ? resolved : null
    })
    .finally(() => {
      if (refreshes.get(key) === refresh) {
        refreshes.delete(key)
      }
    })

  refreshes.set(key, refresh)

  return refresh
}

/**
 * HTTP requests only attempt discovery after a real 401. Boot code should use
 * reconcileLoopbackSessionToken directly before publishing the descriptor.
 */
export async function refreshLoopbackSessionToken(
  connection: RefreshableConnection,
  error: unknown,
  options: TokenRefreshOptions
): Promise<string | null> {
  if (!canRefreshLoopbackSessionToken(connection, error)) {
    return null
  }

  return reconcileLoopbackSessionToken(connection, options)
}

function servedTokenOptions(deps: LoopbackTokenDeps): TokenRefreshOptions {
  const resolveServed: TokenRefreshOptions['resolveToken'] = (baseUrl, fallbackToken) =>
    resolveServedDashboardToken(baseUrl, fallbackToken, { rememberLog: deps.log, timeoutMs: DEFAULT_FETCH_TIMEOUT_MS })

  return { resolveToken: deps.resolveToken ?? resolveServed }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function adoptLoopbackToken(descriptor: LoopbackDescriptor, token: string, deps: LoopbackTokenDeps, when: string) {
  descriptor.token = token
  descriptor.wsUrl = buildGatewayWsUrl(descriptor.baseUrl, token)
  // Later env-route resolutions (pool backends, terminals, reconnects) re-read the env token.
  process.env.HERMES_DESKTOP_REMOTE_TOKEN = token
  deps.rememberWsHeaders(descriptor.wsUrl, descriptor.headers)
  deps.log(`[remote] adopted rotated loopback dashboard session token ${when}`)
}

/** Adopt the served token after a real 401. Never throws: a failed discovery leaves the 401 to surface. */
async function refreshAfterUnauthorized(
  descriptor: LoopbackDescriptor,
  error: unknown,
  deps: LoopbackTokenDeps
): Promise<boolean> {
  let token: null | string

  try {
    token = await refreshLoopbackSessionToken(descriptor, error, servedTokenOptions(deps))
  } catch (refreshError) {
    deps.log(`[remote] loopback session-token refresh failed: ${errorMessage(refreshError)}`)

    return false
  }

  if (token) {
    adoptLoopbackToken(descriptor, token, deps, 'after HTTP 401')
  }

  return Boolean(token)
}

/**
 * Boot readiness for a remote descriptor, adopting a rotated loopback token
 * before the descriptor is published to the renderer. The env route is
 * commonly a loopback SSH tunnel whose dashboard token rotates when the remote
 * service restarts, so a rejected readiness probe retries once with the token
 * that loopback page now serves. Readiness can also be public and pass with
 * the stale token, so the served token is reconciled afterwards as well;
 * otherwise the renderer's first WebSocket URL keeps the stale token even when
 * a later main-process REST request learns the replacement.
 */
export async function waitForLoopbackRemote<Remote extends LoopbackDescriptor>(
  remote: Remote,
  waitForRemote: (remote: Remote) => Promise<void>,
  deps: LoopbackTokenDeps
): Promise<void> {
  try {
    await waitForRemote(remote)
  } catch (error) {
    if (!(await refreshAfterUnauthorized(remote, error, deps))) {
      throw error
    }

    await waitForRemote(remote)
  }

  let token: null | string

  try {
    token = await reconcileLoopbackSessionToken(remote, servedTokenOptions(deps))
  } catch (reconcileError) {
    deps.log(`[remote] loopback session-token boot reconciliation failed: ${errorMessage(reconcileError)}`)

    throw reconcileError
  }

  if (token) {
    adoptLoopbackToken(remote, token, deps, 'during boot')
    await waitForRemote(remote)
  }
}

/**
 * One REST request with the descriptor's CURRENT token, retried once after a
 * 401 that rotated the env loopback token. The 401 comes from the token
 * middleware before route dispatch, so the retry cannot double-submit a
 * mutation; every other failure keeps the request's own retry policy.
 */
export async function fetchJsonWithLoopbackToken<Result, Options>(
  deps: LoopbackTokenDeps,
  fetchJson: (url: string, token: unknown, options: Options) => Promise<Result>,
  descriptor: LoopbackDescriptor,
  url: string,
  options: Options
): Promise<Result> {
  try {
    return await fetchJson(url, descriptor.token, options)
  } catch (error) {
    if (!(await refreshAfterUnauthorized(descriptor, error, deps))) {
      throw error
    }

    return fetchJson(url, descriptor.token, options)
  }
}
