import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import {
  DEFAULT_QUOTAS, SITE_URL, estimateBalances, normalizeOrigin, normalizeUpstream, nextResetAt, modelNames,
} from '../lib/common.js'
import { sanitizeSite } from '../lib/connection.js'
import { apply, createHostService } from '../lib/host.js'
import plugin, { inject } from '../index.mjs'

const DAY = '2026-12-25'
const AT = Date.parse('2026-12-25T13:00:00Z') // 05:00 PST
const RESET = Date.parse('2026-12-26T08:00:00Z')

const baseAccount = (extra = {}) => ({
  accountId: 'acc_deadbeef1234',
  email: 'user@example.com',
  status: 'ready',
  sessionDead: false,
  g1Tier: 'TIER1',
  dailyBucket: DAY,
  requestsCount: 10,
  modelCounts: { 'gemini-helium': 20, 'gemini-4-neon': 5 },
  history: { '2026-12-24': { dailyModelCounts: { 'gemini-helium': 90 } } },
  cooldowns: [],
  ...extra,
})

const rawPayload = (accounts, extra = {}) => ({
  ok: true,
  tenantId: 'tenant-a',
  accounts,
  quotaClock: { day: DAY, nextResetAt: RESET, serverNow: AT },
  ...extra,
})

// ---------- common.js ----------

test('common: TIER1/TIER0 mixed, error + sessionDead excluded', () => {
  const accounts = [
    baseAccount(),
    baseAccount({ accountId: 'acc_tier0x', g1Tier: 'TIER0', modelCounts: { 'gemini-helium': 80 } }),
    baseAccount({ accountId: 'acc_errxxx', status: 'error', requestsCount: 99, modelCounts: { 'gemini-helium': 1 } }),
    baseAccount({ accountId: 'acc_deadxx', sessionDead: true, requestsCount: 50, modelCounts: { 'gemini-helium': 1 } }),
  ]
  const d = normalizeUpstream(rawPayload(accounts), DEFAULT_QUOTAS, AT)
  assert.equal(d.readyCount, 2)
  assert.equal(d.deadAccountCount, 1)
  const helium = d.models.find((m) => m.model === 'gemini-helium')
  // limits: TIER1 -> PRO 100, TIER0 -> same-tier peak 100 (history 90 is below 100);
  // used 20 + 80 = 100, capacity 200, remaining 100
  assert.equal(helium.capacity, 200)
  assert.equal(helium.used, 100)
  assert.equal(helium.remaining, 100)
  // error/dead accounts are cut out of capacity, used and requestsToday
  assert.equal(helium.exhausted, 0)
  assert.equal(helium.percent, 50)
  // requestsToday sums every account in today's bucket (error/dead accounts are
  // only removed from schedulable capacity/remaining/used, not from request totals)
  assert.equal(d.requestsToday, 10 + 10 + 99 + 50)
  const errAcct = d.accounts.find((a) => a.accountId === 'acc_errxxx')
  assert.equal(errAcct.available, false)
  assert.equal(errAcct.perModel['gemini-helium'].remaining, null)
  const dead = d.accounts.find((a) => a.accountId === 'acc_deadxx')
  assert.equal(dead.available, false)
  assert.equal(dead.sessionDead, true)
  assert.equal(dead.perModel['gemini-helium'].remaining, null)
})

test('common: cross-day bucket isolated from today modelCounts and requestsToday', () => {
  const accounts = [
    baseAccount({ dailyBucket: '2026-12-24', requestsCount: 77, modelCounts: { 'gemini-helium': 99 } }),
    baseAccount({ accountId: 'acc_today1', requestsCount: 5, modelCounts: { 'gemini-helium': 7 } }),
  ]
  const d = normalizeUpstream(rawPayload(accounts), DEFAULT_QUOTAS, AT)
  const stale = d.accounts[0]
  assert.equal(stale.available, false)
  assert.equal(stale.perModel['gemini-helium'].used, 0)
  assert.equal(stale.requests, 77)
  const helium = d.models.find((m) => m.model === 'gemini-helium')
  assert.equal(helium.used, 7)
  assert.equal(helium.capacity, 100)
  assert.equal(helium.remaining, 93)
  assert.equal(d.requestsToday, 5)
  // stale day modelCounts do not leak into per-account modelCounts
  assert.deepEqual(stale.modelCounts, {})
})

