import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { normalizeSettings, resolveActiveProfile } from '../dist/index.js'

let warn
beforeEach(() => {
  warn = spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

const DECISION_PROFILE = {
  id: 'openai-decisions',
  name: 'OpenAI Decisions',
  kind: 'decision',
  protocol: 'openai-decisions',
  endpoint: 'https://api.openai.com/v1/decisions',
  model: 'gpt-6-luna',
}

describe('timeoutMs', () => {
  test.each([
    ['an omitted value', {}, 60000],
    ['an empty string', { timeoutMs: '' }, 60000],
    ['an integer string', { timeoutMs: '15000' }, 15000],
    ['the minimum', { timeoutMs: 5000 }, 5000],
    ['the maximum', { timeoutMs: 600000 }, 600000],
  ])('normalizes %s when saving', (_scenario, raw, expected) => {
    expect(normalizeSettings(raw, { strict: true }).timeoutMs).toBe(expected)
  })

  test.each([
    ['a fractional number', 5000.5],
    ['a number below the minimum', 4999],
    ['a number above the maximum', 600001],
    ['an oversized number', 5000000000],
    ['a nonnumeric string', 'abc'],
  ])('rejects %s when saving', (_scenario, timeoutMs) => {
    expect(() => normalizeSettings({ timeoutMs }, { strict: true })).toThrow(/timeoutMs must be an integer/)
  })

  test.each([
    ['a fractional number', 5000.5],
    ['an oversized number', 5000000000],
  ])('defaults when reading %s from storage', (_scenario, timeoutMs) => {
    expect(normalizeSettings({ timeoutMs }).timeoutMs).toBe(60000)
  })

  test.each([
    ['false', false],
    ['true', true],
    ['an array', []],
    ['an object', {}],
    ['an object with a non-callable toString', { toString: null }],
    ['a hexadecimal string', '0x4000'],
  ])('does not coerce %s into a timeout', (_scenario, timeoutMs) => {
    expect(() => normalizeSettings({ timeoutMs }, { strict: true })).toThrow(/timeoutMs must be an integer/)
    const problems = []
    expect(normalizeSettings({ timeoutMs }, { problems }).timeoutMs).toBe(60000)
    expect(problems).toHaveLength(1)
  })
})

describe('profiles and legacy migration', () => {
  test('defaults to built-in Follow session with no custom profiles on a fresh install', () => {
    const settings = normalizeSettings(undefined, { strict: true })
    expect(settings.activeProfileId).toBe('session')
    expect(settings.profiles).toEqual([])
    expect(resolveActiveProfile(settings)).toEqual({ id: 'session', kind: 'session' })
  })

  test('normalizes decision (OpenAI + Google) and LLM (OpenAI Responses) profiles with protocol defaults', () => {
    const settings = normalizeSettings(
      {
        activeProfileId: 'gemini-dec',
        profiles: [
          { id: 'gemini-dec', name: 'Gemini Decision 1', kind: 'decision', protocol: 'google-decisions' },
          { id: 'gpt6-llm', name: 'GPT-6 Luna', kind: 'llm', protocol: 'openai-responses' },
        ],
      },
      { strict: true },
    )
    expect(settings.activeProfileId).toBe('gemini-dec')
    expect(settings.profiles[0]).toMatchObject({
      id: 'gemini-dec',
      kind: 'decision',
      protocol: 'google-decisions',
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      model: 'gemini-decision-1',
      tConf: 0.28,
      tAuth: 0.55,
    })
    expect(settings.profiles[1]).toMatchObject({
      id: 'gpt6-llm',
      kind: 'llm',
      protocol: 'openai-responses',
      endpoint: 'https://api.openai.com/v1/responses',
      model: 'gpt-6-luna',
      reasoningEffort: 'low',
    })
  })

  test('migrates legacy flat settings into an openai-decisions profile while preserving key, thresholds, and active mode', () => {
    const legacyDecisions = normalizeSettings(
      {
        engine: 'decisions',
        endpoint: 'https://proxy.example.test/v1/decisions',
        apiKey: 'legacy-secret',
        model: 'gpt-6-luna',
        tConf: 0.35,
        rules: [{ verdict: 'ask', condition: 'deploy' }],
        exemptTools: ['pmr.markdown'],
      },
      { strict: true },
    )
    expect(legacyDecisions.activeProfileId).toBe('openai-decisions')
    expect(legacyDecisions.profiles).toHaveLength(1)
    expect(legacyDecisions.profiles[0]).toMatchObject({
      id: 'openai-decisions',
      kind: 'decision',
      protocol: 'openai-decisions',
      endpoint: 'https://proxy.example.test/v1/decisions',
      apiKey: 'legacy-secret',
      model: 'gpt-6-luna',
      tConf: 0.35,
    })
    expect(legacyDecisions.rules).toEqual([{ verdict: 'ask', condition: 'deploy' }])
    expect(legacyDecisions.exemptTools).toEqual(['pmr.markdown'])

    const legacySession = normalizeSettings({ engine: 'session', apiKey: 'kept-key' }, { strict: true })
    expect(legacySession.activeProfileId).toBe('session')
    expect(legacySession.profiles[0].apiKey).toBe('kept-key')
  })

  test.each([
    ['reserved session id', [{ ...DECISION_PROFILE, id: 'session' }], /valid non-reserved id/],
    ['duplicate profile ids', [DECISION_PROFILE, DECISION_PROFILE], /duplicate profile id/],
    ['blank profile name', [{ ...DECISION_PROFILE, name: '   ' }], /name must be/],
    ['unknown kind', [{ ...DECISION_PROFILE, kind: 'custom' }], /kind must be decision or llm/],
    ['mismatched protocol for decision', [{ ...DECISION_PROFILE, protocol: 'openai-responses' }], /protocol must be/],
    [
      'mismatched protocol for llm',
      [{ id: 'bad-llm', name: 'Bad', kind: 'llm', protocol: 'google-decisions' }],
      /protocol must be/,
    ],
    [
      'invalid reasoningEffort',
      [{ id: 'bad-effort', name: 'Bad', kind: 'llm', protocol: 'openai-responses', reasoningEffort: 'ultra' }],
      /reasoningEffort must be/,
    ],
    [
      'more than 20 profiles',
      Array.from({ length: 21 }, (_, i) => ({ ...DECISION_PROFILE, id: `p-${i}`, name: `P ${i}` })),
      /20-profile limit/,
    ],
  ])('rejects %s when saving', (_scenario, profiles, errorPattern) => {
    expect(() => normalizeSettings({ activeProfileId: 'session', profiles }, { strict: true })).toThrow(errorPattern)
  })

  test('rejects unknown activeProfileId on save and falls back to session with a problem on load', () => {
    expect(() => normalizeSettings({ activeProfileId: 'missing-id', profiles: [] }, { strict: true })).toThrow(
      /activeProfileId/,
    )
    const problems = []
    const loaded = normalizeSettings({ activeProfileId: 'missing-id', profiles: [] }, { problems })
    expect(loaded.activeProfileId).toBe('session')
    expect(problems).toHaveLength(1)
    expect(problems[0].issue.code).toBe('active_profile')
  })
})

describe('thresholds', () => {
  test('accept numeric boundaries, decimals and scientific notation together', () => {
    const settings = normalizeSettings(
      {
        activeProfileId: 'openai-decisions',
        profiles: [
          { ...DECISION_PROFILE, tConf: 0, tHighPred: 1, tMedPred: '0.25', tStrongPred: ' .5 ', tAuth: '1e-1' },
        ],
      },
      { strict: true },
    )
    expect(settings.profiles[0]).toMatchObject({ tConf: 0, tHighPred: 1, tMedPred: 0.25, tStrongPred: 0.5, tAuth: 0.1 })
  })

  test.each([
    ['false', false],
    ['true', true],
    ['an empty array', []],
    ['a numeric array', [0.5]],
    ['an object', {}],
    ['an object with a non-callable toString', { toString: null }],
    ['a nonnumeric string', 'abc'],
    ['a hexadecimal string', '0x10'],
    ['the string Infinity', 'Infinity'],
    ['the string NaN', 'NaN'],
    ['a number above the maximum', 1.1],
    ['a number below the minimum', -0.1],
  ])('reject %s when saving', (_scenario, tAuth) => {
    expect(() => normalizeSettings({ profiles: [{ ...DECISION_PROFILE, tAuth }] }, { strict: true })).toThrow(
      /tAuth must be a number in \[0,1\]/,
    )
  })

  test.each([
    ['false', false],
    ['an empty array', []],
    ['an object with a non-callable toString', { toString: null }],
    ['a nonnumeric string', 'abc'],
  ])('report %s in storage and keep the default', (_scenario, tAuth) => {
    const problems = []
    const loaded = normalizeSettings({ profiles: [{ ...DECISION_PROFILE, tAuth }] }, { problems })
    expect(loaded.profiles[0].tAuth).toBe(0.55)
    expect(problems).toHaveLength(1)
    expect(problems[0].detail).not.toContain('abc')
  })
})

describe('rules', () => {
  test.each([
    ['an empty condition', [{ verdict: 'deny', condition: '' }], /rule 1.*non-empty condition/],
    ['an unknown verdict', [{ verdict: 'permit', condition: 'x' }], /rule 1.*known verdict/],
    ['a non-list value', 'deny|x', /must be a list/],
    ['a whitespace-only condition', [{ verdict: 'deny', condition: ' \n ' }], /non-empty condition/],
  ])('reject %s when saving', (_scenario, rules, problem) => {
    expect(() => normalizeSettings({ rules }, { strict: true })).toThrow(problem)
  })

  test.each([
    [
      'the rule count limit',
      Array.from({ length: 21 }, (_, index) => ({ verdict: 'ask', condition: `rule ${index}` })),
      /20-rule limit/,
    ],
    ['the per-condition limit', [{ verdict: 'ask', condition: 'x'.repeat(401) }], /longer than 400/],
    [
      'the total condition limit',
      Array.from({ length: 6 }, () => ({ verdict: 'ask', condition: 'x'.repeat(400) })),
      /2000 characters in total/,
    ],
    [
      'the per-condition limit counting surrounding whitespace',
      [{ verdict: 'deny', condition: ` ${'a'.repeat(399)} ` }],
      /longer than 400/,
    ],
  ])('reject a list exceeding %s when saving', (_scenario, rules, problem) => {
    expect(() => normalizeSettings({ rules }, { strict: true })).toThrow(problem)
  })

  test('drop a bad stored rule and report the problem', () => {
    const problems = []
    const settings = normalizeSettings(
      {
        rules: [
          { verdict: 'permit', condition: 'x' },
          { verdict: 'ask', condition: 'ok' },
        ],
      },
      { problems },
    )
    expect(settings.rules).toStrictEqual([{ condition: 'ok', verdict: 'ask' }])
    expect(problems).toHaveLength(1)
    expect(problems[0].detail).toMatch(/stored rule 1 was dropped/)
  })
})

describe('Profile route fields', () => {
  test('use the default endpoint and model when both fields are omitted on a profile', () => {
    const settings = normalizeSettings(
      {
        profiles: [{ id: 'dec', name: 'OpenAI Decisions', kind: 'decision', protocol: 'openai-decisions' }],
      },
      { strict: true },
    )
    expect(settings.profiles[0]).toMatchObject({ endpoint: 'https://api.openai.com/v1/decisions', model: 'gpt-6-luna' })
  })

  test('trim and accept a custom HTTP endpoint and model', () => {
    const settings = normalizeSettings(
      {
        profiles: [
          {
            ...DECISION_PROFILE,
            endpoint: ' http://localhost:4000/review?route=local ',
            model: ' review/model-2 ',
          },
        ],
      },
      { strict: true },
    )
    expect(settings.profiles[0]).toMatchObject({
      endpoint: 'http://localhost:4000/review?route=local',
      model: 'review/model-2',
    })
  })
})

describe('exemptTools', () => {
  test('trim and deduplicate valid tool names when saving', () => {
    const settings = normalizeSettings(
      { exemptTools: [' pmr.markdown ', 'pmr.getStatus', 'pmr.markdown'] },
      { strict: true },
    )
    expect(settings.exemptTools).toStrictEqual(['pmr.markdown', 'pmr.getStatus'])
  })

  test.each([
    ['a non-list value', 'pmr.markdown', /exemptTools must be a list/],
    ['a blank entry', [' '], /without whitespace/],
    ['an entry with internal whitespace', ['pmr markdown'], /without whitespace/],
    ['the reserved run_code wrapper', ['run_code'], /reserved run_code/],
    ['an overly long name', ['a'.repeat(129)], /longer than 128/],
    ['more than 50 entries', Array.from({ length: 51 }, (_, i) => `tool_${i}`), /50-tool limit/],
  ])('reject %s when saving', (_scenario, exemptTools, problem) => {
    expect(() => normalizeSettings({ exemptTools }, { strict: true })).toThrow(problem)
  })

  test('drop bad stored entries and report the problem', () => {
    const problems = []
    const settings = normalizeSettings({ exemptTools: ['run_code', 'pmr.markdown'] }, { problems })
    expect(settings.exemptTools).toStrictEqual(['pmr.markdown'])
    expect(problems).toHaveLength(1)
    expect(problems[0].issue).toEqual({ code: 'exempt_tool_reserved', params: { n: 1 } })
  })
})
