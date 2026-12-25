export const DEFAULT_POLL_MS = 15000
export const SITE_URL = 'https://chen.fengyunshaohua.us.ci:8443'
export const DEFAULT_QUOTAS = { 'gemini-4-neon': 50, 'gemini-4-hydrogen': 100, 'gemini-helium': 100, 'gemini-3.8-flash': 100 }
export const PRO_DAILY = new Map(Object.entries(DEFAULT_QUOTAS))
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const count = (v, cap = 1e9) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(cap, Math.round(n))) : 0 }
export const inDay = (a, bucket) => a?.dailyBucket === bucket
export const isReady = (a, bucket) => a?.status === 'ready' && a.sessionDead !== true && inDay(a, bucket)
export const retired = (name) => /^(?:models\/)?(?:4-)?argon(?:-(?:high|medium|low|minimal|xhigh))?$/i.test(String(name))
export function normalizeOrigin(raw) {
  const url = new URL(String(raw || '').trim())
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && /^(?:127\.0\.0\.1|\[::1\])$/.test(url.hostname))) throw new Error('请填写 HTTPS 站点地址')
  if (url.username || url.password) throw new Error('站点地址不能包含账号或密码')
  url.pathname = url.pathname.replace(/\/(?:api|v1beta|v1)\/?$/iu, '').replace(/\/+$/u, '') || '/'
  url.search = ''; url.hash = ''
  return url.href.replace(/\/+$/u, '')
}
export function nextResetAt(clock, at = Date.now()) {
  if (Number(clock?.nextResetAt) > at) return Number(clock.nextResetAt)
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric', timeZoneName: 'shortOffset' })
  for (let d = 0; d < 3; d++) {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(at + d * 86400000)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]))
    const offset = Number(/[+-]\d+/u.exec(parts.timeZoneName)?.[0] || -8)
    const t = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) - offset * 3600000
    if (t > at) return t
  }
  return at + 86400000
}
export function dayFor(clock, at = Date.now()) {
  if (clock?.day) return String(clock.day)
  return new Date(nextResetAt(clock, at) - 1).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })
}
/** Models observed on this day or in dated history, with reference models first. */
export function modelNames(accounts, quotas = {}) {
  const names = new Set(Object.keys(quotas));
  for (const a of accounts) {
    for (const obj of [...Object.values(a.history || {}).map(h => h.dailyModelCounts), a.modelCounts, a.modelOutcomes]) {
      for (const [name, n] of Object.entries(obj || {})) if (n && !retired(name)) names.add(name.replace(/^models\//, ''))
    }
    for (const c of a.cooldowns || []) if (c?.model && !retired(c.model)) names.add(c.model)
  }
  return [...names].sort((a, b) => Number(PRO_DAILY.has(b)) - Number(PRO_DAILY.has(a)) || (PRO_DAILY.has(a) ? 0 : a.localeCompare(b)))
}
export function coolingUntil(a, name, at) { return (a.cooldowns || []).reduce((until, c) => c?.model === name && Number(c.until) > at ? Math.max(until, Number(c.until)) : until, 0) }
/** 可调度账号估算：今天、就绪、未冷却、未耗尽的容量。不是上游余额。 */
export function estimateBalances(raw, quotas = DEFAULT_QUOTAS, at = Date.now()) {
  const day = dayFor(raw.quotaClock, at)
  if (!Number.isFinite(Date.parse(day))) throw new Error('无效的统计日期')
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : []
  const names = modelNames(accounts, quotas)
  const hasPro = accounts.some(a => a.g1Tier === 'TIER1')
  const peak = new Map()
  for (const a of accounts) {
    const tier = a.g1Tier || 'TIER0'
    if (!peak.has(tier)) peak.set(tier, new Map())
    for (const [name, n] of Object.entries(a.modelCounts || {})) if (!retired(name) && n > 0) peak.get(tier).set(name, Math.max(peak.get(tier).get(name) || 0, count(n)))
  }
  const models = names.map(name => {
    let remaining = 0, capacity = 0, ready = 0, cooling = 0, unknown = 0, used = 0, exhausted = 0
    const manual = Object.hasOwn(quotas, name) ? count(quotas[name]) : null
    for (const a of accounts) {
      const cooldown = coolingUntil(a, name, at) > 0
      const baseReady = isReady(a, day)
      if (baseReady && cooldown) cooling++
      if (!baseReady || cooldown) continue
      ready++
      const limit = manual ?? (a.g1Tier === 'TIER1' && PRO_DAILY.get(name)) ?? peak.get(a.g1Tier || 'TIER0')?.get(name) ?? (hasPro ? 0 : undefined)
      if (!limit) { unknown++; continue }
      const n = Object.hasOwn(a.modelCounts || {}, name) ? count(a.modelCounts[name]) : 0
      capacity += limit; remaining += Math.max(0, limit - n); used += n
      if (n >= limit) exhausted++
    }
    const known = unknown === 0 && capacity > 0
    return { model: name, tracked: Object.hasOwn(quotas, name) || PRO_DAILY.has(name), remaining, capacity, used, ready, cooling, unknown, exhausted, perAccountLimit: manual ?? PRO_DAILY.get(name) ?? 0, percent: known ? Math.round(remaining / capacity * 1000) / 10 : null, estimated: true, source: manual !== null ? '自设日上限（参考值）' : PRO_DAILY.has(name) ? 'Pro 每号参考值' : '同档单日峰值' }
  })
  return { day, models }
}
export function normalizeUpstream(raw, quotas = DEFAULT_QUOTAS, at = Date.now()) {
  if (!raw?.ok || !Array.isArray(raw.accounts) || !Number.isFinite(Date.parse(dayFor(raw.quotaClock, at)))) throw new Error('站点返回的额度数据格式已变化，请检查接口')
  const { day, models } = estimateBalances(raw, quotas, at)
  const accounts = raw.accounts.map(a => {
    const dayModels = inDay(a, day) && isObj(a.modelCounts) ? a.modelCounts : {}
    const rows = {}
    for (const m of models) {
      const limit = m.perAccountLimit
      const used = count(dayModels[m.model])
      const cool = coolingUntil(a, m.model, at)
      const ready = isReady(a, day) && !cool
      rows[m.model] = { used, limit, remaining: ready && limit ? Math.max(0, limit - used) : null, ready, cooling: !!cool, until: cool || null }
    }
    return { accountId: String(a.accountId || ''), email: String(a.email || ''), tier: a.g1Tier || '', route: a.effectiveProxyRoute || a.proxyRoute || raw.proxyRoute || '', status: a.status || 'unknown', available: isReady(a, day), sessionDead: !!a.sessionDead, requests: count(a.requestsCount), error: String(a.lastError || '').slice(0, 180), modelCounts: dayModels, perModel: rows }
  })
  const clock = raw.quotaClock || {}
  const warming = accounts.find(a => inDay(a, day) && a.sessionDead === false && a.status === 'ready' && !a.available)
  return { ok:true, apiVersion:2, fetchedAt:at, serverNow:Number.isFinite(clock.serverNow)?clock.serverNow:at, day, timeZone:clock.timeZone||'America/Los_Angeles', nextResetAt:nextResetAt(clock,at), quotaSource:'provider-estimate', quotaPolicy:'按可调度账号估算，非 Google 实时余额', tenantId:String(raw.tenantId||''), accountCount:accounts.length, readyCount:accounts.filter(a=>a.available).length, deadAccountCount:accounts.filter(a=>a.sessionDead).length, coolingCount:accounts.filter(a=>a.available && Object.entries(a.perModel).some(([model,v])=>v.cooling&&retired(model)===false && models.some(m=>m.model===model&&m.tracked))).length, requestsToday:accounts.reduce((s,a,i)=>s+(inDay(raw.accounts[i],day)?a.requests:0),0), quotas:Object.fromEntries(models.filter(m=>m.tracked&&m.perAccountLimit).map(m=>[m.model,m.perAccountLimit])), models, accounts }
}