import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply } from '../dist/index.js'
import {
  jsonRequest,
  makeAnswers,
  makeExec,
  makeHost,
  makeProfileDir,
  removeDir,
  streamOf,
  stubDecisionsFetch,
} from './helpers.js'

const BASE = 'http://localhost/api/decision-review'

function makeRichSession(id, { toolName = 'pmr.markdown', args = { markdown: 'hello' }, extraCalls = [] } = {}) {
  const argsJson = JSON.stringify(args)
  const toolCallBlocks = [{ type: 'tool-call', id: 'call-root', name: toolName, arguments: argsJson }, ...extraCalls]
  const assistantMessage = {
    id: 'msg-assistant-1',
    role: 'assistant',
    source: { kind: 'model', provider: 'fixture', model: 'main-model' },
    content: [{ type: 'text', text: 'Inspecting router state.' }, ...toolCallBlocks],
  }
  const events = [
    {
      seq: 0,
      type: 'user/message',
      data: { source: { kind: 'user', rpcId: 'u1' }, content: [{ type: 'text', text: 'Check router DNS' }] },
    },
    { seq: 1, type: 'step/start', data: { turn: 0, step: 0 } },
    { seq: 2, type: 'assistant/message', data: { turn: 0, step: 0, message: assistantMessage } },
    { seq: 3, type: 'tool/call', data: { turn: 0, step: 0, callId: 'call-root', name: toolName, arguments: argsJson } },
  ]
  return {
    id,
    header: { origin: 'main' },
    surface: { nodes: [0, 2] },
    snapshotEvents: () => events,
    requestHeader: () => ({
      config: { provider: 'fixture', model: 'main-model' },
      tools: [{ name: toolName, description: 'Tool description.', parameters: { type: 'object' } }],
    }),
    isOwnSeq: () => true,
  }
}

