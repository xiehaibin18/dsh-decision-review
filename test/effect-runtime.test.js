import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { apply, READ_ONLY_TOOLS } from '../dist/index.js'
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

  const seedDecisionsProfile = () => {
    fs.writeFileSync(
      path.join(profileDir, 'decision-review.settings.json'),
      JSON.stringify({
        activeProfileId: 'openai-decisions',
        profiles: [
          {
            id: 'openai-decisions',
            name: 'OpenAI Decisions',
            kind: 'decision',
            protocol: 'openai-decisions',
            endpoint: 'https://api.openai.com/v1/decisions',
            apiKey: 'fixture-key',
            model: 'gpt-6-luna',
          },
        ],
      }),
    )
  }

  test('tracks live active review count through FiberSet in /config', async () => {
    seedDecisionsProfile()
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
    seedDecisionsProfile()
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

  test('bypasses review for expanded read-only and session-local UI tools while keeping mutating and outbound tools reviewed', async () => {
    seedDecisionsProfile()
    mount()
    const fetchDecisions = spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ answers: makeAnswers() }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const makeToolCall = (tool) => {
      const session = makeSession(`exempt-${tool}`)
      const events = session.snapshotEvents().map((event) => {
        if (event.type === 'assistant/message') {
          return {
            ...event,
            data: {
              ...event.data,
              message: { content: [{ type: 'tool-call', id: 'call-1', name: tool, arguments: '{}' }] },
            },
          }
        }
        if (event.type === 'tool/call') {
          return { ...event, data: { ...event.data, name: tool, arguments: '{}' } }
        }
        return event
      })
      const toolSession = {
        ...session,
        snapshotEvents: () => events,
        requestHeader: () => ({
          config: { provider: 'fixture', model: 'fixture' },
          tools: [{ name: tool, description: `Tool ${tool}`, parameters: { type: 'object' } }],
        }),
      }
      return makeExec(toolSession, { name: tool, arguments: {} })
    }
    const preExecute = host.listeners.get('tools/pre-execute')

    const exemptSamples = [
      'ask_user_question',
      'exit_plan_mode',
      'todo_write',
      'present',
      'timeline_tasks',
      'timeline_pull',
      'timeline_tree',
      'job_list',
      'job_output',
      'cordis_inspect',
      'session_event_search',
      'list_agents',
      'get_goal',
      'schedule_view',
      'user_terminal_list',
      'list_mcp_resources',
    ]
    for (const tool of exemptSamples) {
      expect(READ_ONLY_TOOLS.has(tool)).toBe(true)
      const decision = await preExecute(makeToolCall(tool), async () => ({ kind: 'allow' }))
      expect(decision).toStrictEqual({ kind: 'allow' })
    }
    expect(fetchDecisions).not.toHaveBeenCalled()

    for (const tool of ['bash', 'write', 'web_fetch', 'job_kill', 'schedule_edit']) {
      expect(READ_ONLY_TOOLS.has(tool)).toBe(false)
      const decision = await preExecute(makeToolCall(tool), async () => ({ kind: 'allow' }))
      expect(decision).toStrictEqual({ kind: 'allow' })
    }
    expect(fetchDecisions).toHaveBeenCalledTimes(5)

    // User-configured extra exempt tools take effect immediately after save.
    const saved = await call('save', jsonRequest(`${BASE}/save`, { settings: { exemptTools: ['pmr.markdown'] } }))
    expect(saved.status).toBe(200)
    await expect(saved.json()).resolves.toMatchObject({ ok: true, settings: { exemptTools: ['pmr.markdown'] } })
    const exempted = await preExecute(makeToolCall('pmr.markdown'), async () => ({ kind: 'allow' }))
    expect(exempted).toStrictEqual({ kind: 'allow' })
    expect(fetchDecisions).toHaveBeenCalledTimes(5)
    const nonExemptPmr = await preExecute(makeToolCall('pmr.import_cdnjs_lib'), async () => ({ kind: 'allow' }))
    expect(nonExemptPmr).toStrictEqual({ kind: 'allow' })
    expect(fetchDecisions).toHaveBeenCalledTimes(6)
  })

  test('does not trust user-configured exemptTools while stored settings are invalid', async () => {
    fs.writeFileSync(
      path.join(profileDir, 'decision-review.settings.json'),
      JSON.stringify({ tConf: 2, exemptTools: ['pmr.markdown'] }),
    )
    mount()
    const fetchDecisions = spyOn(globalThis, 'fetch')
    const preExecute = host.listeners.get('tools/pre-execute')
    const session = makeSession('paused-exempt')
    const events = session.snapshotEvents().map((event) => {
      if (event.type === 'assistant/message') {
        return {
          ...event,
          data: {
            ...event.data,
            message: { content: [{ type: 'tool-call', id: 'call-1', name: 'pmr.markdown', arguments: '{}' }] },
          },
        }
      }
      if (event.type === 'tool/call')
        return { ...event, data: { ...event.data, name: 'pmr.markdown', arguments: '{}' } }
      return event
    })
    const pmrSession = {
      ...session,
      snapshotEvents: () => events,
      requestHeader: () => ({
        config: { provider: 'fixture', model: 'fixture' },
        tools: [{ name: 'pmr.markdown', description: 'PMR markdown', parameters: { type: 'object' } }],
      }),
    }
    const blocked = await preExecute(makeExec(pmrSession, { name: 'pmr.markdown', arguments: {} }), async () => ({
      kind: 'allow',
    }))
    expect(blocked).toMatchObject({ kind: 'deny' })
    expect(fetchDecisions).not.toHaveBeenCalled()
  })
})