test('common: cooldown blocks only that model, other models of same account remain scheduled', () => {
  const accounts = [
    baseAccount({
      modelCounts: { 'gemini-helium': 20, 'gemini-4-neon': 5 },
      cooldowns: [{ model: 'gemini-helium', until: AT + 300000 }],
    }),
  ]
  const d = normalizeUpstream(rawPayload(accounts), DEFAULT_QUOTAS, AT)
  const a = d.accounts[0]
  assert.equal(a.available, true)
  assert.equal(a.perModel['gemini-helium'].cooling, true)
  assert.equal(a.perModel['gemini-helium'].ready, false)
  assert.equal(a.perModel['gemini-helium'].remaining, null)
  assert.equal(a.perModel['gemini-helium'].until, AT + 300000)
  assert.equal(a.perModel['gemini-4-neon'].cooling, false)
  assert.equal(a.perModel['gemini-4-neon'].ready, true)
  assert.equal(a.perModel['gemini-4-neon'].remaining, 45) // PRO 50 - 5 used
  const helium = d.models.find((m) => m.model === 'gemini-helium')
  assert.equal(helium.ready, 0)
  assert.equal(helium.cooling, 1)
  assert.equal(helium.capacity, 0)
  const neon = d.models.find((m) => m.model === 'gemini-4-neon')
  assert.equal(neon.ready, 1)
  assert.equal(neon.remaining, 45)
  assert.equal(d.coolingCount, 1)
})

test('common: same-tier history peak fallback; history excluded from today used', () => {
  const accounts = [
    baseAccount({
      accountId: 'acc_hist001',
      g1Tier: 'TIER0',
      modelCounts: {}, // not tracked by quota map, so tier peak applies
      history: { '2026-12-20': { dailyModelCounts: { 'gemini-x': 40 } } },
    }),
    baseAccount({
      accountId: 'acc_hist002',
      g1Tier: 'TIER0',
      modelCounts: { 'gemini-x': 12 },
      history: { '2026-12-21': { dailyModelCounts: { 'gemini-x': 55 } } },
    }),
  ]
  const d = normalizeUpstream(rawPayload(accounts), {}, AT)
  const x = d.models.find((m) => m.model === 'gemini-x')
  assert.equal(x.capacity, 110) // peak 55 per TIER0 account * 2 accounts
  assert.equal(x.used, 12) // history not added into today's used
  assert.equal(x.remaining, 98)
  assert.equal(x.source, '同档单日峰值')
  // per-account: acc1 limit 55 used 0 -> 55; acc2 limit 55 used 12 -> 43
  assert.equal(d.accounts[0].perModel['gemini-x'].limit, 55)
  assert.equal(d.accounts[0].perModel['gemini-x'].remaining, 55)
  assert.equal(d.accounts[1].perModel['gemini-x'].remaining, 43)
})

test('common: unknown limit account not counted as full and percent is null', () => {
  // A ready TIER0 account with no resolvable per-tier peak for this model:
  // it must be counted as unknown, contribute no capacity, and leave percent null.
  const accounts = [
    baseAccount({ accountId: 'acc_unknown1', g1Tier: 'TIER0', modelCounts: {}, history: {} }),
  ]
  // quota value 0 is a valid manual per-account limit that resolves to 0 -> unknown
  const est = estimateBalances(rawPayload(accounts), { 'mystery-model': 0 }, AT)
  const mm = est.models.find((x) => x.model === 'mystery-model')
  assert.equal(mm.unknown, 1)
  assert.equal(mm.ready, 1)
  assert.equal(mm.capacity, 0)
  assert.equal(mm.remaining, 0)
  assert.equal(mm.percent, null)
  assert.equal(mm.used, 0)
  // an account without any quota/peak source is not marked unknown by PRO rules
  // contrast: a tracked model has a numeric percent
  const d2 = estimateBalances(rawPayload([baseAccount()]), DEFAULT_QUOTAS, AT)
  const helium = d2.models.find((x) => x.model === 'gemini-helium')
  assert.equal(helium.unknown, 0)
  assert.equal(helium.percent, 80)
})

