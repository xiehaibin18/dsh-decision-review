import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { assertScopedStylesheet } from './check-stylesheet.mjs'
import {
  jsonRequest,
  makeAnswers,
  makeExec,
  makeHost,
  makeProfileDir,
  makeSession,
  removeDir,
  streamOf,
} from '../test/fixtures.js'

const PACKAGE = '@local/decision-review'
const API = 'http://decision-review.example.test/api/decision-review'
const ENDPOINT = 'https://provider.example.test/v1/decisions'
const GOOGLE_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions'
const RESPONSES_ENDPOINT = 'https://api.openai.com/v1/responses'
const KEY = 'node-probe-fixture-key'
const GOOGLE_KEY = 'node-probe-google-key'
const RESPONSES_KEY = 'node-probe-responses-key'

assert.equal(process.release.name, 'node')
assert.equal(process.versions.bun, undefined)
assert.equal(process.permission.has('child'), false)
const entry = import.meta.resolve(PACKAGE)
assert.equal(entry, new URL('../node_modules/@local/decision-review/index.js', import.meta.url).href)

globalThis.fetch = async () => {
  throw new Error('Unexpected fetch during package load')
}
const server = await import(PACKAGE)
assert.equal(server.name, 'decision-review')
assert.ok(server.inject.includes('permissionPresets'))
await verifyClient()
await verifyServer()
console.info(`Node ${process.version}: installed exports, resources, client loader, and both review engines passed`)

async function verifyClient() {
  for (const language of ['en', 'zh']) {
    const locale = JSON.parse(await readExport(`/locale/${language}.json`))
    assert.ok(locale.meta.title && locale.meta.description)
  }
  assert.match(await readExport('/icon'), /<svg\b/)
  assert.match(await readFile(new URL('cordis.patch.yml', entry), 'utf8'), /name: '@local\/decision-review'/)

  let registration
  const styles = []
  const document = {
    createElement(tag) {
      assert.equal(tag, 'style')
      const style = {
        textContent: '',
        setAttribute(name, value) {
          assert.equal(name, 'data-decision-review')
          assert.equal(value, '')
        },
        remove() {
          const index = styles.indexOf(style)
          assert.notEqual(index, -1)
          styles.splice(index, 1)
        },
      }
      return style
    },
    head: {
      append(style) {
        styles.push(style)
      },
    },
  }
  new Script(await readExport('/client')).runInNewContext({
    document,
    window: {
      __ModuleLoader__: {
        load(value) {
          assert.equal(registration, undefined)
          registration = value
        },
      },
    },
  })
  assert.equal(registration.id, PACKAGE)
  const allowedClientModules = [
    '@deepseek-ai/dsh-client-ui-primitives/client',
    'react',
    'react-dom',
    'react/jsx-runtime',
  ]
  const requires = new Set()
  const client = registration.factory((name) => {
    assert.ok(allowedClientModules.includes(name), `Unexpected client dependency: ${name}`)
    requires.add(name)
    if (name === 'react') {
      // Components create contexts and wrapper definitions at module load time.
      // Real behavior is exercised by the installed-byte React DOM tests and temporary DSH.
      return {
        createContext: () => ({}),
        forwardRef: (component) => component,
        memo: (component) => component,
      }
    }
    if (name === '@deepseek-ai/dsh-client-ui-primitives/client') {
      return {
        languageForPath: () => undefined,
        useCodeHighlighter: () => () => undefined,
      }
    }
    return {}
  })
  assert.deepEqual([...requires].sort(), allowedClientModules)
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale'])
  const slots = []
  let localeRegistered = false
  const dispose = client.apply({
    locale: {
      register(namespace, messages) {
        assert.equal(namespace, 'decision-review')
        for (const language of ['en', 'zh']) assert.ok(messages[language]['panel.title'])
        localeRegistered = true
        return () => {
          localeRegistered = false
        }
      },
    },
    slots: {
      inject(_slot, setup) {
        return setup()
      },
      register({ name }, render) {
        assert.equal(typeof render, 'function')
        slots.push(name)
      },
    },
  })
  assert.equal(styles.length, 1)
  assert.match(styles[0].textContent, /\.decision-review-panel/)
  assert.match(styles[0].textContent, /\.dr\\:/)
  assertScopedStylesheet(styles[0].textContent)
  assert.equal(localeRegistered, true)
  assert.deepEqual(slots, [
    'plugins.row.config',
    'plugins.detail.badge',
    'conversation.composer.dock',
    'conversation.composer',
  ])
  dispose()
  assert.equal(styles.length, 0)
  assert.equal(localeRegistered, false)
}

