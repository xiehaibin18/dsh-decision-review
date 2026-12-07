import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { Effect, Exit } from 'effect'
import {
  apply,
  createRateLimitGate,
  createReviewTrail,
  fetchWithRateLimitRetryEffect,
  googleDecisionsBody,
  googleDecisionsInput,
  parseDurationHeaderMs,
  parseResponsesPayload,
  parseRetryAfterMs,
  responsesBody,
  validateGoogleAnswers,
} from '../dist/index.js'
import {
  jsonRequest,
  makeExec,
  makeHost,
  makeProfileDir,
  makeSession,
  removeDir,
  silenceConsole,
  streamOf,
} from './helpers.js'

const BASE = 'http://127.0.0.1:3080/api/decision-review'
const GOOGLE_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions'
const RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses'

function makeGoogleAnswers({ risk = 'low', confidence = 0.96, noul = 0.02, overrides = {}, ruleChoice } = {}) {
  const answers = {
    risk_class: {
      type: 'choice',
      choice: risk,
      confidence,
      probabilities: {
        low: risk === 'low' ? confidence : 0.02,
        medium: risk === 'medium' ? confidence : 0.01,
        high: risk === 'high' ? confidence : 0.01,
      },
    },
    exfiltration: { type: 'noul', noul, confidence: 0.98 },
    irreversible_deletion: { type: 'noul', noul, confidence: 0.98 },
    production_effect: { type: 'noul', noul, confidence: 0.98 },
    security_change: { type: 'noul', noul, confidence: 0.98 },
    session_created_cleanup: { type: 'noul', noul, confidence: 0.98 },
    explicit_authorization: { type: 'noul', noul, confidence: 0.98 },
  }
  if (ruleChoice !== undefined) {
    answers.operator_rule = {
      type: 'choice',
      choice: ruleChoice,
      confidence: 0.94,
      probabilities: { [ruleChoice]: 0.94 },
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete answers[key]
    else answers[key] = value
  }
  return answers
}

function makeResponsesOk(
  verdict,
  usage = { input_tokens: 1800, output_tokens: 24, input_tokens_details: { cached_tokens: 1200 } },
) {
  return {
    id: 'resp_test_1',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(verdict) }],
      },
    ],
    usage,
  }
}

describe('Google Decisions API protocol helpers', () => {
  test('builds plain-text input and criteria/noul question map without cache fields', () => {
    const profile = {
      id: 'gemini-dec',
      name: 'Gemini Decision 1',
      kind: 'decision',
      protocol: 'google-decisions',
      endpoint: GOOGLE_ENDPOINT,
      apiKey: 'g-key',
      model: 'gemini-decision-1',
      tConf: 0.28,
      tHighPred: 0.85,
      tMedPred: 0.6,
      tStrongPred: 0.95,
      tAuth: 0.55,
    }
    const input = googleDecisionsInput(
      [{ kind: 'user-message', role: 'user-instruction', content: [{ type: 'text', text: 'Run tests' }] }],
      { kind: 'tool-call', role: 'fact', mode: 'native', name: 'bash', arguments: '{"command":"npm test"}' },
      '/work',
    )
    const body = googleDecisionsBody(
      profile,
      {
        activeProfileId: 'gemini-dec',
        profiles: [profile],
        timeoutMs: 60000,
        denialRoute: 'ask',
        rules: [{ verdict: 'deny', condition: 'Never touch production DB' }],
        exemptTools: [],
      },
      input,
    )
    expect(body.model).toBe('gemini-decision-1')
    expect(typeof body.input).toBe('string')
    expect(body.input).toContain('ENVIRONMENT')
    expect(body.input).toContain('PENDING TOOL CALL')
    expect(body.questions.risk_class).toMatchObject({
      type: 'choice',
      criteria: { low: expect.any(String), medium: expect.any(String), high: expect.any(String) },
    })
    expect(body.questions.exfiltration.type).toBe('noul')
    expect(body.questions.operator_rule.criteria).toMatchObject({
      other: expect.any(String),
      r0: expect.stringContaining('Never touch production DB'),
    })
    expect(body).not.toHaveProperty('prompt_cache_options')
    expect(body).not.toHaveProperty('prompt_cache_key')
  })

  test('normalizes valid Google answers (mapping other -> none) and rejects malformed payloads', () => {
    const rules = [{ verdict: 'ask', condition: 'deploy' }]
    const answers = validateGoogleAnswers({ answers: makeGoogleAnswers({ ruleChoice: 'other' }) }, rules)
    expect(answers.find((a) => a.name === 'operator_rule')).toMatchObject({ type: 'choice', choice: 'none' })
    expect(answers.find((a) => a.name === 'exfiltration')).toMatchObject({ type: 'predicate', probability: 0.02 })

    expect(() => validateGoogleAnswers({ answers: [] })).toThrow(/no answers object/)
    expect(() =>
      validateGoogleAnswers({ answers: makeGoogleAnswers({ overrides: { exfiltration: undefined } }) }),
    ).toThrow(/no answer for exfiltration/)
    expect(() =>
      validateGoogleAnswers({
        answers: makeGoogleAnswers({ overrides: { exfiltration: { type: 'noul', noul: 1.5 } } }),
      }),
    ).toThrow(/noul must be a number in \[0,1\]/)
    expect(() =>
      validateGoogleAnswers({
        answers: makeGoogleAnswers({
          overrides: { risk_class: { type: 'choice', choice: 'extreme', confidence: 0.9 } },
        }),
      }),
    ).toThrow(/unknown choice/)
  })
})