test('common: retired argon models filtered out everywhere', () => {
  const accounts = [
    baseAccount({
      modelCounts: { 'models/4-argon-high': 3, 'argon-med': 4, '4-argon': 1, 'gemini-helium': 20 },
      history: { '2026-12-24': { dailyModelCounts: { 'models/4-argon-high': 9 } } },
      cooldowns: [{ model: 'argon', until: AT + 1000 }],
    }),
  ]
  const quotas = { ...DEFAULT_QUOTAS, '4-argon-high': 10, 'argon': 5 }
  const names = modelNames(accounts, quotas)
  assert.equal(names.some((n) => n.includes('argon')), false)
  const d = normalizeUpstream(rawPayload(accounts), quotas, AT)
  assert.equal(d.models.some((m) => m.model.includes('argon')), false)
  assert.equal(d.quotas['4-argon-high'], undefined)
})

test('common: nextResetAt Pacific rollover (winter 08:00Z, summer 07:00Z)', () => {
  // winter PST = UTC-8
  assert.equal(nextResetAt({}, AT), Date.parse('2026-12-26T08:00:00Z'))
  // explicit clock preference when in future, ignore stale
  const future = AT + 3600000
  assert.equal(nextResetAt({ nextResetAt: future }, AT), future)
  assert.equal(nextResetAt({ nextResetAt: AT - 1000 }, AT), Date.parse('2026-12-26T08:00:00Z'))
  // summer PDT = UTC-7
  assert.equal(nextResetAt({}, Date.parse('2026-07-01T12:00:00Z')), Date.parse('2026-07-02T07:00:00Z'))
  // 2026-07-15T06:00Z is 23:00 PDT on Jul 14 -> reset is Jul 15 07:00Z
  assert.equal(nextResetAt({}, Date.parse('2026-07-15T06:00:00Z')), Date.parse('2026-07-15T07:00:00Z'))
  assert.equal(nextResetAt({}, Date.parse('2026-07-15T07:00:00Z')), Date.parse('2026-07-16T07:00:00Z'))
})

test('common: perModel remaining sum strictly equals aggregate remaining', () => {
  const accounts = [
    baseAccount(),
    baseAccount({ accountId: 'acc_second1', g1Tier: 'TIER1', modelCounts: { 'gemini-helium': 20, 'gemini-4-neon': 5 } }),
  ]
  const d = normalizeUpstream(rawPayload(accounts), DEFAULT_QUOTAS, AT)
  for (const m of d.models) {
    const sum = d.accounts.reduce((acc, a) => acc + (a.perModel[m.model]?.remaining ?? 0), 0)
    assert.equal(sum, m.remaining, `model ${m.model} per-account sum mismatch`)
  }
})