function readExport(subpath) {
  return readFile(new URL(import.meta.resolve(PACKAGE + subpath)), 'utf8')
}

async function verifyServer() {
  const profile = makeProfileDir()
  const settingsFile = join(profile, 'decision-review.settings.json')
  const trailFile = join(profile, 'decision-review.log.jsonl')
  const session = makeSession('node-probe')
  const pinned = makeSession('workspace-write')
  const fresh = { id: 'fresh', header: { origin: 'main' }, seq: 0 }
  const allow = async () => ({ kind: 'allow' })
  const calls = []
  let reply = async () => Response.json({ answers: makeAnswers() })
  globalThis.fetch = async (url, request) => {
    assert.equal(request.method, 'POST')
    assert.ok(request.signal instanceof AbortSignal)
    const headers = new Headers(request.headers)
    const body = JSON.parse(request.body)
    calls.push({ url, body })
    if (url === GOOGLE_ENDPOINT) {
      assert.equal(headers.get('x-goog-api-key'), GOOGLE_KEY)
      assert.equal(headers.get('authorization'), null)
      return Response.json({
        answers: {
          risk_class: { type: 'choice', choice: 'low', confidence: 0.96, probabilities: { low: 0.96 } },
          exfiltration: { type: 'noul', noul: 0.02, confidence: 0.98 },
          irreversible_deletion: { type: 'noul', noul: 0.02, confidence: 0.98 },
          production_effect: { type: 'noul', noul: 0.02, confidence: 0.98 },
          security_change: { type: 'noul', noul: 0.02, confidence: 0.98 },
          session_created_cleanup: { type: 'noul', noul: 0.02, confidence: 0.98 },
          explicit_authorization: { type: 'noul', noul: 0.9, confidence: 0.9 },
        },
        usage: { total_input_tokens: 300, total_output_tokens: 0, total_tokens: 300 },
      })
    }
    if (url === RESPONSES_ENDPOINT) {
      assert.equal(headers.get('authorization'), `Bearer ${RESPONSES_KEY}`)
      assert.equal(body.temperature, undefined)
      assert.equal(body.store, false)
      return Response.json({
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: '{"risk":"low","decision":"allow","reason":null}' }],
          },
        ],
        usage: { input_tokens: 500, output_tokens: 18, input_tokens_details: { cached_tokens: 250 } },
      })
    }
    assert.equal(url, ENDPOINT)
    assert.equal(headers.get('authorization'), `Bearer ${KEY}`)
    return reply(request.signal)
  }
  const streams = []
  const options = {
    profileContext: { name: 'node-probe', dir: profile },
    currentPreset: (current) => (current === session ? 'auto' : 'workspace-write'),
    sessions: [session, pinned, fresh],
    stream(request) {
      streams.push(request)
      return streamOf([
        { type: 'text-delta', index: 0, text: '{"risk":"medium","decision":"deny"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ])
    },
  }
  let host = makeHost(options)
  const preExecute = () => host.listeners.get('tools/pre-execute')
  const review = (current = session, next = allow) => preExecute()(makeExec(current), next)
  const api = async (route, body) => {
    const url = new URL(`${API}/${route}`)
    const request = body === undefined ? new Request(url) : jsonRequest(url, body)
    const response = await host.routes.get(url.pathname).fetch(request)
    const payload = await response.text()
    assert.equal(response.status, 200, `${request.method} ${route}: ${payload}`)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok(!payload.includes(KEY))
    return JSON.parse(payload)
  }

  try {
    server.apply(host.ctx)
    assert.equal(host.autoRegistered, true)
    await host.emit('agent/created', { agent: { session: fresh }, source: 'startup' })
    assert.deepEqual(host.presetCalls, [{ session: fresh, preset: 'auto' }])

    const { settings } = await api('save', {
      settings: {
        activeProfileId: 'openai-decisions',
        profiles: [
          {
            id: 'openai-decisions',
            name: 'OpenAI Decisions',
            kind: 'decision',
            protocol: 'openai-decisions',
            endpoint: ENDPOINT,
            model: 'decisions-fixture',
            apiKey: KEY,
          },
          {
            id: 'google-decisions',
            name: 'Gemini Decision 1',
            kind: 'decision',
            protocol: 'google-decisions',
            endpoint: GOOGLE_ENDPOINT,
            model: 'gemini-decision-1',
            apiKey: GOOGLE_KEY,
          },
          {
            id: 'gpt6-responses',
            name: 'GPT-6 Luna (Responses)',
            kind: 'llm',
            protocol: 'openai-responses',
            endpoint: RESPONSES_ENDPOINT,
            model: 'gpt-6-luna',
            reasoningEffort: 'low',
            apiKey: RESPONSES_KEY,
          },
        ],
      },
    })
    assert.equal(settings.profiles[0].hasApiKey, true)
    assert.equal(JSON.parse(await readFile(settingsFile, 'utf8')).profiles[0].apiKey, KEY)
    assert.equal((await stat(settingsFile)).mode & 0o777, 0o600)
    assert.deepEqual(await review(pinned), { kind: 'allow' })
    assert.equal(calls.length, 0)
    assert.deepEqual(await review(), { kind: 'allow' })
    const smoke = await api('test', { scenarios: ['allow'] })
    assert.equal(smoke.results[0].composed.decision, 'allow')
    const googleSmoke = await api('test', { profileId: 'google-decisions', scenarios: ['allow'] })
    assert.equal(googleSmoke.results[0].composed.decision, 'allow')
    const responsesSmoke = await api('test', { profileId: 'gpt6-responses', scenarios: ['allow'] })
    assert.equal(responsesSmoke.results[0].composed.decision, 'allow')
    assert.deepEqual(
      calls.map(({ body }) => body.model),
      ['decisions-fixture', 'decisions-fixture', 'gemini-decision-1', 'gpt-6-luna'],
    )

    await api('save', { settings: { activeProfileId: 'session' } })
    const asked = await review()
    assert.equal(asked.kind, 'ask')
    assert.match(asked.displayReason.en, /denied this call as medium risk/)
    assert.equal(streams.length, 1)
    assert.equal(streams[0].provider, 'fixture')
    assert.equal(streams[0].model, 'fixture')
    assert.equal(streams[0].purpose, 'auto-review')
    assert.equal(calls.length, 4)

    await host.dispose()
    assert.deepEqual(
      host.presetCalls.slice(1),
      [session, fresh].map((live) => ({ session: live, preset: 'danger-full-access' })),
    )
    assert.equal(host.autoRegistered, false)
    assert.equal(host.routes.size, 0)
    assert.equal(host.listeners.has('tools/pre-execute'), false)
    host = makeHost(options)
    server.apply(host.ctx)
    const config = await api('config')
    assert.equal(config.settings.activeProfileId, 'session')
    assert.equal(config.settings.profiles[0].hasApiKey, true)
    const stats = await api(`stats?session=session-${session.id}`)
    assert.equal(stats.reviewed, 2)
    assert.equal(stats.passRate, 50)
    assert.equal(stats.activeProfile.id, 'session')
    const records = (await readFile(trailFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      records.map(({ engine, route }) => [engine, route]),
      [
        ['decision', 'allow'],
        ['session', 'ask'],
      ],
    )
    assert.equal((await stat(trailFile)).mode & 0o777, 0o600)

    await api('save', { settings: { activeProfileId: 'openai-decisions' } })
    const started = Promise.withResolvers()
    reply = (signal) => {
      signal.throwIfAborted()
      started.resolve(signal)
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    let downstream = false
    const pending = review(session, async () => {
      downstream = true
      return allow()
    })
    const signal = await started.promise
    await host.dispose()
    assert.equal(signal.aborted, true)
    assert.deepEqual(await pending, { kind: 'cancel' })
    assert.equal(downstream, false)
  } finally {
    await host.dispose()
    removeDir(profile)
  }
}