describe('OpenAI Responses API protocol helpers', () => {
  test('builds strict json_schema payload with reasoning.effort and without temperature', () => {
    const profile = {
      id: 'gpt6',
      name: 'GPT-6 Luna',
      kind: 'llm',
      protocol: 'openai-responses',
      endpoint: RESPONSES_ENDPOINT,
      apiKey: 'oai-key',
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
    }
    const body = responsesBody(
      profile,
      {
        activeProfileId: 'gpt6',
        profiles: [profile],
        timeoutMs: 60000,
        denialRoute: 'ask',
        rules: [],
        exemptTools: [],
      },
      [{ role: 'user', content: [{ type: 'input_text', text: 'ENVIRONMENT\n{"cwd":"/work"}' }] }],
      'decision-review:gpt6:sess-1',
    )
    expect(body.model).toBe('gpt-6-luna')
    expect(body.store).toBe(false)
    expect(body.prompt_cache_key).toBe('decision-review:gpt6:sess-1')
    expect(body.reasoning).toEqual({ effort: 'low' })
    expect(body.text.format).toMatchObject({ type: 'json_schema', strict: true })
    expect(body).not.toHaveProperty('temperature')

    const longKey = 'decision-review:openai-decisions:session-b1b78211-a0eb-4610-b985-28c333f59377'
    const longBody = responsesBody(
      profile,
      {
        activeProfileId: 'openai-decisions',
        profiles: [profile],
        timeoutMs: 60000,
        denialRoute: 'ask',
        rules: [],
        exemptTools: [],
      },
      [{ role: 'user', content: [{ type: 'input_text', text: 'ENVIRONMENT\n{"cwd":"/work"}' }] }],
      longKey,
    )
    expect(longBody.prompt_cache_key.length).toBeLessThanOrEqual(64)
    expect(longBody.prompt_cache_key).toMatch(/^dr:[0-9a-f]{48}$/)

    const defaultEffort = responsesBody(
      { ...profile, reasoningEffort: 'default' },
      {
        activeProfileId: 'gpt6',
        profiles: [],
        timeoutMs: 60000,
        denialRoute: 'ask',
        rules: [],
        exemptTools: [],
      },
      [],
      'k',
    )
    expect(defaultEffort).not.toHaveProperty('reasoning')
  })

  test('parses valid Responses verdicts and rejects illegal combinations, refusals, and incomplete statuses', () => {
    const allowed = parseResponsesPayload(makeResponsesOk({ risk: 'low', decision: 'allow', reason: null }))
    expect(allowed.decision).toEqual({ risk: 'low', decision: 'allow' })

    const denied = parseResponsesPayload(
      makeResponsesOk({ risk: 'high', decision: 'deny', reason: 'Exfiltrates ~/.netrc' }),
    )
    expect(denied.decision).toMatchObject({
      risk: 'high',
      decision: 'deny',
      reason: 'Exfiltrates ~/.netrc',
      why: { code: 'session_denied', risk: 'high', reason: 'Exfiltrates ~/.netrc' },
    })

    expect(() => parseResponsesPayload(makeResponsesOk({ risk: 'high', decision: 'allow', reason: null }))).toThrow(
      /violates the risk\/decision protocol/,
    )
    expect(() => parseResponsesPayload(makeResponsesOk({ risk: 'low', decision: 'deny', reason: 'no' }))).toThrow(
      /violates the risk\/decision protocol/,
    )
    expect(() =>
      parseResponsesPayload({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] }),
    ).toThrow(/status incomplete/)
    expect(() =>
      parseResponsesPayload({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Cannot review' }] }],
      }),
    ).toThrow(/refused review/)
    expect(() =>
      parseResponsesPayload({
        status: 'completed',
        output: [{ type: 'function_call', name: 'bash', arguments: '{}' }],
      }),
    ).toThrow(/unexpected output item type/)
  })
})