test('common: normalizeOrigin equivalence and hardening', () => {
  assert.equal(normalizeOrigin('https://example.com'), 'https://example.com')
  assert.equal(normalizeOrigin('https://example.com/v1/'), 'https://example.com')
  assert.equal(normalizeOrigin('https://example.com/v1beta/'), 'https://example.com')
  assert.equal(normalizeOrigin('https://example.com/api/'), 'https://example.com')
  assert.equal(normalizeOrigin('https://example.com/'), 'https://example.com')
  assert.equal(normalizeOrigin(' https://example.com/v1 '), 'https://example.com')
  assert.equal(normalizeOrigin('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080')
  assert.equal(normalizeOrigin('http://localhost:3000'), 'http://localhost:3000')
  assert.equal(normalizeOrigin('http://[::1]:8080'), 'http://[::1]:8080')
  assert.throws(() => normalizeOrigin('http://example.com'), /HTTPS/u)
  assert.throws(() => normalizeOrigin('http://10.0.0.1'), /HTTPS/u)
  assert.throws(() => normalizeOrigin('https://user:pass@example.com'), /账号或密码/u)
  assert.throws(() => normalizeOrigin(''), /请填写/u)
  assert.throws(() => normalizeOrigin('not a url'), /有效的站点地址/u)
  assert.equal(SITE_URL.startsWith('https://'), true)
})

// ---------- connection.js ----------

test('connection: sanitizeSite strips secrets/cookie/auth/rateLimit/pool fields', () => {
  const noise = {
    cookieNames: ['SID', 'SIDCC'],
    cookiesDir: '/tmp/cookies',
    cookieFiles: ['cookies.txt'],
    cookieCount: 2,
    gaiaId: '1234567890',
    authUser: 'user@example.com',
    apiKey: 'sk-secret-key-123',
    rateLimit: { dailyLimit: 0, remaining: 0 },
    pool: [{ id: 1 }],
    accessToken: 'token-abc',
  }
  const raw = rawPayload([baseAccount()], noise)
  const clean = sanitizeSite(raw, 'tenant-a', AT)
  const serialized = JSON.stringify(clean)
  for (const key of Object.keys(noise)) assert.equal(key in clean, false, `top-level ${key} leaked`)
  assert.equal(serialized.includes('SECRET') || serialized.includes('secret-key'), false)
  for (const key of ['cookieNames', 'cookiesDir', 'cookieFiles', 'cookieCount', 'gaiaId', 'authUser', 'apiKey', 'rateLimit', 'pool']) {
    assert.equal(key in clean.accounts[0], false, `account field ${key} leaked`)
  }
  assert.equal(clean.ok, true)
  assert.equal(clean.tenantId, 'tenant-a')
  assert.equal(clean.accounts[0].history['2026-12-24'].dailyModelCounts['gemini-helium'], 90)
})

test('connection: tenant mismatch and invalid day throw', () => {
  assert.throws(() => sanitizeSite(rawPayload([baseAccount()]), 'other-tenant', AT), /不匹配/u)
  const badDay = rawPayload([baseAccount()])
  badDay.quotaClock.day = '2026-13-40'
  assert.throws(() => sanitizeSite(badDay, undefined, AT), /登录页面不是 AISPG 额度接口/u)
  const badDay2 = rawPayload([baseAccount()])
  badDay2.quotaClock.day = '25-12-2026'
  assert.throws(() => sanitizeSite(badDay2, undefined, AT))
})

test('connection: models/ prefix normalized, argon filtered, lastError truncated 220, history capped 29', () => {
  const history = {}
  for (let i = 1; i <= 40; i++) {
    const d = new Date(Date.UTC(2026, 10, i)).toISOString().slice(0, 10) // Nov 1-30 + fallbacks
    history[d] = { dailyModelCounts: { 'gemini-helium': i } }
  }
  const raw = rawPayload([
    baseAccount({
      modelCounts: { 'models/gemini-helium': 12, 'models/4-argon-high': 9, 'argon': 9 },
      history,
      lastError: 'x'.repeat(300),
    }),
  ])
  const s = sanitizeSite(raw, 'tenant-a', AT)
  const a = s.accounts[0]
  assert.equal(a.modelCounts['gemini-helium'], 12)
  assert.equal('models/gemini-helium' in a.modelCounts, false)
  assert.equal(a.modelCounts['4-argon-high'], undefined)
  assert.equal(a.modelCounts['argon'], undefined)
  assert.equal(a.lastError.length, 220)
  const days = Object.keys(a.history)
  assert.equal(days.length <= 29, true)
  assert.equal(days.length, 29)
  // last 29 dates preserved (most recent)
  assert.equal(days[days.length - 1] >= '2026-11-01', true)
})

// ---------- host.js & index.mjs (real loopback HTTP) ----------

async function startMock(t, handler) {
  const mock = http.createServer(handler)
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => { mock.closeAllConnections(); mock.close() })
  return { mock, port: mock.address().port }
}

function fakeCtx({ saved = {}, apiKey = 'secret-key', reject = [], withConfigEditor = true, connection = true } = {}) {
  const state = { saved, reject, edited: [], rejections: [] }
  const ctx = {
    credentials: { resolve: async () => apiKey },
    connection: connection ? { requestRejection: (req) => { state.rejections.push(req); return reject.length ? reject.shift() : undefined } } : undefined,
    fiber: { entry: { id: 'test-entry' } },
    get(name) {
      if (name === 'configEditor') {
        if (!withConfigEditor) return undefined
        return { edit: async (entry, fn) => { state.edited.push(entry); state.saved = fn(state.saved || {}); return state.saved } }
      }
      if (name === 'credentials') return this.credentials
      if (name === 'connection') return this.connection
      return undefined
    },
  }
  return { ctx, state }
}

