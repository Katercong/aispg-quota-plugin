export const DEFAULT_POLL_MS = 15000
export const SITE_URL = 'https://chen.fengyunshaohua.us.ci:8443'
export const DEFAULT_QUOTAS = { 'gemini-4-neon': 50, 'gemini-4-hydrogen': 100, 'gemini-helium': 100, 'gemini-3.8-flash': 100 }
export const PRO_DAILY = new Map(Object.entries(DEFAULT_QUOTAS))

const TZ = 'America/Los_Angeles'
const MAX_COUNT = 1e9
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u
const LOOPBACK_RE = /^(?:127\.0\.0\.1|\[::1\]|localhost)$/iu
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export const count = (v, cap = MAX_COUNT) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, Math.min(cap, Math.round(n))) : 0
}
export const inDay = (a, bucket) => a?.dailyBucket === bucket
export const isReady = (a, bucket) => a?.status === 'ready' && a.sessionDead !== true && inDay(a, bucket)

/** argon 系列模型已停用；兼容 models/ 前缀与 reasoning/thinking 后缀。 */
export const retired = (name) => {
  const n = String(name ?? '').trim().replace(/^models\//iu, '')
  return /^argon(?:[-_.:].*)?$/iu.test(n) || /^(?:4-)?argon(?:-(?:xhigh|high|medium|low|minimal|reasoning|thinking|none))?$/iu.test(n)
}

export function normalizeOrigin (raw) {
  const input = String(raw ?? '').trim()
  if (!input) throw new Error('请填写站点地址')
  let url
  try {
    url = new URL(input)
  } catch {
    throw new Error('请填写有效的站点地址')
  }
  const isLoopback = LOOPBACK_RE.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) {
    throw new Error('请填写 HTTPS 站点地址（仅本机回环允许 HTTP）')
  }
  if (url.username || url.password) throw new Error('站点地址不能包含账号或密码')
  url.search = ''
  url.hash = ''
  url.pathname = url.pathname
    .replace(/\/(?:api|v1beta|v1)\/?$/iu, '')
    .replace(/\/+$/u, '') || '/'
  return url.href.replace(/\/+$/u, '')
}

function zonedParts (at) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })
  const out = {}
  for (const p of fmt.formatToParts(new Date(at))) if (p.type !== 'literal') out[p.type] = Number(p.value)
  return out
}

/** 给定一个太平洋日历日的 00:00 对应的 UTC 毫秒（自动处理 PST/PDT）。 */
function zonedMidnight (year, month, day) {
  const target = Date.UTC(year, month - 1, day)
  let guess = target + 8 * 3600000
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(guess)
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const diff = target - seen
    if (diff === 0) break
    guess += diff
  }
  return guess
}