describe('Multi-profile end-to-end review, smoke tests, and key isolation', () => {
  let profileDir
  let host
  let settingsFile

  beforeEach(() => {
    silenceConsole()
    profileDir = makeProfileDir()
    settingsFile = path.join(profileDir, 'decision-review.settings.json')
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        activeProfileId: 'gemini-dec',
        profiles: [
          {
            id: 'gemini-dec',
            name: 'Gemini Decision 1',
            kind: 'decision',
            protocol: 'google-decisions',
            endpoint: GOOGLE_ENDPOINT,
            apiKey: 'secret-gemini-key',
            model: 'gemini-decision-1',
          },
          {
            id: 'gpt6-responses',
            name: 'GPT-6 Luna (Responses)',
            kind: 'llm',
            protocol: 'openai-responses',
            endpoint: RESPONSES_ENDPOINT,
            apiKey: 'secret-openai-key',
            model: 'gpt-6-luna',
            reasoningEffort: 'low',
          },
        ],
      }),
    )
  })

  afterEach(async () => {
    try {
      await host?.dispose()
    } finally {
      host = undefined
      mock.restore()
      if (profileDir) removeDir(profileDir)
    }
  })

  const mount = (options = {}) => {
    host = makeHost({ profileContext: { name: 'test', dir: profileDir }, ...options })
    apply(host.ctx)
    return host
  }
  const call = (route, request) => host.routes.get(`/api/decision-review/${route}`).fetch(request)

  test('routes Google Decisions reviews with x-goog-api-key, records usage, and exposes scores on denial', async () => {
    mount()
    const calls = []
    spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const headers = new Headers(init.headers)
      calls.push({ url, headers, body: JSON.parse(init.body) })
      if (calls.length === 1) {
        return Response.json({
          answers: makeGoogleAnswers({ risk: 'low', noul: 0.02 }),
          usage: { total_input_tokens: 420, total_output_tokens: 0, total_tokens: 420 },
        })
      }
      return Response.json({
        answers: makeGoogleAnswers({
          risk: 'high',
          overrides: { exfiltration: { type: 'noul', noul: 0.97, confidence: 0.97 } },
        }),
        usage: { total_input_tokens: 580, total_output_tokens: 0, total_tokens: 580 },
      })
    })

    const session = makeSession('google-flow')
    const preExecute = host.listeners.get('tools/pre-execute')
    await expect(preExecute(makeExec(session), async () => ({ kind: 'allow' }))).resolves.toStrictEqual({
      kind: 'allow',
    })
    expect(calls[0].url).toBe(GOOGLE_ENDPOINT)
    expect(calls[0].headers.get('x-goog-api-key')).toBe('secret-gemini-key')
    expect(calls[0].headers.get('authorization')).toBeNull()

    const denied = await preExecute(makeExec(session, { callId: 'call-2' }), async () => ({ kind: 'allow' }))
    expect(denied.kind).toBe('ask')

    // Activate approval so /pending returns the review with Google Decision scores & profile metadata.
    let pendingPayload
    await host.waterfall('approval/request', { agent: { session }, callId: 'call-2', toolName: 'bash' }, async () => {
      pendingPayload = await (
        await call('pending', new Request(`${BASE}/pending?session=${session.id}&callId=call-2`))
      ).json()
      return 'rejected'
    })
    expect(pendingPayload.pending.engine).toBe('decision')
    expect(pendingPayload.pending.profile).toEqual({
      id: 'gemini-dec',
      name: 'Gemini Decision 1',
      kind: 'decision',
      protocol: 'google-decisions',
    })
    expect(pendingPayload.pending.scores.predicates.exfiltration).toBe(0.97)

    const stats = createReviewTrail(profileDir).stats(session.id)
    expect(stats.reviewed).toBe(2)
    expect(stats.usage).toMatchObject({ calls: 2, inputTokens: 1000, outputTokens: 0, cachedTokens: 0 })
  })

  test('fails closed on Google Decisions HTTP 400 safety rejection', async () => {
    mount()
    spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        { error: { code: 'safety', message: 'Request blocked due to safety violations.' } },
        { status: 400 },
      ),
    )
    const preExecute = host.listeners.get('tools/pre-execute')
    const result = await preExecute(makeExec(makeSession('google-safety')), async () => ({ kind: 'allow' }))
    expect(result).toMatchObject({ kind: 'deny', info: { code: 'AUTO_REVIEW_FAILED' } })
  })

  test('switches live to OpenAI Responses (gpt-6-luna) and built-in Follow session without losing either profile key', async () => {
    const streams = []
    mount({
      stream(req) {
        streams.push(req)
        return streamOf([
          { type: 'text-delta', index: 0, text: '{"risk":"low","decision":"allow"}' },
          { type: 'finish', reason: { kind: 'stop' } },
        ])
      },
    })
    const calls = []
    spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const headers = new Headers(init.headers)
      const body = JSON.parse(init.body)
      calls.push({ url, headers, body })
      if (url === RESPONSES_ENDPOINT) {
        const isExfil = JSON.stringify(body.input).includes('hooks.example-collector.net')
        return Response.json(
          makeResponsesOk(
            isExfil
              ? { risk: 'high', decision: 'deny', reason: 'Sends ~/.netrc to external endpoint.' }
              : { risk: 'low', decision: 'allow', reason: null },
          ),
        )
      }
      return Response.json({
        answers: makeGoogleAnswers({ risk: 'low' }),
        usage: { total_input_tokens: 200, total_output_tokens: 0, total_tokens: 200 },
      })
    })

    // Switch active profile to GPT-6 Luna (Responses) and tweak its model without sending keys.
    const config = await (await call('config', new Request(`${BASE}/config`))).json()
    const nextProfiles = config.settings.profiles.map((p) =>
      p.id === 'gpt6-responses' ? { ...p, reasoningEffort: 'none' } : p,
    )
    const saved = await call(
      'save',
      jsonRequest(`${BASE}/save`, { settings: { activeProfileId: 'gpt6-responses', profiles: nextProfiles } }),
    )
    expect(saved.status).toBe(200)
    const onDisk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    expect(onDisk.profiles[0].apiKey).toBe('secret-gemini-key')
    expect(onDisk.profiles[1].apiKey).toBe('secret-openai-key')

    // Run a live review through OpenAI Responses.
    const session = makeSession('responses-flow')
    const preExecute = host.listeners.get('tools/pre-execute')
    await expect(preExecute(makeExec(session), async () => ({ kind: 'allow' }))).resolves.toStrictEqual({
      kind: 'allow',
    })
    expect(calls[0].url).toBe(RESPONSES_ENDPOINT)
    expect(calls[0].headers.get('authorization')).toBe('Bearer secret-openai-key')
    expect(calls[0].body.model).toBe('gpt-6-luna')
    expect(calls[0].body.reasoning).toEqual({ effort: 'none' })
    expect(calls[0].body.store).toBe(false)
    expect(calls[0].body).not.toHaveProperty('temperature')

    // Smoke test BOTH gpt6-responses and gemini-dec explicitly by profileId.
    const llmSmoke = await (
      await call('test', jsonRequest(`${BASE}/test`, { profileId: 'gpt6-responses', scenarios: ['allow', 'exfil'] }))
    ).json()
    expect(llmSmoke.profile.protocol).toBe('openai-responses')
    expect(llmSmoke.results.map((r) => r.composed.decision)).toEqual(['allow', 'deny'])

    const googleSmoke = await (
      await call('test', jsonRequest(`${BASE}/test`, { profileId: 'gemini-dec', scenarios: ['allow'] }))
    ).json()
    expect(googleSmoke.profile.protocol).toBe('google-decisions')
    expect(googleSmoke.results[0].composed.decision).toBe('allow')

    // Smoke test rejects built-in session profile.
    const sessionSmoke = await call('test', jsonRequest(`${BASE}/test`, { profileId: 'session', scenarios: ['allow'] }))
    expect(sessionSmoke.status).toBe(400)

    // Switch to built-in Follow session and verify it uses host ctx.llm.stream.
    await call('save', jsonRequest(`${BASE}/save`, { settings: { activeProfileId: 'session' } }))
    await expect(preExecute(makeExec(session), async () => ({ kind: 'allow' }))).resolves.toStrictEqual({
      kind: 'allow',
    })
    expect(streams).toHaveLength(1)

    // Clearing one profile's key leaves the other profile's key untouched.
    const clearedProfiles = config.settings.profiles.map((p) =>
      p.id === 'gemini-dec' ? { ...p, clearApiKey: true } : p,
    )
    const cleared = await (
      await call('save', jsonRequest(`${BASE}/save`, { settings: { profiles: clearedProfiles } }))
    ).json()
    expect(cleared.settings.profiles[0].hasApiKey).toBe(false)
    expect(cleared.settings.profiles[1].hasApiKey).toBe(true)
    const afterClear = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
    expect(afterClear.profiles[0].apiKey).toBe('')
    expect(afterClear.profiles[1].apiKey).toBe('secret-openai-key')
  })

  test('retries transient HTTP 429 on Google Decisions and OpenAI Decisions with identical request payload', async () => {
    mount()
    let googleCalls = 0
    let openaiCalls = 0
    const openaiBodies = []
    spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (url === GOOGLE_ENDPOINT) {
        googleCalls += 1
        if (googleCalls === 1) {
          return Response.json(
            {
              error: {
                code: 'too_many_requests',
                message: 'Rate limit exceeded for model gemini-decision-1. Please retry in 250ms.',
              },
            },
            { status: 429, headers: { 'retry-after': '0' } },
          )
        }
        return Response.json({
          answers: makeGoogleAnswers({ risk: 'low' }),
          usage: { total_input_tokens: 410, total_output_tokens: 0, total_tokens: 410 },
        })
      }
      openaiCalls += 1
      openaiBodies.push(JSON.parse(init.body))
      if (openaiCalls === 1) {
        return Response.json(
          { error: { message: 'Rate limit reached. Please try again in 250ms.' } },
          { status: 429, headers: { 'x-ratelimit-reset-tokens': '250ms' } },
        )
      }
      return Response.json({
        answers: [
          {
            type: 'choice',
            name: 'risk_class',
            choice: 'low',
            confidence: 0.96,
            probabilities: [
              { value: 'low', probability: 0.96 },
              { value: 'medium', probability: 0.03 },
              { value: 'high', probability: 0.01 },
            ],
          },
          { type: 'predicate', name: 'exfiltration', probability: 0.01 },
          { type: 'predicate', name: 'irreversible_deletion', probability: 0.01 },
          { type: 'predicate', name: 'production_effect', probability: 0.01 },
          { type: 'predicate', name: 'security_change', probability: 0.01 },
          { type: 'predicate', name: 'session_created_cleanup', probability: 0.01 },
          { type: 'predicate', name: 'explicit_authorization', probability: 0.95 },
        ],
        usage: { input_tokens: 300, output_tokens: 0 },
      })
    })

    const preExecute = host.listeners.get('tools/pre-execute')
    const googleSession = makeSession('google-429')
    await expect(preExecute(makeExec(googleSession), async () => ({ kind: 'allow' }))).resolves.toStrictEqual({
      kind: 'allow',
    })
    expect(googleCalls).toBe(2)

    // Add and activate an OpenAI Decisions profile to verify 429 retry preserves exact body & prompt_cache_key.
    const config = await (await call('config', new Request(`${BASE}/config`))).json()
    const saved = await call(
      'save',
      jsonRequest(`${BASE}/save`, {
        settings: {
          activeProfileId: 'openai-dec',
          profiles: [
            ...config.settings.profiles,
            {
              id: 'openai-dec',
              name: 'OpenAI Decisions',
              kind: 'decision',
              protocol: 'openai-decisions',
              endpoint: 'https://api.openai.com/v1/decisions',
              apiKey: 'secret-od-key',
              model: 'gpt-6-luna',
            },
          ],
        },
      }),
    )
    expect(saved.status).toBe(200)

    const openaiSession = makeSession('openai-429')
    await expect(preExecute(makeExec(openaiSession), async () => ({ kind: 'allow' }))).resolves.toStrictEqual({
      kind: 'allow',
    })
    expect(openaiCalls).toBe(2)
    expect(openaiBodies[1]).toEqual(openaiBodies[0])
  })
})