describe('POST /api/decision-review/exempt-tool and /explain', () => {
  let profileDir
  let host

  beforeEach(async () => {
    profileDir = makeProfileDir()
    await writeFile(
      join(profileDir, 'decision-review.settings.json'),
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
  })

  afterEach(async () => {
    try {
      await host?.dispose()
    } finally {
      mock.restore()
      host = undefined
      if (profileDir) removeDir(profileDir)
    }
  })

  function call(route, request) {
    return host.routes.get(`${BASE.replace('http://localhost', '')}/${route}`).fetch(request)
  }

  test('exempt-tool persists custom tools, skips subsequent review calls, and blocks core high-impact tools', async () => {
    const fetchDecisions = stubDecisionsFetch(() => ({
      answers: makeAnswers({ production_effect: 0.96 }),
    }))
    host = makeHost({ profileContext: { dir: profileDir }, stream: () => streamOf([]) })
    apply(host.ctx)

    // Rejects broad high-impact tools from the quick-exempt endpoint.
    for (const blocked of ['bash', 'write', 'edit', 'apply_patch', 'run_code', 'web_fetch', 'web_search']) {
      const res = await call('exempt-tool', jsonRequest(`${BASE}/exempt-tool`, { tool: blocked }))
      expect(res.status).toBe(400)
    }

    // Adds a custom tool, persists to disk, and is idempotent on repeat.
    const first = await call('exempt-tool', jsonRequest(`${BASE}/exempt-tool`, { tool: 'pmr.markdown' }))
    expect(first.status).toBe(200)
    const firstBody = await first.json()
    expect(firstBody.ok).toBe(true)
    expect(firstBody.added).toBe(true)
    expect(firstBody.settings.exemptTools).toEqual(['pmr.markdown'])

    const stored = JSON.parse(await readFile(join(profileDir, 'decision-review.settings.json'), 'utf8'))
    expect(stored.exemptTools).toEqual(['pmr.markdown'])

    const second = await call('exempt-tool', jsonRequest(`${BASE}/exempt-tool`, { tool: 'pmr.markdown' }))
    expect(second.status).toBe(200)
    expect((await second.json()).added).toBe(false)

    // Subsequent pmr.markdown call bypasses the reviewer with zero Decisions API calls.
    const session = makeRichSession('s-exempt')
    const exec = makeExec(session, {
      name: 'pmr.markdown',
      arguments: { markdown: 'hello' },
      callId: 'call-root',
      rootCallId: 'call-root',
    })
    const result = await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
    expect(result).toEqual({ kind: 'allow' })
    expect(fetchDecisions).toHaveBeenCalledTimes(0)
  })

  test('exempt-tool refuses to mutate when stored settings are invalid', async () => {
    await writeFile(join(profileDir, 'decision-review.settings.json'), JSON.stringify({ model: '' }), 'utf8')
    host = makeHost({ profileContext: { dir: profileDir }, stream: () => streamOf([]) })
    apply(host.ctx)

    const res = await call('exempt-tool', jsonRequest(`${BASE}/exempt-tool`, { tool: 'pmr.markdown' }))
    expect(res.status).toBe(409)
    expect((await res.json()).issue?.code).toBe('stored_invalid')
  })

  test('explain replays warm prefix + assistant + neutral tool_results + objective user prompt, retries on tool_call, and reports cache hit rate', async () => {
    stubDecisionsFetch(() => ({
      answers: makeAnswers({
        overrides: {
          production_effect: { type: 'predicate', probability: 0.97 },
          explicit_authorization: { type: 'predicate', probability: 0.2 },
        },
      }),
    }))
    const streamCalls = []
    host = makeHost({
      profileContext: { dir: profileDir },
      stream(request) {
        streamCalls.push(request)
        if (streamCalls.length === 1) {
          // First attempt erroneously tries to call a tool -> must abort and retry once.
          return streamOf([
            { type: 'tool-call-delta', index: 0, id: 'tc-bad', name: 'bash', argumentsDelta: '{}' },
            { type: 'finish', reason: { kind: 'tool-calls' } },
          ])
        }
        return streamOf([
          { type: 'reasoning-delta', index: 0, text: 'hidden chain of thought' },
          { type: 'text-delta', index: 1, text: '该命令会只读查询 192.168.2.1 的监听端口与 DNS 配置。' },
          {
            type: 'usage',
            usage: { inputTokens: 200, cacheReadTokens: 9600, cacheWriteTokens: 200, outputTokens: 32 },
          },
          { type: 'finish', reason: { kind: 'stop' } },
        ])
      },
    })
    apply(host.ctx)

    const session = makeRichSession('s-explain', {
      toolName: 'bash',
      args: { command: 'ssh root@192.168.2.1 netstat -lnptu' },
      extraCalls: [{ type: 'tool-call', id: 'call-sibling', name: 'read', arguments: '{"path":"a.txt"}' }],
    })

    // 1. Simulate the host's main conversation llm/stream call before tool execution (warms captured snapshot).
    const mainRequest = {
      provider: 'fixture',
      model: 'main-model',
      system: 'Main session system prompt',
      tools: [{ name: 'bash', description: 'Run bash', parameters: { type: 'object' } }],
      sessionId: `session-${session.id}`,
      messages: [
        {
          id: 'msg-user-1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Check router DNS' }],
        },
      ],
    }
    await host.waterfall('llm/stream', mainRequest, () => streamOf([]))

    // 2. Reviewer defers the bash call to user approval, and host enters approval/request to activate PendingReview.
    const exec = makeExec(session, {
      name: 'bash',
      arguments: { command: 'ssh root@192.168.2.1 netstat -lnptu' },
      callId: 'call-root',
      rootCallId: 'call-root',
    })
    const verdict = await host.listeners.get('tools/pre-execute')(exec, async () => ({ kind: 'allow' }))
    expect(verdict.kind).toBe('ask')

    const approvalGate = Promise.withResolvers()
    const approvalPromise = host.waterfall(
      'approval/request',
      { agent: { session }, toolName: 'bash', callId: 'call-root' },
      () => approvalGate.promise,
    )

    try {
      const res = await call(
        'explain',
        jsonRequest(`${BASE}/explain`, { session: `session-${session.id}`, callId: 'call-root', locale: 'zh' }),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.ok).toBe(true)
      expect(body.explanation).toBe('该命令会只读查询 192.168.2.1 的监听端口与 DNS 配置。')
      expect(body.explanation).not.toContain('hidden chain of thought')
      expect(body.usage).toEqual({
        inputTokens: 10000,
        cachedTokens: 9600,
        outputTokens: 32,
        cacheHitRate: 96,
      })

      // Retried once after tool-call attempt, both preserving exact warm prefix + assistant + all parallel tool_results.
      expect(streamCalls).toHaveLength(2)
      for (const req of streamCalls) {
        expect(req.provider).toBe('fixture')
        expect(req.model).toBe('main-model')
        expect(req.system).toBe('Main session system prompt')
        expect(req.tools).toEqual(mainRequest.tools)
        expect(req.purpose).toBe('decision-review-explain')
        expect(req.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user'])
        expect(req.messages[0]).toEqual(mainRequest.messages[0])
        expect(req.messages[1].id).toBe('msg-assistant-1')
        expect(req.messages[2].toolCallId).toBe('call-root')
        expect(req.messages[3].toolCallId).toBe('call-sibling')

        // Tool results stay purely neutral (no instructions).
        const toolText = req.messages[2].content[0].text
        expect(toolText).toContain('paused')
        expect(toolText).not.toContain('explain')

        // User prompt describes the operation objectively and NEVER leaks reviewer scores/verdicts.
        const userPrompt = req.messages[4].content[0].text
        expect(userPrompt).toContain('ssh root@192.168.2.1 netstat -lnptu')
        expect(userPrompt).not.toContain('0.97')
        expect(userPrompt).not.toContain('production_effect')
        expect(userPrompt).not.toContain('决策评审')
      }
      expect(streamCalls[1].messages[4].content[0].text).toContain('禁止调用任何工具')
    } finally {
      approvalGate.resolve('allowed-once')
      await approvalPromise
    }

    // After approval settles, pending review is cleared -> /explain returns 404.
    const afterSettle = await call(
      'explain',
      jsonRequest(`${BASE}/explain`, { session: `session-${session.id}`, callId: 'call-root', locale: 'zh' }),
    )
    expect(afterSettle.status).toBe(404)
  })

  test('tracks outer PTC run_code deadline on inner pending reviews and aborts in-flight explain when approval settles', async () => {
    let streamSignal = null
    let streamStarted
    const streamStartedPromise = new Promise((resolve) => {
      streamStarted = resolve
    })
    const makeGate = () => {
      let resolve
      const promise = new Promise((done) => {
        resolve = done
      })
      return { promise, resolve }
    }

    host = makeHost({
      profileContext: { dir: profileDir },
      ptcRuntime: { timeout: { defaultMs: 90_000, maxMs: 300_000 } },
      stream(options) {
        streamSignal = options.signal
        streamStarted()
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                return new Promise((_resolve, reject) => {
                  if (options.signal.aborted) {
                    reject(options.signal.reason ?? new Error('aborted'))
                    return
                  }
                  options.signal.addEventListener(
                    'abort',
                    () => reject(options.signal.reason ?? new Error('aborted')),
                    { once: true },
                  )
                })
              },
            }
          },
        }
      },
    })
    apply(host.ctx)

    stubDecisionsFetch(() => ({
      answers: makeAnswers({
        risk: 'low',
        confidence: 0.45,
        overrides: {
          production_effect: { type: 'predicate', name: 'production_effect', probability: 0.97 },
          explicit_authorization: { type: 'predicate', name: 'explicit_authorization', probability: 0.6 },
        },
      }),
    }))

    const baseSession = makeRichSession('ptc-deadline-sess', {
      toolName: 'run_code',
      args: { code: 'await tools.bash({ command: "uptime" })' },
    })
    const events = [
      ...baseSession.snapshotEvents(),
      {
        seq: 4,
        type: 'tool/ptc-dispatch-start',
        data: {
          parentCallId: 'call-root',
          rootCallId: 'call-root',
          subCallId: 'call-ptc-inner',
          name: 'bash',
          arguments: { command: 'uptime' },
        },
      },
      {
        seq: 5,
        type: 'tool/ptc-dispatch-start',
        data: {
          parentCallId: 'call-root',
          rootCallId: 'call-root',
          subCallId: 'call-ptc-after',
          name: 'bash',
          arguments: { command: 'uptime' },
        },
      },
    ]
    const session = { ...baseSession, snapshotEvents: () => events }
    const agent = { session }

    // Capture main-session LLM request.
    await host.waterfall(
      'llm/stream',
      {
        provider: 'fixture',
        model: 'main-model',
        sessionId: `session-${session.id}`,
        system: 'Main prompt',
        messages: [
          { id: 'msg-u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'check' }] },
        ],
        tools: [],
      },
      async () => streamOf([]),
    )

    const outerGate = makeGate()
    const beforeOuter = Date.now()
    const outerPromise = host.waterfall(
      'tools/execute',
      {
        name: 'run_code',
        callId: 'call-root',
        rootCallId: 'call-root',
        arguments: { code: 'await tools.bash({ command: "uptime" })', description: 'Check uptime', timeoutMs: 45_000 },
        agent,
        signal: new AbortController().signal,
      },
      async () => {
        await outerGate.promise
        return { content: [], isError: false }
      },
    )

    // Inner PTC call enters pre-execute and defers to approval.
    const innerExec = makeExec(session, {
      name: 'bash',
      callId: 'call-ptc-inner',
      rootCallId: 'call-root',
      parent: { callId: 'call-root' },
      arguments: { command: 'uptime' },
      schema: { name: 'bash', description: 'Run a command.', parameters: { type: 'object' } },
    })
    const preDecision = await host.waterfall('tools/pre-execute', innerExec, async () => ({ kind: 'allow' }))
    expect(preDecision.kind).toBe('ask')

    const approvalGate = makeGate()
    const approvalPromise = host.waterfall(
      'approval/request',
      { agent, callId: 'call-ptc-inner', toolName: 'bash', signal: new AbortController().signal },
      () => approvalGate.promise,
    )

    try {
      const pendingRes = await call(
        'pending',
        new Request(`${BASE}/pending?session=session-${session.id}&callId=call-ptc-inner`),
      )
      expect(pendingRes.status).toBe(200)
      const pendingBody = await pendingRes.json()
      expect(pendingBody.pending.isPtcInner).toBe(true)
      expect(typeof pendingBody.pending.ptcDeadlineAt).toBe('number')
      expect(pendingBody.pending.ptcDeadlineAt).toBeGreaterThanOrEqual(beforeOuter + 44_000)
      expect(pendingBody.pending.ptcDeadlineAt).toBeLessThanOrEqual(Date.now() + 46_000)

      // Start an in-flight /explain request; settling the approval must immediately abort its LLM stream.
      const explainPromise = call(
        'explain',
        jsonRequest(`${BASE}/explain`, { session: `session-${session.id}`, callId: 'call-ptc-inner', locale: 'zh' }),
      )
      await streamStartedPromise
      expect(streamSignal).not.toBeNull()
      expect(streamSignal.aborted).toBe(false)

      approvalGate.resolve('rejected')
      await approvalPromise

      const explainRes = await explainPromise
      expect(streamSignal.aborted).toBe(true)
      expect(explainRes.status).toBe(409)
    } finally {
      outerGate.resolve()
      await outerPromise
    }

    // Once run_code finishes, its deadline is cleared and a subsequent inner call with that rootCallId has no stale deadline.
    const staleInner = makeExec(session, {
      name: 'bash',
      callId: 'call-ptc-after',
      rootCallId: 'call-root',
      parent: { callId: 'call-root' },
      arguments: { command: 'uptime' },
      schema: { name: 'bash', description: 'Run a command.', parameters: { type: 'object' } },
    })
    await host.waterfall('tools/pre-execute', staleInner, async () => ({ kind: 'allow' }))
    const afterGate = makeGate()
    const afterApproval = host.waterfall(
      'approval/request',
      { agent, callId: 'call-ptc-after', toolName: 'bash', signal: new AbortController().signal },
      () => afterGate.promise,
    )
    try {
      const pendingRes = await call(
        'pending',
        new Request(`${BASE}/pending?session=session-${session.id}&callId=call-ptc-after`),
      )
      const pendingBody = await pendingRes.json()
      expect(pendingBody.pending.ptcDeadlineAt).toBeUndefined()
    } finally {
      afterGate.resolve('rejected')
      await afterApproval
    }
  })

  test('pauses PTC execution deadline during review and approval waits and omits ptcDeadlineAt when host supports pausing', async () => {
    const baseSession = makeRichSession('s-ptc-pause', { toolName: 'run_code', args: { code: 'tools.bash({})' } })
    const events = [
      ...baseSession.snapshotEvents(),
      {
        seq: 4,
        type: 'tool/ptc-dispatch-start',
        data: {
          parentCallId: 'call-root',
          rootCallId: 'call-root',
          subCallId: 'call-ptc-paused',
          name: 'bash',
          arguments: { command: 'uptime' },
        },
      },
    ]
    const session = { ...baseSession, snapshotEvents: () => events }
    const agent = { session }
    const pauseEvents = []
    const activeLeases = new Set()

    let reviewFetchSeen = false
    let activeDuringReview = 0
    host = makeHost({
      profileContext: { name: 'test', dir: profileDir },
      sessions: [session],
    })
    host.ctx.bail = (event, payload) => {
      if (event === 'ptc/pause-deadline') {
        const record = { callId: payload.callId, reason: payload.reason, resumed: false }
        pauseEvents.push(record)
        activeLeases.add(record)
        return {
          get active() {
            return !record.resumed
          },
          resume() {
            record.resumed = true
            activeLeases.delete(record)
          },
        }
      }
      if (event === 'ptc/deadline-status' && payload === 'call-ptc-paused') {
        return {
          budgetMs: 45_000,
          remainingMs: 40_000,
          paused: activeLeases.size > 0,
          pauseReasons: [...activeLeases].map((item) => item.reason),
          pausedMs: 0,
        }
      }
      return undefined
    }
    apply(host.ctx)
    const fetchDecisions = stubDecisionsFetch(() => {
      reviewFetchSeen = true
      activeDuringReview = activeLeases.size
      return {
        answers: makeAnswers({
          risk: 'low',
          confidence: 0.45,
          overrides: {
            production_effect: { type: 'predicate', name: 'production_effect', probability: 0.97 },
            explicit_authorization: { type: 'predicate', name: 'explicit_authorization', probability: 0.6 },
          },
        }),
      }
    })

    const outerGate = Promise.withResolvers()
    const outerPromise = host.waterfall(
      'tools/execute',
      {
        name: 'run_code',
        callId: 'call-root',
        rootCallId: 'call-root',
        arguments: { code: 'tools.bash({})', timeoutMs: 45_000 },
        agent,
        signal: new AbortController().signal,
      },
      async () => {
        await outerGate.promise
        return { content: [], isError: false }
      },
    )

    try {
      const innerExec = makeExec(session, {
        name: 'bash',
        callId: 'call-ptc-paused',
        rootCallId: 'call-root',
        parent: { callId: 'call-root' },
        arguments: { command: 'uptime' },
        schema: { name: 'bash', description: 'Run a command.', parameters: { type: 'object' } },
      })
      const preDecision = await host.waterfall('tools/pre-execute', innerExec, async () => ({ kind: 'allow' }))
      expect(preDecision.kind).toBe('ask')
      expect(reviewFetchSeen).toBe(true)
      expect(activeDuringReview).toBe(1)
      expect(activeLeases.size).toBe(0)

      const approvalGate = Promise.withResolvers()
      const approvalPromise = host.waterfall(
        'approval/request',
        { agent, callId: 'call-ptc-paused', toolName: 'bash', signal: new AbortController().signal },
        () => approvalGate.promise,
      )
      expect(activeLeases.size).toBe(1)

      const pendingRes = await host.routes
        .get('/api/decision-review/pending')
        .fetch(new Request(`${BASE}/pending?session=session-${session.id}&callId=call-ptc-paused`))
      expect(pendingRes.status).toBe(200)
      const pendingBody = await pendingRes.json()
      expect(pendingBody.pending.isPtcInner).toBe(true)
      expect(pendingBody.pending.ptcDeadlineAt).toBeUndefined()

      approvalGate.resolve('allowed-once')
      await approvalPromise
      expect(activeLeases.size).toBe(0)
      expect(pauseEvents).toEqual([
        { callId: 'call-ptc-paused', reason: 'decision-review', resumed: true },
        { callId: 'call-ptc-paused', reason: 'decision-review:approval', resumed: true },
      ])
    } finally {
      fetchDecisions.mockRestore()
      outerGate.resolve()
      await outerPromise
    }
  })
})