function fakeRes() {
  const res = { status: 0, headers: {}, body: '',
    writeHead(status, headers) { res.status = status; res.headers = headers },
    setHeader(k, v) { res.headers[k] = v },
    end(b) { res.body = b ?? '' },
  }
  return res
}

async function httpCall(port, path, { method = 'GET', headers = {}, body } = {}) {
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body))
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: payload })
  const text = await r.text()
  let json
  try { json = JSON.parse(text) } catch { json = null }
  return { status: r.status, json, text }
}

test('host: direct read with bearer key, no secret/cookie leak', async (t) => {
  let auth = ''
  const { mock, port } = await startMock(t, (req, res) => {
    auth = req.headers.authorization || ''
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(rawPayload([baseAccount()], { apiKey: 'leak-me', cookieNames: ['SID'] })))
  })
  const { ctx } = fakeCtx()
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  const result = await impl.status()
  assert.equal(auth, 'Bearer secret-key')
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true)
  const text = JSON.stringify(result.body)
  assert.equal(text.includes('secret-key'), false)
  assert.equal(text.includes('leak-me'), false)
  assert.equal(text.includes('cookieNames'), false)
  assert.equal(result.body.data.accounts[0].perModel['gemini-helium'].remaining, 80)
  void port
})

test('host: auth missing / 401 / 403 -> 401 AUTH_REQUIRED; 302 -> REDIRECT; >4MiB -> UPSTREAM; non-JSON -> UNRECOGNIZED', async (t) => {
  let mode = 'ok'
  const { mock } = await startMock(t, (req, res) => {
    if (mode === 'ok') { res.end(JSON.stringify(rawPayload([baseAccount()]))) }
    else if (mode === '401') { res.writeHead(401); res.end('{}') }
    else if (mode === '403') { res.writeHead(403); res.end('{}') }
    else if (mode === '302') { res.writeHead(302, { location: 'http://evil.invalid/' }); res.end() }
    else if (mode === 'big') { res.end(Buffer.alloc(4 * 1024 * 1024 + 1, 'x')) }
    else if (mode === 'html') { res.setHeader('content-type', 'text/html'); res.end('<html>login</html>') }
  })
  const make = (apiKey) => createHostService(fakeCtx({ apiKey }).ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  // 401 (upstream rejects the bearer credential)
  mode = '401'
  let r = await make('secret-key').status()
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'AUTH_REQUIRED')
  // missing key + upstream 401 also reports AUTH_REQUIRED
  r = await make('').status()
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'AUTH_REQUIRED')
  // 403
  mode = '403'
  r = await make('secret-key').status()
  assert.equal(r.status, 401)
  assert.equal(r.body.code, 'AUTH_REQUIRED')
  // 302
  mode = '302'
  r = await make('secret-key').status()
  assert.equal(r.status, 502)
  assert.equal(r.body.code, 'REDIRECT')
  // >4MiB
  mode = 'big'
  r = await make('secret-key').status()
  assert.equal(r.status, 502)
  assert.equal(r.body.code, 'UPSTREAM')
  // non-JSON
  mode = 'html'
  r = await make('secret-key').status()
  assert.equal(r.status, 502)
  assert.equal(r.body.code, 'UNRECOGNIZED')
})

test('host: concurrent status dedup (1 upstream), 4s cache, refresh=1 bypass', async (t) => {
  let calls = 0
  const { mock } = await startMock(t, (req, res) => { calls++; res.end(JSON.stringify(rawPayload([baseAccount()]))) })
  const { ctx } = fakeCtx()
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  const [a, b] = await Promise.all([impl.status(), impl.status()])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(calls, 1, 'concurrent callers share a single upstream fetch')
  // cache hit within 4s
  const c = await impl.status()
  assert.equal(c.status, 200)
  assert.equal(calls, 1, 'cached result reused within 4s')
  // force bypass
  const d = await impl.status(true)
  assert.equal(d.status, 200)
  assert.equal(calls, 2, 'refresh bypasses cache')
  // also via HTTP route ?refresh=1
  const reg = apply(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  const res = fakeRes()
  await reg.handleRequest({ method: 'GET', url: '/api/aispg-quota/status?refresh=1', headers: { host: 'placeholder' } }, res)
  assert.equal(calls, 3)
  void mock
})

test('host: upstream failure preserves lastGood stale data with ok:false', async (t) => {
  let fail = false
  const { mock } = await startMock(t, (req, res) => {
    if (fail) { res.writeHead(503); res.end('{}'); return }
    res.end(JSON.stringify(rawPayload([baseAccount()])))
  })
  const { ctx } = fakeCtx()
  let clock = AT
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 }, { now: () => clock })
  let r = await impl.status()
  assert.equal(r.status, 200)
  assert.equal(r.body.ok, true)
  const firstData = r.body.data
  // after TTL expiry a failing upstream still returns the lastGood snapshot with ok:false
  fail = true
  clock = AT + 5000
  const r2 = await impl.status()
  assert.equal(r2.body.ok, false)
  assert.equal(r2.status, 502)
  assert.deepEqual(r2.body.data, firstData)
  assert.equal(r2.body.code, 'UPSTREAM')
})