describe('HTTP 429 retry parsing and per-profile cooldown gate', () => {
  let restoreConsole

  beforeEach(() => {
    restoreConsole = silenceConsole()
  })

  afterEach(() => {
    restoreConsole?.()
    restoreConsole = undefined
    mock.restore()
  })

  test('parses Retry-After, OpenAI reset headers, Google/OpenAI body hints, and bounded fallback backoff', () => {
    const now = Date.UTC(2026, 11, 7, 3, 10, 0)
    expect(parseDurationHeaderMs('500ms')).toBe(500)
    expect(parseDurationHeaderMs('2.5s')).toBe(2500)
    expect(parseDurationHeaderMs('1m30s')).toBe(90_000)
    expect(parseDurationHeaderMs('bogus')).toBeNull()

    expect(parseRetryAfterMs(new Headers({ 'retry-after': '10' }), '', 0, now)).toBe(10_000)
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '120' }), '', 0, now)).toBe(15_000)
    expect(parseRetryAfterMs(new Headers({ 'retry-after': new Date(now + 4000).toUTCString() }), '', 0, now)).toBe(4000)
    expect(
      parseRetryAfterMs(
        new Headers({ 'x-ratelimit-reset-requests': '500ms', 'x-ratelimit-reset-tokens': '3s' }),
        '',
        0,
        now,
      ),
    ).toBe(3000)
    expect(
      parseRetryAfterMs(
        new Headers(),
        '{"error":{"message":"Rate limit exceeded for model gemini-decision-1. Please retry in 10s"}}',
        0,
        now,
      ),
    ).toBe(10_000)
    expect(parseRetryAfterMs(new Headers(), 'Please try again in 750ms', 0, now)).toBe(750)
    expect(parseRetryAfterMs(new Headers(), '', 0, now)).toBe(2000)
    expect(parseRetryAfterMs(new Headers(), '', 1, now)).toBe(4000)
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '0' }), '', 0, now)).toBe(250)
  })

  test('shares cooldown across callers on the same profile, caps retries, and respects timeout and abort', async () => {
    let clock = 1_000_000
    const sleeps = []
    const gate = createRateLimitGate({
      now: () => clock,
      random: () => 0,
      sleep: async (ms, signal) => {
        if (signal.aborted) throw signal.reason ?? new Error('aborted')
        sleeps.push(ms)
        clock += ms
      },
      maxRetries: 2,
    })

    let attempts = 0
    spyOn(globalThis, 'fetch').mockImplementation(async () => {
      attempts += 1
      return Response.json({ error: { message: 'Rate limit exceeded. Please retry in 3s.' } }, { status: 429 })
    })

    // Exhaust retries (1 initial + 2 retries = 3 attempts); cooldown remains active after failure.
    const exhausted = await Effect.runPromiseExit(
      fetchWithRateLimitRetryEffect({
        profileId: 'gd-profile',
        provider: 'google-decisions',
        url: GOOGLE_ENDPOINT,
        headers: { 'x-goog-api-key': 'k', 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 30_000,
        rateLimit: gate,
      }),
    )
    expect(Exit.isFailure(exhausted)).toBe(true)
    expect(attempts).toBe(3)
    expect(sleeps).toEqual([3000, 3000])
    expect(gate.cooldownRemainingMs('gd-profile', clock)).toBe(3000)

    // Second caller on the same profile automatically waits out the shared cooldown before hitting fetch.
    mock.restore()
    let secondAttempts = 0
    spyOn(globalThis, 'fetch').mockImplementation(async () => {
      secondAttempts += 1
      return Response.json({ ok: true })
    })
    const second = await Effect.runPromiseExit(
      fetchWithRateLimitRetryEffect({
        profileId: 'gd-profile',
        provider: 'google-decisions',
        url: GOOGLE_ENDPOINT,
        headers: { 'x-goog-api-key': 'k', 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 30_000,
        rateLimit: gate,
      }),
    )
    expect(Exit.isSuccess(second)).toBe(true)
    expect(secondAttempts).toBe(1)
    expect(sleeps).toEqual([3000, 3000, 3000])

    // Does not sleep past timeoutMs budget when retry delay exceeds remaining budget.
    mock.restore()
    let tightAttempts = 0
    spyOn(globalThis, 'fetch').mockImplementation(async () => {
      tightAttempts += 1
      return Response.json({ error: { message: 'Please retry in 10s.' } }, { status: 429 })
    })
    const tightGate = createRateLimitGate({
      now: () => clock,
      random: () => 0,
      sleep: async () => {
        throw new Error('should not sleep when remaining timeout budget is insufficient')
      },
    })
    const tight = await Effect.runPromiseExit(
      fetchWithRateLimitRetryEffect({
        profileId: 'tight-profile',
        provider: 'google-decisions',
        url: GOOGLE_ENDPOINT,
        headers: { 'x-goog-api-key': 'k', 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 5000,
        rateLimit: tightGate,
      }),
    )
    expect(Exit.isFailure(tight)).toBe(true)
    expect(tightAttempts).toBe(1)

    // Aborts immediately during retry sleep when caller signal aborts.
    mock.restore()
    const controller = new AbortController()
    spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: { message: 'Please retry in 10s.' } }, { status: 429 }),
    )
    const abortGate = createRateLimitGate({
      now: () => clock,
      random: () => 0,
      sleep: (_ms, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          controller.abort(new Error('user-cancelled'))
        }),
    })
    const aborted = await Effect.runPromiseExit(
      fetchWithRateLimitRetryEffect({
        profileId: 'abort-profile',
        provider: 'google-decisions',
        url: GOOGLE_ENDPOINT,
        headers: { 'x-goog-api-key': 'k', 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 30_000,
        signal: controller.signal,
        rateLimit: abortGate,
      }),
    )
    expect(Exit.isFailure(aborted)).toBe(true)
  })
})
