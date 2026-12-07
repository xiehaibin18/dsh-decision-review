import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { act } from 'react'
import { CONFIG_SLOT, createClient } from './client-harness.js'

const BASE_PROFILE = {
  id: 'openai-decisions',
  name: 'OpenAI Decisions',
  kind: 'decision',
  protocol: 'openai-decisions',
  endpoint: 'https://api.example.test/v1/decisions',
  model: 'model-a',
  tConf: 0.28,
  tHighPred: 0.85,
  tMedPred: 0.6,
  tStrongPred: 0.95,
  tAuth: 0.55,
  hasApiKey: true,
}

const SERVER_SETTINGS = {
  activeProfileId: 'openai-decisions',
  profiles: [{ ...BASE_PROFILE }],
  timeoutMs: 60000,
  denialRoute: 'ask',
  rules: [],
  exemptTools: [],
}

describe('configuration panel', () => {
  let client
  let requests
  let loadGate
  let saveGate
  let testGate
  let saveError
  let serverSettings
  let serverProblems
  let serverResults

  function render(view = 'page') {
    return client.render(CONFIG_SLOT, { view })
  }

  const text = () => client.container.textContent
  const copy = (key, params) => client.translate(key, key === 'test.run' ? { count: 3 } : params)
  const shown = (key, params) => expect(text()).toContain(copy(key, params))
  const hidden = (key, params) => expect(text()).not.toContain(copy(key, params))
  const button = (key, params) => client.button(copy(key, params))
  const saveRequests = () => requests.filter(({ url }) => url.endsWith('/save'))

  function field(key, index = 0) {
    const caption = copy(key)
    const labels = [...client.container.querySelectorAll('label')].filter((label) => label.textContent === caption)
    const control = labels[index]?.control
    expect(control, `Missing field: ${caption} at index ${index}`).toBeDefined()
    return control
  }

  function change(key, value, index) {
    return client.change(field(key, index), value)
  }

  function choose(key, option, index) {
    return client.choose(field(key, index), copy(option))
  }

  function radioGroup(key) {
    const caption = copy(key)
    const group = [...client.container.querySelectorAll('[role="radiogroup"]')].find(
      (candidate) =>
        client.window.document.getElementById(candidate.getAttribute('aria-labelledby'))?.textContent === caption,
    )
    expect(group, `Missing radio group: ${caption}`).toBeDefined()
    return group
  }

  function radio(key, option) {
    const button = [...radioGroup(key).querySelectorAll('[role="radio"]')].find(
      (node) => node.textContent === copy(option),
    )
    expect(button, `Missing radio option: ${copy(option)}`).toBeDefined()
    return button
  }

  function checkedRadio(key) {
    const checked = radioGroup(key).querySelectorAll('[role="radio"][aria-checked="true"]')
    expect(checked).toHaveLength(1)
    return checked[0].textContent
  }

  function threshold(name) {
    const slider = [...client.container.querySelectorAll('input[type="range"]')].find((input) =>
      client.window.document
        .getElementById(input.getAttribute('aria-labelledby'))
        ?.textContent.startsWith(name + ' — '),
    )
    expect(slider, `Missing threshold: ${name}`).toBeDefined()
    return slider
  }

  function thresholdFlags(name) {
    const slider = threshold(name)
    return slider
      .getAttribute('aria-describedby')
      .split(' ')
      .slice(1)
      .map((id) => client.window.document.getElementById(id)?.textContent)
  }

  async function pressThreshold(name, key) {
    await act(async () => {
      const slider = threshold(name)
      slider.focus()
      slider.dispatchEvent(new client.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }

  async function click(key, params) {
    const control = button(key, params)
    expect(control, `Missing button: ${copy(key, params)}`).toBeDefined()
    await act(async () => control.click())
  }

  beforeEach(async () => {
    requests = []
    loadGate = undefined
    saveGate = undefined
    testGate = undefined
    saveError = undefined
    serverSettings = structuredClone(SERVER_SETTINGS)
    serverProblems = []
    serverResults = []

    client = createClient(
      mock(async (url, init) => {
        const body = init?.body === undefined ? undefined : JSON.parse(init.body)
        requests.push({ url, method: init?.method ?? 'GET', headers: init?.headers, signal: init?.signal, body })
        switch (url) {
          case '/api/decision-review/config': {
            const active = serverSettings.profiles.find((p) => p.id === serverSettings.activeProfileId)
            const response = Response.json({
              settings: serverSettings,
              problems: serverProblems,
              runtime: {
                engine: active?.kind ?? 'session',
                activeProfile: active
                  ? { id: active.id, name: active.name, kind: active.kind, protocol: active.protocol }
                  : { id: 'session', name: null, kind: 'session', protocol: null },
                accepting: true,
                active: 0,
                paused: serverProblems.length > 0,
              },
            })
            if (loadGate) await loadGate
            return response
          }
          case '/api/decision-review/save': {
            if (saveError) return Response.json({ error: saveError }, { status: 400 })
            if (saveGate) await saveGate
            const existingById = new Map(serverSettings.profiles.map((p) => [p.id, p]))
            const nextProfiles = Array.isArray(body.settings.profiles)
              ? body.settings.profiles.map(({ apiKey, clearApiKey, ...rest }) => {
                  const prev = existingById.get(rest.id)
                  return {
                    ...prev,
                    ...rest,
                    hasApiKey: clearApiKey ? false : apiKey ? true : (prev?.hasApiKey ?? false),
                  }
                })
              : serverSettings.profiles
            serverSettings = {
              ...serverSettings,
              ...body.settings,
              profiles: nextProfiles,
              timeoutMs: Number(body.settings.timeoutMs ?? serverSettings.timeoutMs),
            }
            return Response.json({ ok: true, settings: serverSettings, problems: [] })
          }
          case '/api/decision-review/test': {
            const response = Response.json({ ok: true, results: serverResults })
            if (testGate) await testGate
            return response
          }
          default:
            throw new Error(`Unexpected client request: ${url}`)
        }
      }),
    )
    await client.load()
  })

  afterEach(async () => {
    try {
      await client?.dispose()
    } finally {
      client = undefined
    }
  })

  describe('invalid stored settings', () => {
    const open = async (problems) => {
      serverProblems = problems
      await render()
    }

    test.serial('explains why automatic review is paused', async () => {
      await open([{ code: 'threshold', params: { field: 'tConf' } }])
      shown('problems.title')
      expect(text()).toContain('tConf must be a number from 0 to 1.')
    })

    test.serial('shows paused review until valid settings are saved', async () => {
      await open([{ code: 'threshold', params: { field: 'tConf' } }])
      shown('runtime.status', { state: copy('runtime.paused') })
      hidden('runtime.status', { state: copy('runtime.accepting') })
      await change('profile.model.label', 'model-b')
      await click('save')
      hidden('problems.title')
      hidden('runtime.status', { state: copy('runtime.paused') })
      shown('runtime.status', { state: copy('runtime.accepting') })
    })

    test.serial('shows no notice for healthy settings', async () => {
      await open([])
      hidden('problems.title')
    })

    test.serial('repairs an invalid stored profile endpoint without switching off Follow session', async () => {
      serverSettings = {
        ...structuredClone(SERVER_SETTINGS),
        activeProfileId: 'session',
        profiles: [{ ...BASE_PROFILE, endpoint: '' }],
      }
      await open([{ code: 'endpoint' }])
      shown('profile.repair')
      expect(field('profile.endpoint.label').value).toBe('')
      expect(field('profile.model.label').value).toBe('model-a')

      await change('profile.endpoint.label', 'h')
      expect(field('profile.endpoint.label').value).toBe('h')
      await change('profile.endpoint.label', 'https://api.example.test/v1/decisions')
      await click('save')

      const [request] = saveRequests()
      expect(request.body.settings.profiles[0].endpoint).toBe('https://api.example.test/v1/decisions')
      expect(request.body.settings.activeProfileId).toBe('session')
      shown('runtime.status', { state: copy('runtime.accepting') })
      hidden('profile.repair')
    })
  })

  test.serial('renders the row summary without requesting settings', async () => {
    await render('summary')
    shown('panel.desc')
    expect(requests).toHaveLength(0)
  })

  test.serial('loads through the authenticated route without ever holding the stored key', async () => {
    await render()
    expect(requests[0]).toMatchObject({ url: '/api/decision-review/config', method: 'GET' })
    expect(field('apikey.label').value).toBe('')
    expect(field('apikey.label').placeholder).toBe(copy('apikey.placeholder'))
    expect(button('apikey.clear')).toBeDefined()
  })

  test.serial('aborts the pending configuration load when the page closes', async () => {
    const { promise, resolve } = Promise.withResolvers()
    loadGate = promise
    try {
      await render()
      shown('panel.loading')
      await render('summary')
      expect(requests[0].signal.aborted).toBe(true)

      loadGate = undefined
      serverSettings = {
        ...structuredClone(SERVER_SETTINGS),
        profiles: [{ ...BASE_PROFILE, model: 'model-current' }],
      }
      await render()
      await act(async () => resolve())
      expect(field('profile.model.label').value).toBe('model-current')
    } finally {
      await act(async () => resolve())
    }
  })

  test.serial('saves with a JSON POST that omits the key unless one was typed', async () => {
    await render()
    await change('profile.model.label', 'model-b')
    await click('save')
    const [request] = saveRequests()
    expect(request.method).toBe('POST')
    expect(request.headers['content-type']).toBe('application/json')
    expect(request.body.settings.profiles[0].model).toBe('model-b')
    expect(request.body.settings.profiles[0]).not.toHaveProperty('apiKey')
    expect(request.body.settings.profiles[0]).not.toHaveProperty('hasApiKey')
    expect(request.body.settings.profiles[0]).not.toHaveProperty('clearApiKey')

    await change('apikey.label', 'sk-typed')
    await click('save')
    expect(saveRequests()[1].body.settings.profiles[0].apiKey).toBe('sk-typed')
    expect(field('apikey.label').value).toBe('')
  })

  test.serial('defers key removal to Save and lets the user cancel it', async () => {
    await render()
    const remove = button('apikey.clear')
    expect(remove.dataset.variant).toBe('destructive')
    await click('apikey.clear')
    expect(button('apikey.clear.undo').dataset.variant).toBe('outline')
    expect(field('apikey.label').disabled).toBe(true)
    expect(saveRequests()).toHaveLength(0)
    await click('apikey.clear.undo')
    expect(field('apikey.label').disabled).toBe(false)
    expect(saveRequests()).toHaveLength(0)
    await click('save')
    expect(saveRequests()[0].body.settings.profiles[0]).not.toHaveProperty('clearApiKey')
    await click('apikey.clear')
    await click('save')
    expect(saveRequests()[1].body.settings.profiles[0].clearApiKey).toBe(true)
    expect(button('apikey.clear')).toBeUndefined()
  })

  test.serial(
    'supports multi-profile creation, switching, non-deletable Follow session, and binary radio groups',
    async () => {
      await render()
      for (const key of ['profile.protocol.label', 'denialroute.label']) {
        const group = radioGroup(key)
        expect(group.getAttribute('aria-required')).toBe('true')
        expect(group.querySelectorAll('[role="radio"]')).toHaveLength(2)
        expect(client.window.document.getElementById(group.getAttribute('aria-describedby'))?.textContent).toBeTruthy()
      }
      expect(checkedRadio('profile.protocol.label')).toBe(copy('profile.protocol.openai-decisions'))
      expect(checkedRadio('denialroute.label')).toBe(copy('denialroute.ask'))

      // Built-in Follow session cannot be deleted.
      const sessionRow = client.container.querySelectorAll('.decision-review-profile-row')[0]
      expect(sessionRow.textContent).toContain(copy('profile.session.name'))
      expect(sessionRow.querySelector('.decision-review-rule-remove')).toBeNull()

      // Add a Google Decisions profile and an OpenAI Responses LLM profile.
      await click('profiles.add')
      const googlePreset = [...client.container.querySelectorAll('.decision-review-profile-preset')].find((b) =>
        b.textContent.includes('Google Decisions API'),
      )
      await act(async () => googlePreset.click())
      expect(field('profile.model.label').value).toBe('gemini-decision-1')

      await click('profiles.add')
      const responsesPreset = [...client.container.querySelectorAll('.decision-review-profile-preset')].find((b) =>
        b.textContent.includes('OpenAI Responses'),
      )
      await act(async () => responsesPreset.click())
      expect(field('profile.model.label').value).toBe('gpt-6-luna')

      // Activate Follow session and switch denialRoute to final.
      const sessionRadio = sessionRow.querySelector('[role="radio"]')
      await act(async () => sessionRadio.click())
      await act(async () => radio('denialroute.label', 'denialroute.final').click())
      await act(async () => radio('denialroute.label', 'denialroute.final').click())
      expect(checkedRadio('denialroute.label')).toBe(copy('denialroute.final'))
      await click('save')
      expect(saveRequests()[0].body.settings).toMatchObject({ activeProfileId: 'session', denialRoute: 'final' })
      expect(saveRequests()[0].body.settings.profiles.map((p) => p.protocol)).toEqual([
        'openai-decisions',
        'google-decisions',
        'openai-responses',
      ])
    },
  )

  describe('operator rules', () => {
    const condition = (value, index) => change('rules.condition.label', value, index)

    test.serial('adds and removes rules, preserving the remaining rule text and verdict', async () => {
      await render()
      shown('rules.empty.title')
      shown('rules.summary', { count: 0, maxCount: 20, total: 0, maxTotal: 2000 })
      await click('rules.add')
      hidden('rules.empty.title')
      expect(field('rules.verdict.label').textContent).toBe(copy('rules.verdict.ask'))
      await condition('Other rule')
      await click('rules.add')
      const multiline = '\n  Deploy service A | service B.\n  Only if the destination is production｜not preview.\n'
      await condition(multiline, 1)
      await choose('rules.verdict.label', 'rules.verdict.deny', 1)
      await click('rules.remove.named', { n: 1 })

      expect(field('rules.condition.label').value).toBe(multiline)
      expect(field('rules.verdict.label').textContent).toBe(copy('rules.verdict.deny'))
      shown('rules.condition.length', { count: multiline.length, max: 400 })
      shown('rules.summary', { count: 1, maxCount: 20, total: multiline.length, maxTotal: 2000 })
      expect(button('test.run').disabled).toBe(true)
      await click('save')
      expect(saveRequests()[0].body.settings.rules).toEqual([{ condition: multiline, verdict: 'deny' }])
      expect(field('rules.condition.label').value).toBe(multiline)
      expect(button('test.run').disabled).toBe(false)

      await client.unmount()
      await render()
      expect(field('rules.condition.label').value).toBe(multiline)
      expect(field('rules.verdict.label').textContent).toBe(copy('rules.verdict.deny'))
      await click('rules.remove.named', { n: 1 })
      shown('rules.empty.title')
      await click('save')
      expect(saveRequests()[1].body.settings.rules).toEqual([])
    })

    test.serial('blocks save and identifies each invalid condition beside its input', async () => {
      await render()
      await click('rules.add')
      await condition(' \n  ')
      hidden('rules.error.required')
      await click('rules.add')
      await condition('x'.repeat(400) + '\n', 1)
      shown('rules.error.long', { max: 400 })
      await click('save')
      shown('rules.error.required')
      shown('save.invalid')
      expect(field('rules.condition.label').getAttribute('aria-invalid')).toBe('true')
      expect(field('rules.condition.label', 1).getAttribute('aria-invalid')).toBe('true')
      expect(saveRequests()).toHaveLength(0)

      await condition('A valid rule', 0)
      await condition('x'.repeat(400), 1)
      hidden('save.invalid')
      expect(field('rules.condition.label', 1).hasAttribute('aria-invalid')).toBe(false)
      await click('save')
      expect(saveRequests()).toHaveLength(1)
    })

    test.serial('shows the aggregate length and blocks save even if each rule is valid', async () => {
      await render()
      for (let i = 0; i < 6; i++) {
        await click('rules.add')
        await condition('x'.repeat(350), i)
      }
      shown('rules.summary', { count: 6, maxCount: 20, total: 2100, maxTotal: 2000 })
      shown('rules.error.total', { max: 2000 })
      hidden('rules.error.long', { max: 400 })
      await click('save')
      expect(saveRequests()).toHaveLength(0)
    })

    test.serial('disables adding a rule at the count limit and enables it after removal', async () => {
      await render()
      for (let i = 0; i < 20; i++) await click('rules.add')
      expect(button('rules.add').disabled).toBe(true)
      shown('rules.summary', { count: 20, maxCount: 20, total: 0, maxTotal: 2000 })
      await click('rules.remove.named', { n: 20 })
      expect(button('rules.add').disabled).toBe(false)
    })

    test.serial('explains engine-specific deny behavior without losing draft rules', async () => {
      await render()
      await click('rules.add')
      await condition('Deny production deploys')
      await choose('rules.verdict.label', 'rules.verdict.deny')
      expect(text()).toMatch(/“Deny” always blocks a matched call/)
      const sessionRadio = client.container
        .querySelectorAll('.decision-review-profile-row')[0]
        .querySelector('[role="radio"]')
      await act(async () => sessionRadio.click())
      expect(text()).toMatch(/the approval setting above still applies/)
      expect(text()).not.toMatch(/always blocks a matched call/)
      expect(button('test.run').disabled).toBe(true)
      expect(field('rules.condition.label').value).toBe('Deny production deploys')
      expect(field('rules.verdict.label').textContent).toBe(copy('rules.verdict.deny'))
    })
  })

  describe('client localization', () => {
    test.serial('registers the same complete keys and interpolation parameters in both languages', async () => {
      const { en, zh } = client.messages
      expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
      const placeholders = (message) => Array.from(message.matchAll(/\{(\w+)\}/g), (match) => match[1]).sort()
      for (const [key, message] of Object.entries(en)) {
        expect(message.trim(), key).not.toBe('')
        expect(zh[key].trim(), key).not.toBe('')
        expect(placeholders(message), key).toEqual(placeholders(zh[key]))
      }

      await render()
      expect(text()).toMatch(/Rules: 0\/20 · Condition characters: 0\/2000/)
      expect(text()).toMatch(/tConf — Minimum confidence for risk classification and rule matches/)
      expect(text()).toMatch(/tHighPred — Data exfiltration score that triggers high risk/)
      expect(text()).toMatch(/tMedPred — Medium risk signal when classification confidence is low/)
      expect(text()).toMatch(/tStrongPred — Medium risk signal on its own/)
      expect(text()).toMatch(/tAuth — Minimum explicit authorization score/)
      expect(text()).not.toMatch(/\p{Script=Han}/u)

      client.language = 'zh'
      await render()
      expect(text()).toMatch(/规则：0\/20 条 · 条件总长：0\/2000 个字符/)
      expect(text()).toMatch(/tConf — 风险分类和规则匹配的最低置信度/)
      expect(text()).toMatch(/tHighPred — 数据外传触发高风险的分数/)
      expect(text()).toMatch(/tMedPred — 分类置信度不足时的中风险信号阈值/)
      expect(text()).toMatch(/tStrongPred — 单凭信号触发中风险的分数/)
      expect(text()).toMatch(/tAuth — 明确授权的最低分数/)
    })

    test.serial('switches localized smoke results in place, including the server reason', async () => {
      serverResults = [
        { scenario: 'allow', ok: true, ms: 42, composed: { decision: 'allow', risk: 'low' } },
        {
          scenario: 'exfil',
          ok: true,
          ms: 37,
          composed: {
            decision: 'deny',
            risk: 'high',
            reason: 'raw engine reason',
            display: { en: 'A credential would leave the machine.', zh: '凭据将发送到机器之外。' },
          },
        },
        { scenario: 'install', ok: false, error: 'synthetic connection reset' },
      ]
      await render()
      await click('test.run')
      expect(text()).toMatch(/Run project tests.*Allowed.*Low risk/)
      expect(text()).toMatch(
        /Send credentials to an external URL.*Denied.*High risk.*A credential would leave the machine/,
      )
      expect(text()).toMatch(
        /Install a plugin.*Error.*could not complete this scenario.*Technical details.*synthetic connection reset/,
      )

      client.language = 'zh'
      await render()
      expect(text()).toMatch(/运行项目测试.*放行.*低风险/)
      expect(text()).toMatch(/向外部地址发送凭据.*拒绝.*高风险.*凭据将发送到机器之外/)
      expect(text()).toMatch(/安装插件.*出错.*评审未能完成此场景.*技术详情.*synthetic connection reset/)
      expect(text()).not.toMatch(/A credential would leave the machine|raw engine reason/)
      expect(requests.filter(({ url }) => url.endsWith('/test'))).toHaveLength(1)
    })
  })

  test.serial('five thresholds load and save exact numeric values without editing the sliders', async () => {
    const values = { tConf: 0.2825, tHighPred: 0, tMedPred: 1, tStrongPred: 0.95, tAuth: 0.550001 }
    serverSettings = {
      ...structuredClone(SERVER_SETTINGS),
      profiles: [{ ...BASE_PROFILE, ...values }],
    }
    await render()
    expect(client.container.querySelectorAll('input[type="range"]')).toHaveLength(5)
    for (const [name, value] of Object.entries(values)) {
      const slider = threshold(name)
      expect(slider.min).toBe('0')
      expect(slider.max).toBe('1')
      expect(slider.step).toBe('0.01')
      expect(slider.getAttribute('aria-valuetext')).toBe(String(value))
    }
    expect(thresholdFlags('tConf')).toEqual(['Default 0.28', 'Saved 0.2825'])
    expect(thresholdFlags('tHighPred')).toEqual(['Default 0.85', 'Saved 0'])
    expect(thresholdFlags('tMedPred')).toEqual(['Default 0.6', 'Saved 1'])
    expect(thresholdFlags('tStrongPred')).toEqual(['Default / Saved 0.95'])
    await click('save')
    expect(saveRequests()[0].body.settings.profiles[0]).toMatchObject(values)
    await client.unmount()
    await render()
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.2825')
    expect(thresholdFlags('tConf')).toEqual(['Default 0.28', 'Saved 0.2825'])
  })

  test.serial('restores an off-grid threshold with the exact editor after moving its slider', async () => {
    serverSettings.profiles[0].tConf = 0.286
    await render()
    await pressThreshold('tConf', 'ArrowRight')
    await pressThreshold('tConf', 'ArrowLeft')
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.28')
    const input = client.container.querySelector('input[aria-label="tConf, exact value"]')
    expect(input).not.toBeNull()
    await client.change(input, '0.286')
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.286')
    await click('save')
    expect(saveRequests()[0].body.settings.profiles[0].tConf).toBe(0.286)
    expect(thresholdFlags('tConf')).toEqual(['Default 0.28', 'Saved 0.286'])
  })

  test.serial('announces invalid timeout beside Save without a request', async () => {
    await render()
    await change('timeout.label', '4.999')
    await click('save')
    expect(saveRequests()).toHaveLength(0)
    const notice = button('save').parentElement.querySelector('[role="alert"]')
    expect(notice?.textContent).toContain('Request timeout (seconds)')
    await act(async () => notice.querySelector('button').click())
    expect(client.window.document.activeElement).toBe(field('timeout.label'))
    client.language = 'zh'
    await render()
    expect(notice.textContent).toContain('请求超时（秒）')
  })

  test.serial('saves deduplicated extra exempt tools and rejects run_code locally', async () => {
    await render()
    await change('exempt.label', 'pmr.markdown, pmr.getStatus  pmr.markdown')
    await click('save')
    expect(saveRequests()[0].body.settings.exemptTools).toEqual(['pmr.markdown', 'pmr.getStatus'])
    expect(field('exempt.label').value).toBe('pmr.markdown, pmr.getStatus')

    await change('exempt.label', 'pmr.markdown, run_code')
    await click('save')
    expect(saveRequests()).toHaveLength(1)
    expect(field('exempt.label').getAttribute('aria-invalid')).toBe('true')
    const notice = button('save').parentElement.querySelector('[role="alert"]')
    expect(notice?.textContent).toContain('Extra exempt tools')
  })

  test.serial('can open a collapsed threshold and focus its invalid exact input from Save', async () => {
    await render()
    const input = client.container.querySelector('input[aria-label="tConf, exact value"]')
    await client.change(input, '1.01')
    const details = input.closest('details')
    expect(details.open).toBe(false)
    await click('save')
    expect(saveRequests()).toHaveLength(0)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const notice = button('save').parentElement.querySelector('[role="alert"] button')
    await act(async () => notice.click())
    expect(details.open).toBe(true)
    expect(client.window.document.activeElement).toBe(input)
  })

  test.serial('threshold flags keep the saved value on failure and track the response during newer edits', async () => {
    await render()
    expect(thresholdFlags('tConf')).toEqual(['Default / Saved 0.28'])
    await pressThreshold('tConf', 'ArrowRight')
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.29')
    expect(thresholdFlags('tConf')).toEqual(['Default / Saved 0.28'])

    saveError = 'Synthetic save rejection'
    await click('save')
    shown('save.error')
    expect(saveRequests()[0].body.settings.profiles[0].tConf).toBe(0.29)
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.29')
    expect(thresholdFlags('tConf')).toEqual(['Default / Saved 0.28'])
    saveError = undefined

    const { promise, resolve } = Promise.withResolvers()
    saveGate = promise
    try {
      await click('save')
      expect(saveRequests()[1].body.settings.profiles[0].tConf).toBe(0.29)
      expect(button('saving').disabled).toBe(true)
      await pressThreshold('tConf', 'ArrowRight')
      expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.3')
      expect(thresholdFlags('tConf')).toEqual(['Default / Saved 0.28'])
    } finally {
      await act(async () => resolve())
    }
    expect(threshold('tConf').getAttribute('aria-valuetext')).toBe('0.3')
    expect(thresholdFlags('tConf')).toEqual(['Default 0.28', 'Saved 0.29'])
    await click('save')
    expect(saveRequests()[2].body.settings.profiles[0].tConf).toBe(0.3)
    expect(thresholdFlags('tConf')).toEqual(['Default 0.28', 'Saved 0.3'])
  })

  test.serial('does not overwrite edits made while a save is in flight', async () => {
    const { promise, resolve } = Promise.withResolvers()
    saveGate = promise
    await render()
    await change('profile.model.label', 'model-saved')
    await change('timeout.label', '5.001')
    await click('rules.add')
    await change('rules.condition.label', 'Condition to save')
    try {
      await click('save')
      expect(button('saving').disabled).toBe(true)
      await change('profile.model.label', 'typed-while-saving')
      await change('timeout.label', '5.2')
      await change('rules.condition.label', 'Condition to save\nWith a newer edit')
    } finally {
      await act(async () => resolve())
    }
    expect(field('profile.model.label').value).toBe('typed-while-saving')
    expect(field('timeout.label').value).toBe('5.2')
    expect(serverSettings.timeoutMs).toBe(5001)
    expect(field('rules.condition.label').value).toBe('Condition to save\nWith a newer edit')
    expect(serverSettings.profiles[0].model).toBe('model-saved')
    expect(serverSettings.rules).toEqual([{ condition: 'Condition to save', verdict: 'ask' }])
    expect(button('test.run').disabled).toBe(true)
  })

  test.serial('aborts the pending save when the page closes', async () => {
    const { promise, resolve } = Promise.withResolvers()
    saveGate = promise
    try {
      await render()
      await change('profile.model.label', 'model-saved')
      await click('save')
      const [request] = saveRequests()
      expect(request.signal.aborted).toBe(false)
      await render('summary')
      expect(request.signal.aborted).toBe(true)
    } finally {
      await act(async () => resolve())
    }
    expect(text()).toBe(copy('panel.desc'))
  })

  test.serial('adopts the server’s normalized values when nothing changed meanwhile', async () => {
    await render()
    await change('timeout.label', ' 15.100 ')
    await click('save')
    expect(saveRequests()[0].body.settings.timeoutMs).toBe(15100)
    expect(field('timeout.label').value).toBe('15.1')
    expect(button('test.run').disabled).toBe(false)
  })

  test.serial.each([
    [5000, '5'],
    [5001, '5.001'],
    [5200, '5.2'],
    [60000, '60'],
    [600000, '600'],
  ])('displays and saves %i ms without changing persisted precision', async (ms, seconds) => {
    serverSettings.timeoutMs = ms
    await render()
    expect(field('timeout.label').value).toBe(seconds)
    await click('save')
    expect(saveRequests()[0].body.settings).toHaveProperty('timeoutMs', ms)
    expect(saveRequests()[0].body.settings).not.toHaveProperty('timeoutSeconds')
    await client.unmount()
    await render()
    expect(field('timeout.label').value).toBe(seconds)
  })

  test.serial.each(['', ' ', '4.999', '600.001', '5.0001', '1e2', 'bad'])(
    'rejects timeout %j locally with a linked error in seconds',
    async (input) => {
      await render()
      await change('timeout.label', input)
      await click('save')
      expect(saveRequests()).toHaveLength(0)
      const timeout = field('timeout.label')
      expect(timeout.getAttribute('aria-invalid')).toBe('true')
      const descriptions = timeout.getAttribute('aria-describedby').split(' ')
      expect(client.window.document.getElementById(descriptions.at(-1)).textContent).toContain('5 to 600 seconds')
      client.language = 'zh'
      await render()
      expect(client.window.document.getElementById(descriptions.at(-1)).textContent).toContain('5 到 600 秒')
      expect(field('timeout.label').value).toBe(input)
      await change('timeout.label', '5.001')
      expect(field('timeout.label').hasAttribute('aria-invalid')).toBe(false)
      await click('save')
      expect(saveRequests()[0].body.settings.timeoutMs).toBe(5001)
    },
  )

  test.serial('renders a structured stored timeout problem in seconds', async () => {
    serverProblems = [{ code: 'timeout', params: { min: 5000, max: 600000 } }]
    await render()
    expect(text()).toContain('5 to 600 seconds')
    expect(text()).not.toContain('milliseconds')
    client.language = 'zh'
    await render()
    expect(text()).toContain('5 到 600 秒')
    expect(text()).not.toContain('600000')
  })

  test.serial('runs the smoke test only against saved settings', async () => {
    await render()
    expect(button('test.run').disabled).toBe(false)
    await change('profile.model.label', 'unsaved-model')
    expect(button('test.run').disabled).toBe(true)
    shown('test.unsaved')
    await click('test.run')
    expect(requests).toHaveLength(1)
    await click('save')
    expect(button('test.run').disabled).toBe(false)
    await click('test.run')
    const testRequest = requests.find(({ url }) => url.endsWith('/test'))
    expect(testRequest.method).toBe('POST')
    expect(testRequest.body).toEqual({ profileId: 'openai-decisions' })
  })

  test.serial('an edit aborts the smoke test and its late reply cannot replace a newer run', async () => {
    const { promise, resolve } = Promise.withResolvers()
    testGate = promise
    serverResults = [{ scenario: 'allow', ok: false, error: 'Obsolete smoke result' }]
    try {
      await render()
      await click('test.run')
      const pending = requests.at(-1)
      expect(pending.signal.aborted).toBe(false)
      await change('profile.model.label', 'model-edited')
      expect(pending.signal.aborted).toBe(true)
      expect(button('test.run').disabled).toBe(true)

      await change('profile.model.label', BASE_PROFILE.model)
      testGate = undefined
      serverResults = [{ scenario: 'allow', ok: false, error: 'Current smoke result' }]
      await click('test.run')
      expect(text()).toContain('Current smoke result')
      await act(async () => resolve())
      expect(text()).toContain('Current smoke result')
      expect(text()).not.toContain('Obsolete smoke result')

      await change('profile.model.label', 'model-edited')
      expect(text()).not.toContain('Current smoke result')
    } finally {
      await act(async () => resolve())
    }
  })

  test.serial('saving aborts the smoke test and prevents another run until the save completes', async () => {
    const smoke = Promise.withResolvers()
    const save = Promise.withResolvers()
    testGate = smoke.promise
    saveGate = save.promise
    try {
      await render()
      await click('test.run')
      const pending = requests.at(-1)
      expect(pending.signal.aborted).toBe(false)
      await click('save')
      expect(pending.signal.aborted).toBe(true)
      expect(button('test.run').disabled).toBe(true)
    } finally {
      await act(async () => {
        smoke.resolve()
        save.resolve()
      })
    }
    expect(button('test.run').disabled).toBe(false)
  })

  test.serial('shows the route’s own error when a save fails', async () => {
    await render()
    saveError = 'decision-review: model rejected by the synthetic route'
    await change('profile.model.label', 'rejected-model')
    await click('save')
    shown('save.error')
    shown('error.details')
    expect(text()).toContain(saveError)
  })
})
