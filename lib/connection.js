const MAX_COUNT = 1e9
const ACCEPTED_STATES = new Set(['ready', 'error', 'pending', 'pending_reset', 'waiting_reset', 'unknown'])
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u
const KEY_RE = /^[\w.-]{1,80}$/u
const ACCOUNT_ID_RE = /^(?:acc_\w{3,64}|[A-Za-z0-9_-]{3,64})$/u
const EMAIL_RE = /^[\w.+-]{1,80}@[\w.-]{1,200}$/u
const TIER_RE = /^[A-Z0-9_]{2,24}$/u
const ROUTES = new Set(['direct', 'light'])
const MAX_ACCOUNTS = 256
const MAX_HISTORY_DAYS = 29
const MAX_MODELS = 64
const MAX_COOLDOWNS = 64
const MAX_OUTCOME_KEYS = 12

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const isDay = (v) => typeof v === 'string' && DAY_RE.test(v) && Number.isFinite(Date.parse(v + 'T00:00:00Z'))
const intInRange = (v, hi) => (Number.isInteger(v) && v >= 0 && v <= hi ? v : 0)
const onlyRoute = (v) => (ROUTES.has(v) ? v : '')
const trimStr = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined)

const normalizeModelName = (name) => String(name).replace(/^models\//u, '')
const retiredModel = (name) => /^(?:models\/)?(?:4-)?argon(?:-(?:xhigh|high|medium|low|minimal|reasoning|thinking|none))?$/iu.test(String(name)) || /^argon(?:[-_.].*)?$/iu.test(normalizeModelName(name))

function sanitizeCounts (input) {
  const out = {}
  if (!isRecord(input)) return out
  for (const [key, value] of Object.entries(input).slice(0, MAX_MODELS)) {
    const name = normalizeModelName(key)
    if (!KEY_RE.test(name)) continue
    if (retiredModel(name)) continue
    if (!Number.isFinite(value) || value < 0) continue
    out[name] = Math.min(MAX_COUNT, Math.round(value))
  }
  return out
}

function sanitizeHistory (input) {
  const out = {}
  if (!isRecord(input)) return out
  const entries = Object.entries(input).filter(([date]) => isDay(date)).slice(-MAX_HISTORY_DAYS)
  for (const [date, value] of entries) {
    if (!isRecord(value)) continue
    out[date] = { dailyModelCounts: sanitizeCounts(value.dailyModelCounts) }
  }
  return out
}

function sanitizeCooldowns (input) {
  const out = []
  if (!Array.isArray(input)) return out
  for (const entry of input.slice(0, MAX_COOLDOWNS)) {
    if (!isRecord(entry) || typeof entry.model !== 'string') continue
    const name = normalizeModelName(entry.model)
    if (!KEY_RE.test(name) || retiredModel(name)) continue
    if (!Number.isFinite(entry.until)) continue
    out.push({ model: name, until: Number(entry.until) })
  }
  return out
}

function sanitizeOutcomes (input) {
  const out = {}
  if (!isRecord(input)) return out
  for (const [key, value] of Object.entries(input).slice(0, MAX_MODELS)) {
    const name = normalizeModelName(key)
    if (!KEY_RE.test(name)) continue
    if (retiredModel(name)) continue
    if (!isRecord(value)) continue
    out[name] = Object.fromEntries(
      Object.entries(value).slice(0, MAX_OUTCOME_KEYS).map(([k, v]) => [k, intInRange(v, MAX_COUNT)]),
    )
  }
  return out
}

function sanitizeAccount (a) {
  if (!isRecord(a)) a = {}
  const accountId = typeof a.accountId === 'string' && ACCOUNT_ID_RE.test(a.accountId) ? a.accountId : ''
  const email = typeof a.email === 'string' && EMAIL_RE.test(a.email) ? a.email : ''
  const g1Tier = typeof a.g1Tier === 'string' && TIER_RE.test(a.g1Tier) ? a.g1Tier : 'TIER0'
  const status = ACCEPTED_STATES.has(a.status) ? a.status : 'unknown'
  return {
    accountId,
    email,
    g1Tier,
    proxyRoute: onlyRoute(a.proxyRoute),
    effectiveProxyRoute: onlyRoute(a.effectiveProxyRoute),
    status,
    sessionDead: a.sessionDead === true,
    dailyBucket: isDay(a.dailyBucket) ? a.dailyBucket : '',
    requestsCount: intInRange(a.requestsCount, MAX_COUNT),
    modelCounts: sanitizeCounts(a.modelCounts),
    history: sanitizeHistory(a.history),
    cooldowns: sanitizeCooldowns(a.cooldowns),
    modelOutcomes: sanitizeOutcomes(a.modelOutcomes),
    lastError: trimStr(a.lastError, 220) ?? null,
  }
}

/**
 * Authoritative sanitizer for the AISPG /api/status payload.
 * Whitelists only the fields the plugin needs; never forwards cookie, auth, key or rate-limit metadata.
 */
export function sanitizeSite (raw, expectedTenant, now = Date.now()) {
  if (!isRecord(raw) || raw.ok !== true) throw new Error('登录页面不是 AISPG 额度接口')
  if (typeof raw.tenantId !== 'string' || raw.tenantId.length === 0) throw new Error('登录页面不是 AISPG 额度接口')
  if (expectedTenant && raw.tenantId !== expectedTenant) throw new Error('登录的站点账号不匹配，请重新打开 DSH')
  if (!Array.isArray(raw.accounts)) throw new Error('登录页面不是 AISPG 额度接口')
  if (!isDay(raw.quotaClock?.day)) throw new Error('登录页面不是 AISPG 额度接口')

  const day = raw.quotaClock.day
  const accounts = raw.accounts.slice(0, MAX_ACCOUNTS).map(sanitizeAccount)
  const reset = Number(raw.quotaClock.nextResetAt)
  const nextResetAt = Number.isFinite(reset) && reset > now && reset < now + 50 * 3600000 ? reset : 0
  const serverNow = Number.isFinite(Number(raw.quotaClock.serverNow)) ? Number(raw.quotaClock.serverNow) : now
  const tenantName = trimStr(raw.tenantName, 80)
  const routePolicy = trimStr(raw.routePolicy, 40)

  const site = {
    ok: true,
    tenantId: raw.tenantId,
    accounts,
    quotaClock: {
      day,
      timeZone: 'America/Los_Angeles',
      serverNow,
      nextResetAt,
    },
  }
  if (tenantName !== undefined) site.tenantName = tenantName
  if (routePolicy !== undefined) site.routePolicy = routePolicy
  site.proxyRoute = onlyRoute(raw.proxyRoute)
  return site
}
