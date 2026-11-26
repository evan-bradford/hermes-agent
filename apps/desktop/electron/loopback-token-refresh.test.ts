import assert from 'node:assert/strict'

import { afterEach, describe, test } from 'vitest'

import { httpStatusError } from './api-transport'
import { makeReauthRequiredError } from './backend-health'
import {
  canDiscoverLoopbackSessionToken,
  canRefreshLoopbackSessionToken,
  fetchJsonWithLoopbackToken,
  isLoopbackUrl,
  isUnauthorizedResponse,
  reconcileLoopbackSessionToken,
  refreshLoopbackSessionToken,
  waitForLoopbackRemote
} from './loopback-token-refresh'

const eligible = () => ({
  authMode: 'token',
  baseUrl: 'http://localhost:9119',
  source: 'env',
  token: 'old-token'
})

test('recognizes loopback hosts without accepting lookalike domains', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:9119'), true)
  assert.equal(isLoopbackUrl('http://[::1]:9119'), true)
  assert.equal(isLoopbackUrl('http://localhost:9119'), true)
  assert.equal(isLoopbackUrl('https://localhost.example.com'), false)
  assert.equal(isLoopbackUrl('not a url'), false)
})

test('recognizes structured and legacy unauthorized errors only', () => {
  assert.equal(isUnauthorizedResponse(new Error('401: {"detail":"Unauthorized"}')), true)
  assert.equal(isUnauthorizedResponse(Object.assign(new Error('rejected'), { statusCode: 401 })), true)
  assert.equal(isUnauthorizedResponse(new Error('403: forbidden')), false)
})

test('limits refresh to env-selected token auth over loopback', () => {
  assert.equal(canDiscoverLoopbackSessionToken(eligible()), true)
  assert.equal(canRefreshLoopbackSessionToken(eligible(), new Error('401: rejected')), true)
  assert.equal(canDiscoverLoopbackSessionToken({ ...eligible(), source: 'settings' }), false)
  assert.equal(canRefreshLoopbackSessionToken({ ...eligible(), source: 'settings' }, new Error('401: rejected')), false)
  assert.equal(
    canRefreshLoopbackSessionToken({ ...eligible(), baseUrl: 'https://gateway.example' }, new Error('401: rejected')),
    false
  )
  assert.equal(canRefreshLoopbackSessionToken(eligible(), new Error('500: broken')), false)
})

test('reconciles the served token during boot without waiting for a 401', async () => {
  assert.equal(
    await reconcileLoopbackSessionToken(eligible(), {
      resolveToken: async () => 'boot-token'
    }),
    'boot-token'
  )
  assert.equal(
    await reconcileLoopbackSessionToken(
      { ...eligible(), source: 'settings' },
      {
        resolveToken: async () => 'must-not-be-used'
      }
    ),
    null
  )
})

test('returns a changed served token and ignores an unchanged token', async () => {
  assert.equal(
    await refreshLoopbackSessionToken(eligible(), new Error('401: rejected'), {
      resolveToken: async () => 'new-token'
    }),
    'new-token'
  )
  assert.equal(
    await refreshLoopbackSessionToken(eligible(), new Error('401: rejected'), {
      resolveToken: async () => 'old-token'
    }),
    null
  )
})

test('coalesces concurrent refreshes for one connection descriptor', async () => {
  const connection = eligible()
  let calls = 0
  let release!: (value: string) => void

  const resolved = new Promise<string>(resolve => {
    release = resolve
  })

  const options = {
    resolveToken: async () => {
      calls += 1

      return resolved
    }
  }

  const first = refreshLoopbackSessionToken(connection, new Error('401: rejected'), options)
  const second = refreshLoopbackSessionToken(connection, new Error('401: rejected'), options)
  release('rotated-token')

  assert.deepEqual(await Promise.all([first, second]), ['rotated-token', 'rotated-token'])
  assert.equal(calls, 1)
})