test('host: security checks - cross-site 403, cross-origin 403, requestRejection 401', async (t) => {
  const { mock } = await startMock(t, (req, res) => res.end(JSON.stringify(rawPayload([baseAccount()]))))
  const reject = []
  const { ctx } = fakeCtx({ reject })
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  const call = async (headers) => {
    const res = fakeRes()
    await impl.handleRequest({ method: 'GET', url: '/api/aispg-quota/config', headers }, res)
    return res
  }
  let res = await call({ host: 'placeholder.local', 'sec-fetch-site': 'cross-site' })
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).code, 'CROSS_SITE')
  res = await call({ host: 'placeholder.local', origin: 'https://evil.invalid' })
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).code, 'ORIGIN_MISMATCH')
  reject.push(401)
  res = await call({ host: 'placeholder.local' })
  assert.equal(res.status, 401)
  assert.equal(JSON.parse(res.body).code, 'REQUEST_REJECTED')
  // same-origin passes
  res = await call({ host: 'placeholder.local', origin: 'http://placeholder.local' })
  assert.equal(res.status, 200)
})

test('host: config GET/POST persistence, cache clear, validation 400, 503 unavailable, 405', async (t) => {
  let upstream = 0
  const { mock } = await startMock(t, (req, res) => { upstream++; res.end(JSON.stringify(rawPayload([baseAccount()]))) })
  const { ctx, state } = fakeCtx()
  const port = mock.address().port
  // Use HTTP routes via apply on webServer captured through ctx.webServer? Use handleRequest directly.
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${port}`, pollMs: 5000 })
  const send = async (method, bodyObj, headers = {}) => {
    const res = fakeRes()
    const body = bodyObj === undefined ? '' : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj))
    const req = {
      method, url: '/api/aispg-quota/config', headers: { host: 'placeholder.local', ...headers },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body) },
    }
    await impl.handleRequest(req, res)
    let json = null; try { json = JSON.parse(res.body) } catch {}
    return { status: res.status, json }
  }
  // GET config
  let r = await send('GET')
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.config.pollMs, 5000)
  // invalid cases return 400 and don't pollute
  r = await send('POST', { pollMs: 1 })
  assert.equal(r.status, 400)
  assert.equal(r.json.code, 'BAD_REQUEST')
  r = await send('POST', { quotas: { 'gemini-helium': -1 } })
  assert.equal(r.status, 400)
  r = await send('POST', {})
  assert.equal(r.status, 400)
  const tooMany = {}
  for (let i = 0; i < 65; i++) tooMany[`m-${i}`] = 1
  r = await send('POST', { quotas: tooMany })
  assert.equal(r.status, 400)
  assert.equal(state.saved.pollMs, undefined, 'invalid input must not persist')
  // valid save
  r = await send('POST', { pollMs: 8000, quotas: { 'gemini-helium': 300 } })
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.config.pollMs, 8000)
  assert.equal(r.json.config.quotas['gemini-helium'], 300)
  assert.equal(state.saved.pollMs, 8000)
  assert.equal(state.saved.quotas['gemini-helium'], 300)
  // cache cleared: next status should hit upstream fresh
  const before = upstream
  const st = fakeRes()
  await impl.handleRequest({ method: 'GET', url: '/api/aispg-quota/status', headers: { host: 'placeholder.local' } }, st)
  assert.equal(st.status, 200)
  assert.equal(upstream, before + 1)
  // status config reflects new pollMs
  assert.equal(JSON.parse(st.body).config.pollMs, 8000)
  // 405
  r = await send('DELETE')
  assert.equal(r.status, 405)
  assert.equal(r.json.code, 'METHOD_NOT_ALLOWED')
  // missing configEditor -> 503 CONFIG_UNAVAILABLE
  const noEditor = fakeCtx({ withConfigEditor: false })
  const impl2 = createHostService(noEditor.ctx, { baseURL: `http://127.0.0.1:${port}`, pollMs: 5000 })
  const res2 = fakeRes()
  await impl2.handleRequest({ method: 'POST', url: '/api/aispg-quota/config', headers: { host: 'placeholder.local' }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ pollMs: 6000 })) } }, res2)
  assert.equal(res2.status, 503)
  assert.equal(JSON.parse(res2.body).code, 'CONFIG_UNAVAILABLE')
})

