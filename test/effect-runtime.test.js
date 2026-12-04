import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { apply } from '../dist/index.js'
import {
  jsonRequest,
  makeAnswers,
  makeExec,
  makeHost,
  makeProfileDir,
  makeSession,
  removeDir,
  silenceConsole,
  waitForAbort,
} from './helpers.js'

const BASE = 'http://127.0.0.1:3080/api/decision-review'

describe('Effect server runtime lifecycle', () => {
  let profileDir
  let host
  let restoreConsole

  beforeEach(() => {
    restoreConsole = silenceConsole()
    profileDir = makeProfileDir()
  })

  afterEach(async () => {
    mock.restore()
    if (host) {
      await host.dispose()
      host = undefined
    }
    removeDir(profileDir)
    restoreConsole?.()
  })

  const mount = (options = {}) => {
    host = makeHost({ profileContext: { dir: profileDir }, ...options })
    apply(host.ctx)
    return host
  }

  const call = (route, request) => host.routes.get(`/api/decision-review/${route}`).fetch(request)

  test('tracks live active review count through FiberSet in /config', async () => {
    mount()
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    spyOn(globalThis, 'fetch').mockImplementation(async () => {
      started.resolve()
      await release.promise
      return new Response(JSON.stringify({ answers: makeAnswers() }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const before = await (await call('config', new Request(`${BASE}/config`))).json()
    expect(before.runtime).toMatchObject({ accepting: true, active: 0 })

    const review = host.listeners.get('tools/pre-execute')(makeExec(makeSession()), async () => ({ kind: 'allow' }))
    await started.promise
    const during = await (await call('config', new Request(`${BASE}/config`))).json()
    expect(during.runtime).toMatchObject({ accepting: true, active: 1 })

    release.resolve()
    await expect(review).resolves.toStrictEqual({ kind: 'allow' })
    const after = await (await call('config', new Request(`${BASE}/config`))).json()
    expect(after.runtime).toMatchObject({ accepting: true, active: 0 })
  })

  test('interrupts and drains an in-flight /test smoke run on plugin disposal', async () => {
    mount()
    const started = Promise.withResolvers()
    const aborted = Promise.withResolvers()
    const releaseUpstream = Promise.withResolvers()
    spyOn(globalThis, 'fetch').mockImplementation(async (_url, { signal }) => {
      started.resolve(signal)
      try {
        await waitForAbort(signal)
      } finally {
        aborted.resolve()
        await releaseUpstream.promise
      }
    })

    const smoke = call('test', jsonRequest(`${BASE}/test`, { scenarios: ['allow'] }))
    const signal = await started.promise
    const disposed = mock()
    const disposing = host.dispose().then(disposed)
    try {
      await aborted.promise
      await new Promise((resolve) => setImmediate(resolve))
      expect(signal.aborted).toBe(true)
      expect(disposed).not.toHaveBeenCalled()
    } finally {
      releaseUpstream.resolve()
      await disposing
    }
    const response = await smoke
    expect(response.status).toBe(500)
    host = undefined
  }, 2000)

  test('fails closed and records trail when workingDirectory.ensure fails on a read-only tool', async () => {
    mount()
    host.ctx.workingDirectory.ensure = async () => {
      throw new Error('workdir unavailable')
    }
    const downstream = mock(async () => ({ kind: 'allow' }))
    const session = makeSession('ro-cwd-fail')
    const decision = await host.listeners.get('tools/pre-execute')(makeExec(session, { name: 'read' }), downstream)
    expect(decision).toMatchObject({ kind: 'deny', info: { code: 'AUTO_REVIEW_FAILED' } })
    expect(downstream).not.toHaveBeenCalled()
    const lines = fs
      .readFileSync(path.join(profileDir, 'decision-review.log.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'review',
      session: 'ro-cwd-fail',
      tool: 'read',
      route: 'fail',
      error: 'workdir unavailable',
    })
  })
})