test('recognizes the reauth error a credentialed readiness probe raises for a 401 only', () => {
  assert.equal(isUnauthorizedResponse(makeReauthRequiredError('401: {"detail":"Unauthorized"}')), true)
  assert.equal(isUnauthorizedResponse(makeReauthRequiredError('403: forbidden')), false)
})

describe('adopting a rotated loopback token', () => {
  const envToken = process.env.HERMES_DESKTOP_REMOTE_TOKEN

  afterEach(() => {
    if (envToken === undefined) {
      delete process.env.HERMES_DESKTOP_REMOTE_TOKEN
    } else {
      process.env.HERMES_DESKTOP_REMOTE_TOKEN = envToken
    }
  })

  const remote = () => ({
    ...eligible(),
    headers: { 'X-Tunnel': '1' },
    wsUrl: 'ws://localhost:9119/api/ws?token=old-token'
  })

  const deps = (served: string) => {
    const remembered: Array<[string, Record<string, string> | undefined]> = []

    return {
      deps: {
        log: () => undefined,
        rememberWsHeaders: (wsUrl: string, headers?: Record<string, string>) => void remembered.push([wsUrl, headers]),
        resolveToken: async () => served
      },
      remembered
    }
  }

  test('boot retries readiness once with the served token after the probe rejects the stale one', async () => {
    const connection = remote()
    const { deps: seams, remembered } = deps('rotated-token')
    const probedWith: unknown[] = []

    await waitForLoopbackRemote(
      connection,
      async probed => {
        probedWith.push(probed.token)

        if (probed.token === 'old-token') {
          throw makeReauthRequiredError('401: Unauthorized')
        }
      },
      seams
    )

    assert.deepEqual(probedWith, ['old-token', 'rotated-token'])
    assert.equal(connection.token, 'rotated-token')
    assert.equal(connection.wsUrl, 'ws://localhost:9119/api/ws?token=rotated-token')
    assert.equal(process.env.HERMES_DESKTOP_REMOTE_TOKEN, 'rotated-token')
    assert.deepEqual(remembered, [[connection.wsUrl, { 'X-Tunnel': '1' }]])
  })

  test('boot reconciles the served token even when public readiness passes with the stale one', async () => {
    const connection = remote()
    let probes = 0

    await waitForLoopbackRemote(connection, async () => void (probes += 1), deps('rotated-token').deps)

    assert.equal(probes, 2)
    assert.equal(connection.wsUrl, 'ws://localhost:9119/api/ws?token=rotated-token')
  })

  test('boot leaves a saved remote and its rejection untouched', async () => {
    const connection = { ...remote(), source: 'settings' }
    const rejection = makeReauthRequiredError('401: Unauthorized')

    await assert.rejects(
      waitForLoopbackRemote(
        connection,
        async () => {
          throw rejection
        },
        deps('must-not-be-used').deps
      ),
      error => error === rejection
    )
    assert.equal(connection.token, 'old-token')
  })

  test('a REST 401 is retried once with the rotated token; other failures are not retried', async () => {
    const connection = remote()
    const sentWith: unknown[] = []

    const fetchJson = async (_url: string, token: unknown) => {
      sentWith.push(token)

      if (token === 'old-token') {
        throw httpStatusError(401, '{"detail":"Unauthorized"}')
      }

      return { ok: true }
    }

    assert.deepEqual(
      await fetchJsonWithLoopbackToken(
        deps('rotated-token').deps,
        fetchJson,
        connection,
        'http://localhost:9119/api/x',
        {}
      ),
      { ok: true }
    )
    assert.deepEqual(sentWith, ['old-token', 'rotated-token'])

    const failing = async () => {
      sentWith.push('attempt')
      throw httpStatusError(500, 'broken')
    }

    sentWith.length = 0
    await assert.rejects(
      fetchJsonWithLoopbackToken(deps('other').deps, failing, remote(), 'http://localhost:9119/api/x', {})
    )
    assert.deepEqual(sentWith, ['attempt'])
  })
})