test('host: apply(ctx) registers routes with and without ctx.inject; disposer cleans up', async (t) => {
  const { mock } = await startMock(t, (req, res) => res.end(JSON.stringify(rawPayload([baseAccount()]))))
  const baseConfig = { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 }

  // Case A: ctx.effect + ctx.get('webServer')
  const registeredA = []
  const disposedA = []
  const webServerA = {
    register(route) {
      registeredA.push(route)
      return () => { disposedA.push(route.path) }
    },
  }
  let effectCb = null
  const ctxA = {
    effect(fn) { effectCb = fn },
    get(name) { return name === 'webServer' ? webServerA : undefined },
    fiber: { entry: { id: 'e1' } },
  }
  const svcA = apply(ctxA, baseConfig)
  assert.equal(typeof svcA.fetchQuota, 'function')
  const cleanupA = effectCb()
  assert.equal(registeredA.length, 2)
  assert.deepEqual(registeredA.map((r) => r.path).sort(), ['/api/aispg-quota/config', '/api/aispg-quota/status'])
  for (const r of registeredA) { assert.equal(r.kind, 'exact'); assert.equal(r.auth, 'required'); assert.equal(typeof r.handler, 'function') }
  cleanupA()
  assert.equal(disposedA.length, 2)

  // Case B: no ctx.effect / no ctx.inject, direct ctx.webServer.register
  const registeredB = []
  const disposedB = []
  const webServerB = { register(route) { registeredB.push(route); return () => { disposedB.push(route.path) } } }
  const ctxB = { webServer: webServerB }
  apply(ctxB, baseConfig)
  assert.equal(registeredB.length, 2)
  assert.deepEqual(registeredB.map((r) => r.path).sort(), ['/api/aispg-quota/config', '/api/aispg-quota/status'])

  // index.mjs metadata
  assert.equal(plugin.name, 'aispg-quota-widget')
  assert.equal(inject.webServer.required, false)
  assert.equal(inject.credentials.required, false)
  assert.equal(typeof plugin.apply, 'function')
})

test('host: real HTTP round-trip over 127.0.0.1 loopback', async (t) => {
  // Verify handlers behave over an actual HTTP server registered by apply().
  const responses = []
  const mock = http.createServer((req, res) => res.end(JSON.stringify(rawPayload([baseAccount()]))))
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => { mock.closeAllConnections(); mock.close() })
  const { ctx } = fakeCtx()
  const impl = createHostService(ctx, { baseURL: `http://127.0.0.1:${mock.address().port}`, pollMs: 5000 })
  const routes = impl.routeDefinitions()
  const server = http.createServer(async (req, res) => {
    const route = routes.find((r) => req.url.split('?')[0] === r.path)
    if (!route) { res.writeHead(404); res.end('{}'); return }
    await route.handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const port = server.address().port
  const cfg = await httpCall(port, '/api/aispg-quota/config')
  assert.equal(cfg.status, 200)
  assert.equal(cfg.json.ok, true)
  const st = await httpCall(port, '/api/aispg-quota/status', { headers: { host: `127.0.0.1:${port}` } })
  assert.equal(st.status, 200)
  assert.equal(st.json.ok, true)
  assert.equal(JSON.stringify(st.json).includes('secret-key'), false)
  responses.push(cfg, st)
  assert.equal(responses.length, 2)
})