/** 下一次太平洋时间 00:00；优先采用站点给出的未来 nextResetAt。 */
export function nextResetAt (clock, at = Date.now()) {
  const given = Number(clock?.nextResetAt)
  if (Number.isFinite(given) && given > at) return given
  const p = zonedParts(at)
  const base = Date.UTC(p.year, p.month - 1, p.day)
  for (let d = 0; d < 3; d++) {
    const date = new Date(base + d * 86400000)
    const t = zonedMidnight(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
    if (t > at) return t
  }
  return at + 86400000
}

export function dayFor (clock, at = Date.now()) {
  const day = String(clock?.day ?? '')
  if (DAY_RE.test(day)) return day
  return new Date(nextResetAt(clock, at) - 1).toLocaleDateString('en-CA', { timeZone: TZ })
}

const normalizeModel = (name) => String(name).replace(/^models\//u, '')

/** 当日或历史记录中观测到的模型，参考模型优先。 */
export function modelNames (accounts, quotas = {}) {
  const names = new Set()
  for (const name of Object.keys(quotas || {})) if (!retired(name)) names.add(normalizeModel(name))
  for (const a of accounts || []) {
    const sources = [a?.modelCounts, a?.modelOutcomes, ...Object.values(a?.history || {}).map((h) => h?.dailyModelCounts)]
    for (const obj of sources) {
      for (const [name, n] of Object.entries(obj || {})) if (n && !retired(name)) names.add(normalizeModel(name))
    }
    for (const c of a?.cooldowns || []) if (c?.model && !retired(c.model)) names.add(normalizeModel(c.model))
  }
  return [...names].sort((a, b) => {
    const pa = PRO_DAILY.has(a) ? 1 : 0
    const pb = PRO_DAILY.has(b) ? 1 : 0
    if (pa !== pb) return pb - pa
    return PRO_DAILY.has(a) ? 0 : a.localeCompare(b)
  })
}

export function coolingUntil (a, name, at = Date.now()) {
  const target = normalizeModel(name)
  return (a?.cooldowns || []).reduce((until, c) => {
    if (!c || normalizeModel(c.model) !== target) return until
    const u = Number(c.until)
    return Number.isFinite(u) && u > at ? Math.max(until, u) : until
  }, 0)
}

const usedOnDay = (a, day, name) => {
  const source = inDay(a, day) ? a?.modelCounts : null
  if (!isObj(source)) return 0
  const raw = Object.hasOwn(source, name) ? source[name] : source['models/' + name]
  return count(raw)
}

function collectPeaks (accounts) {
  const peak = new Map()
  const bump = (tier, counts) => {
    if (!isObj(counts)) return
    if (!peak.has(tier)) peak.set(tier, new Map())
    const bucket = peak.get(tier)
    for (const [rawName, value] of Object.entries(counts)) {
      if (retired(rawName)) continue
      const n = count(value)
      if (!n) continue
      const name = normalizeModel(rawName)
      bucket.set(name, Math.max(bucket.get(name) || 0, n))
    }
  }
  for (const a of accounts) {
    const tier = a?.g1Tier || 'TIER0'
    bump(tier, a?.modelCounts)
    for (const h of Object.values(a?.history || {})) bump(tier, h?.dailyModelCounts)
  }
  return peak
}

/** 可调度账号估算：今天、就绪、未冷却、未耗尽的容量。不是上游余额。 */
export function estimateBalances (raw, quotas = DEFAULT_QUOTAS, at = Date.now()) {
  const day = dayFor(raw?.quotaClock, at)
  if (!Number.isFinite(Date.parse(day + 'T00:00:00Z'))) throw new Error('无效的统计日期')
  const accounts = Array.isArray(raw?.accounts) ? raw.accounts : []
  const quotaMap = isObj(quotas) ? quotas : {}
  const names = modelNames(accounts, quotaMap)
  const hasPro = accounts.some((a) => a?.g1Tier === 'TIER1')
  const peak = collectPeaks(accounts)

  const resolveLimit = (a, name, manual) => {
    if (manual !== null) return manual
    if (a?.g1Tier === 'TIER1' && PRO_DAILY.has(name)) return PRO_DAILY.get(name)
    const tierPeak = peak.get(a?.g1Tier || 'TIER0')?.get(name) || 0
    if (tierPeak > 0) return tierPeak
    return 0
  }

  const models = names.map((name) => {
    let remaining = 0, capacity = 0, ready = 0, cooling = 0, unknown = 0, used = 0, exhausted = 0
    const manual = Object.hasOwn(quotaMap, name) ? count(quotaMap[name]) : null
    for (const a of accounts) {
      const baseReady = isReady(a, day)
      const cool = coolingUntil(a, name, at) > 0
      if (baseReady && cool) cooling++
      if (!baseReady || cool) continue
      ready++
      const accountLimit = resolveLimit(a, name, manual)
      if (accountLimit <= 0) { unknown++; continue }
      const accountUsed = usedOnDay(a, day, name)
      capacity += accountLimit
      remaining += Math.max(0, accountLimit - accountUsed)
      used += accountUsed
      if (accountUsed >= accountLimit) exhausted++
    }
    const known = unknown === 0 && capacity > 0
    return {
      model: name,
      tracked: Object.hasOwn(quotaMap, name) || PRO_DAILY.has(name),
      remaining,
      capacity,
      used,
      ready,
      cooling,
      unknown,
      exhausted,
      perAccountLimit: manual ?? PRO_DAILY.get(name) ?? 0,
      percent: known ? Math.round((remaining / capacity) * 1000) / 10 : null,
      estimated: true,
      source: manual !== null ? '自设日上限（参考值）' : (PRO_DAILY.has(name) && hasPro ? 'Pro 每号参考值' : '同档单日峰值'),
    }
  })

  return { day, models, resolveLimit }
}

export function normalizeUpstream (raw, quotas = DEFAULT_QUOTAS, at = Date.now()) {
  if (!raw?.ok || !Array.isArray(raw.accounts)) throw new Error('站点返回的额度数据格式已变化，请检查接口')
  const day = dayFor(raw.quotaClock, at)
  if (!Number.isFinite(Date.parse(day + 'T00:00:00Z'))) throw new Error('站点返回的额度数据格式已变化，请检查接口')
  const quotaMap = isObj(quotas) ? quotas : {}
  const { models, resolveLimit } = estimateBalances(raw, quotaMap, at)
  const accounts = raw.accounts.map((a) => {
    const dayModels = inDay(a, day) && isObj(a.modelCounts) ? a.modelCounts : {}
    const rows = {}
    for (const m of models) {
      const used = usedOnDay(a, day, m.model)
      const manual = Object.hasOwn(quotaMap, m.model) ? count(quotaMap[m.model]) : null
      const limit = resolveLimit(a, m.model, manual)
      const cool = coolingUntil(a, m.model, at)
      const ready = isReady(a, day) && !cool
      rows[m.model] = {
        used,
        limit,
        remaining: ready && limit > 0 ? Math.max(0, limit - used) : null,
        ready,
        cooling: !!cool,
        until: cool || null,
      }
    }
    return {
      accountId: String(a?.accountId || ''),
      email: String(a?.email || ''),
      tier: a?.g1Tier || '',
      route: a?.effectiveProxyRoute || a?.proxyRoute || raw.proxyRoute || '',
      status: a?.status || 'unknown',
      available: isReady(a, day),
      sessionDead: a?.sessionDead === true,
      requests: count(a?.requestsCount),
      error: String(a?.lastError || '').slice(0, 180),
      modelCounts: dayModels,
      perModel: rows,
    }
  })
  const clock = raw.quotaClock || {}
  const requestsToday = raw.accounts.reduce((sum, a) => sum + (inDay(a, day) ? count(a?.requestsCount) : 0), 0)
  const tracked = models.filter((m) => m.tracked)
  const quotasOut = Object.fromEntries(tracked.filter((m) => m.perAccountLimit > 0).map((m) => [m.model, m.perAccountLimit]))
  const coolingCount = accounts.filter((a) => a.available && tracked.some((m) => a.perModel[m.model]?.cooling)).length
  const serverNow = Number.isFinite(Number(clock.serverNow)) ? Number(clock.serverNow) : at
  return {
    ok: true,
    apiVersion: 2,
    fetchedAt: at,
    serverNow,
    day,
    timeZone: clock.timeZone || TZ,
    nextResetAt: nextResetAt(clock, at),
    quotaSource: 'provider-estimate',
    quotaPolicy: '按可调度账号估算，非 Google 实时余额',
    tenantId: String(raw.tenantId || ''),
    accountCount: accounts.length,
    readyCount: accounts.filter((a) => a.available).length,
    deadAccountCount: accounts.filter((a) => a.sessionDead).length,
    coolingCount,
    requestsToday,
    quotas: quotasOut,
    models,
    accounts,
  }
}
