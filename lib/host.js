/** AISPG quota monitor Host service. Credentials stay on the Host; the browser only sees normalized quota. */
import { DEFAULT_POLL_MS, DEFAULT_QUOTAS, SITE_URL, normalizeOrigin, normalizeUpstream } from './common.js'
import { sanitizeSite } from './connection.js'

const ROUTE_BASE = '/api/aispg-quota'
const MAX_BODY = 4 * 1024 * 1024
const MAX_CONFIG_BODY = 64 * 1024
const FETCH_TIMEOUT_MS = 12000
const CACHE_TTL_MS = 4000
const POLL_MIN = 5000
const POLL_MAX = 300000
const MAX_QUOTA = 100000000
const MAX_QUOTA_MODELS = 64
const ENV_RE = /^[A-Z_][A-Z0-9_]{0,63}$/
const MODEL_RE = /^[\w.-]{1,80}$/
const RETIRED_RE = /^(?:argon(?:[-_.].*)?|(?:4-)?argon(?:-(?:xhigh|high|medium|low|minimal|reasoning|thinking|none))?)$/iu
const REDACTED = '***'

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const fail = (message, code = 'ERROR', extra = {}) => Object.assign(new Error(String(message)), { code, ...extra })

function rawEntry(raw) {
  return raw && typeof raw === 'object' ? raw : {}
}

function readField(raw, key) {
  const v = raw[key]
  return v && typeof v.get === 'function' ? v.get() : v
}

const clampPoll = (v, fallback = DEFAULT_POLL_MS) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(POLL_MIN, Math.min(POLL_MAX, n)) : fallback
}

function parseEnvName(v, fallback = 'AISTUDIO_API_KEY') {
  if (typeof v !== 'string') return fallback
  const s = v.trim()
  return ENV_RE.test(s) ? s : fallback
}

function parseQuotas(input) {
  const out = {}
  if (!isPlainObject(input)) return out
  for (const [k, v] of Object.entries(input)) {
    if (Object.keys(out).length >= MAX_QUOTA_MODELS) break
    if (typeof k !== 'string' || !MODEL_RE.test(k)) continue
    if (RETIRED_RE.test(k)) continue
    if (!Number.isSafeInteger(v) || v < 0 || v > MAX_QUOTA) continue
    out[k] = v
  }
  return out
}

function readCredValue(v) {
  if (typeof v === 'string') return v.trim()
  if (v && typeof v === 'object' && typeof v.value === 'string') return v.value.trim()
  return ''
}

function headerValue(headers, name) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '')
  const v = headers[name.toLowerCase()] ?? headers[name]
  return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
}

function originOf(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  try {
    const u = new URL(text)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.host.toLowerCase()
  } catch {
    return ''
  }
}

function hostOf(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  try { return new URL('http://' + text).host.toLowerCase() } catch { return '' }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(value)
    }
    const onData = (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.byteLength
      if (size > limit) {
        finish(fail('请求体过大', 'PAYLOAD_TOO_LARGE'))
        try { req.destroy?.() } catch {}
        return
      }
      chunks.push(buf)
    }
    const onEnd = () => {
      if (done) return
      try { finish(null, Buffer.concat(chunks).toString('utf8')) } catch (err) { finish(err) }
    }
    const onError = (err) => finish(err)
    if (req && typeof req.on === 'function') {
      req.on('data', onData)
      req.on('end', onEnd)
      req.on('error', onError)
      return
    }
    if (req && typeof req[Symbol.asyncIterator] === 'function') {
      ;(async () => {
        try {
          for await (const chunk of req) onData(chunk)
          onEnd()
        } catch (err) {
          finish(err)
        }
      })()
      return
    }
    finish(null, '')
  })
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }
  try {
    if (typeof res?.writeHead === 'function') {
      res.writeHead(statusCode, { ...headers, 'Content-Length': Buffer.byteLength(body) })
      res.end(body)
    } else if (typeof res?.setHeader === 'function') {
      res.statusCode = statusCode
      res.setHeader('Content-Type', headers['Content-Type'])
      res.setHeader('Cache-Control', headers['Cache-Control'])
      res.end(body)
    } else {
      if (res) { res.statusCode = statusCode; res.headers = headers }
      res?.end?.(body)
    }
  } catch {}
}

function clampStatus(code, fallback) {
  const n = Number(code)
  return Number.isInteger(n) && n >= 400 && n <= 599 ? n : fallback
}

export function createHostService(ctx, rawConfig = {}, deps = {}) {
  const fetchImpl = typeof deps.fetch === 'function' ? deps.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const raw = rawEntry(rawConfig)
  let runtimePatch = {}
  let cache = null
  let inflight = null
  let inflightKey = null

  function readConfig() {
    const values = (obj) => {
      const out = {}
      if (!isPlainObject(obj)) return out
      for (const key of Object.keys(obj)) out[key] = readField(obj, key)
      return out
    }
    const combine = (obj) => {
      const layer = values(obj)
      return layer
    }
    const base = combine(raw)
    const patch = combine(runtimePatch)
    const pick = (key) => (patch[key] !== undefined ? patch[key] : base[key])
    const pickQuotas = () => {
      const out = { ...DEFAULT_QUOTAS }
      Object.assign(out, parseQuotas(base.quotas), parseQuotas(patch.quotas))
      if (Object.keys(out).length > MAX_QUOTA_MODELS) {
        const trimmed = {}
        for (const k of Object.keys(out).slice(0, MAX_QUOTA_MODELS)) trimmed[k] = out[k]
        return trimmed
      }
      return out
    }
    let baseURL = SITE_URL
    try { baseURL = normalizeOrigin(pick('baseURL') || SITE_URL) } catch { baseURL = normalizeOrigin(SITE_URL) }
    let tenantId = ''
    const rawTenant = pick('tenantId')
    if (typeof rawTenant === 'string' && rawTenant.trim()) tenantId = rawTenant.trim()
    return {
      baseURL,
      pollMs: clampPoll(pick('pollMs')),
      apiKeyEnv: parseEnvName(pick('apiKeyEnv'), 'AISTUDIO_API_KEY'),
      quotas: pickQuotas(),
      tenantId,
    }
  }

  function publicConfig(cfg) {
    return { baseURL: cfg.baseURL, pollMs: cfg.pollMs, apiKeyEnv: cfg.apiKeyEnv, quotas: { ...cfg.quotas }, tenantId: cfg.tenantId }
  }

  function redact(message, apiKey) {
    let text = String(message ?? '')
    if (typeof apiKey === 'string' && apiKey.length > 0) text = text.split(apiKey).join(REDACTED)
    return text.replace(/Bearer\s+[A-Za-z0-9._~+\/-]{8,}=*/g, 'Bearer ' + REDACTED)
  }

  async function resolveApiKey(apiKeyEnv) {
    try {
      const svc = (typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined) ?? ctx?.credentials
      if (svc && typeof svc.resolve === 'function') {
        const value = readCredValue(await svc.resolve(apiKeyEnv))
        if (value) return value
      }
    } catch {}
    try {
      const envValue = process.env?.[apiKeyEnv]
      return typeof envValue === 'string' ? envValue.trim() : ''
    } catch {
      return ''
    }
  }

  async function readBounded(res) {
    const declaredHeader = res.headers?.get?.('content-length') ?? res.headers?.['content-length']
    const declared = Number(declaredHeader ?? 0)
    if (Number.isFinite(declared) && declared > MAX_BODY) throw fail('站点响应过大', 'UPSTREAM')
    const chunks = []
    let size = 0
    const push = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.byteLength
      if (size > MAX_BODY) throw fail('站点响应过大', 'UPSTREAM')
      chunks.push(buf)
    }
    const body = res.body
    if (body && typeof body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of body) push(chunk)
      return Buffer.concat(chunks).toString('utf8')
    }
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          push(value)
        }
      } finally {
        try { await reader.cancel() } catch {}
      }
      return Buffer.concat(chunks).toString('utf8')
    }
    if (typeof res.arrayBuffer === 'function') {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.byteLength > MAX_BODY) throw fail('站点响应过大', 'UPSTREAM')
      return buf.toString('utf8')
    }
    if (typeof res.text === 'function') {
      const text = await res.text()
      if (typeof text === 'string' && Buffer.byteLength(text) > MAX_BODY) throw fail('站点响应过大', 'UPSTREAM')
      return String(text ?? '')
    }
    throw fail('站点响应无法读取', 'UPSTREAM')
  }

  async function fetchUpstream(cfg) {
    if (!fetchImpl) throw fail('当前 Host 环境不支持 fetch', 'NETWORK')
    const apiKey = await resolveApiKey(cfg.apiKeyEnv)
    let target
    try {
      target = new URL(cfg.baseURL)
      target.pathname = target.pathname.replace(/\/+$/u, '') + '/api/status'
      target.search = ''
      target.hash = ''
    } catch {
      throw fail('站点地址无效', 'UPSTREAM')
    }
    const headers = { Accept: 'application/json' }
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey
    const options = {
      method: 'GET',
      headers,
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    }
    let res
    try {
      res = await fetchImpl(target, options)
    } catch (err) {
      const name = String(err?.name || '')
      const code = String(err?.code || '')
      if (name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT') {
        throw fail('站点请求超时', 'TIMEOUT', { cause: err })
      }
      throw fail(redact('无法连接站点：' + (err?.message || '网络错误'), apiKey), 'NETWORK', { cause: err })
    }
    const status = Number(res.status)
    if (status === 401 || status === 403) {
      const hint = apiKey
        ? `站点拒绝了凭据（HTTP ${status}），请检查 DSH 凭据中的 ${cfg.apiKeyEnv} 是否有效`
        : `未找到凭据 ${cfg.apiKeyEnv}，请在 DSH 凭据中配置 ${cfg.apiKeyEnv} 或登录站点`
      throw fail(hint, 'AUTH_REQUIRED', { status })
    }
    if (status >= 300 && status < 400) throw fail(`站点返回重定向（HTTP ${status}），已停止读取`, 'REDIRECT', { status })
    if (status < 200 || status >= 300) throw fail(`站点返回 HTTP ${status}`, 'UPSTREAM', { status })
    let text
    try {
      text = await readBounded(res)
    } catch (err) {
      if (err?.code) throw err
      const name = String(err?.name || '')
      if (name === 'TimeoutError' || name === 'AbortError') throw fail('站点响应超时', 'TIMEOUT', { cause: err })
      throw fail(redact('读取站点响应失败：' + (err?.message || ''), apiKey), 'UPSTREAM', { cause: err })
    }
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw fail('站点响应不是 JSON', 'UNRECOGNIZED')
    }
    let sanitized
    try {
      sanitized = sanitizeSite(json, cfg.tenantId, now())
    } catch (err) {
      throw fail(redact(err?.message || '站点数据结构不匹配', apiKey), 'UNRECOGNIZED', { cause: err })
    }
    let data
    try {
      data = normalizeUpstream(sanitized, cfg.quotas, now())
    } catch (err) {
      throw fail(redact(err?.message || '额度归一化失败', apiKey), 'UNRECOGNIZED', { cause: err })
    }
    if (!Array.isArray(data?.models) || !data.models.some((m) => m && m.tracked)) {
      throw fail('没有可识别的参考额度模型', 'UNRECOGNIZED')
    }
    return { data, apiKey }
  }

  async function fetchQuota(force = false) {
    const cfg = readConfig()
    const cacheKey = JSON.stringify([cfg.baseURL, cfg.apiKeyEnv, cfg.tenantId || '', cfg.quotas])
    if (!force && cache && cache.key === cacheKey && now() - cache.at < CACHE_TTL_MS) {
      return { ok: true, data: cache.data, config: publicConfig(cfg) }
    }
    if (inflight && inflightKey === cacheKey) {
      return inflight.promise
    }
    const promise = (async () => {
      let apiKey = ''
      try {
        const result = await fetchUpstream(cfg)
        apiKey = result.apiKey
        cache = { key: cacheKey, at: now(), data: result.data }
        return { ok: true, data: result.data, config: publicConfig(cfg) }
      } catch (err) {
        const code = err?.code || 'ERROR'
        const safeMessage = redact(err?.message || '额度读取失败', apiKey)
        return {
          ok: false,
          code,
          error: safeMessage,
          data: cache && cache.key === cacheKey ? cache.data : null,
          config: publicConfig(cfg),
        }
      }
    })().finally(() => {
      if (inflight && inflight.promise === promise) { inflight = null; inflightKey = null }
    })
    inflight = { key: cacheKey, promise }
    inflightKey = cacheKey
    return promise
  }

  function validateSaveInput(input) {
    if (!isPlainObject(input)) throw fail('设置格式无效', 'BAD_REQUEST')
    const next = {}
    if (input.pollMs !== undefined) {
      const n = Number(input.pollMs)
      if (!Number.isFinite(n) || n < POLL_MIN || n > POLL_MAX) throw fail('刷新间隔须为 5000–300000 毫秒', 'BAD_REQUEST')
      next.pollMs = Math.round(n)
    }
    if (input.quotas !== undefined) {
      if (!isPlainObject(input.quotas)) throw fail('额度须为对象', 'BAD_REQUEST')
      const keys = Object.keys(input.quotas)
      if (keys.length < 1 || keys.length > MAX_QUOTA_MODELS) throw fail('额度须包含 1–64 个模型', 'BAD_REQUEST')
      const quotas = {}
      for (const key of keys) {
        if (!MODEL_RE.test(key)) throw fail('模型名不合法：' + key, 'BAD_REQUEST')
        if (RETIRED_RE.test(key)) throw fail('模型已停用：' + key, 'BAD_REQUEST')
        const value = input.quotas[key]
        if (!Number.isSafeInteger(value) || value < 0 || value > MAX_QUOTA) {
          throw fail('额度须为 0–100,000,000 的安全整数：' + key, 'BAD_REQUEST')
        }
        quotas[key] = value
      }
      next.quotas = quotas
    }
    if (input.baseURL !== undefined) {
      if (typeof input.baseURL !== 'string' || !input.baseURL.trim()) throw fail('站点地址须为 HTTPS URL', 'BAD_REQUEST')
      try { next.baseURL = normalizeOrigin(input.baseURL) } catch (err) { throw fail(err?.message || '站点地址无效', 'BAD_REQUEST') }
    }
    if (input.apiKeyEnv !== undefined) {
      if (typeof input.apiKeyEnv !== 'string' || !ENV_RE.test(input.apiKeyEnv.trim())) throw fail('凭据环境变量名不合法', 'BAD_REQUEST')
      next.apiKeyEnv = input.apiKeyEnv.trim()
    }
    if (Object.keys(next).length === 0) throw fail('没有可保存的设置字段', 'BAD_REQUEST')
    return next
  }

  async function saveConfig(input) {
    const next = validateSaveInput(input)
    const editor = (typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined) ?? ctx?.configEditor
    const entry = ctx?.fiber?.entry
    if (!editor || typeof editor.edit !== 'function' || entry === undefined || entry === null) {
      throw fail('当前 DSH 暂不支持插件保存，请使用 DSH 配置编辑器手动修改', 'CONFIG_UNAVAILABLE')
    }
    try {
      await editor.edit(entry, (prev) => ({ ...(isPlainObject(prev) ? prev : {}), ...next }))
    } catch (err) {
      throw fail('保存设置失败：' + (err?.message || '配置编辑器拒绝了本次修改'), err?.code || 'CONFIG_UNAVAILABLE')
    }
    runtimePatch = { ...runtimePatch, ...next }
    cache = null
    inflight = null
    inflightKey = null
    return publicConfig(readConfig())
  }

  function checkRequestSecurity(req) {
    const headers = req?.headers || {}
    const site = headerValue(headers, 'sec-fetch-site').trim().toLowerCase()
    if (site === 'cross-site') return { ok: false, status: 403, error: '拒绝跨站请求', code: 'CROSS_SITE' }
    const origin = headerValue(headers, 'origin').trim()
    if (origin && origin !== 'null') {
      const originHost = originOf(origin)
      const expected = hostOf(headerValue(headers, 'host'))
      if (!originHost || !expected || originHost !== expected) return { ok: false, status: 403, error: '请求来源与 Host 不一致', code: 'ORIGIN_MISMATCH' }
    }
    try {
      const conn = (typeof ctx?.get === 'function' ? ctx.get('connection') : undefined) ?? ctx?.connection
      if (conn && typeof conn.requestRejection === 'function') {
        const rejected = conn.requestRejection(req)
        if (rejected !== undefined && rejected !== null && rejected !== false) {
          const status = typeof rejected === 'number' ? clampStatus(rejected, 403) : 403
          return { ok: false, status, error: 'Host 连接策略拒绝了该请求', code: 'REQUEST_REJECTED' }
        }
      }
    } catch {
      return { ok: false, status: 403, error: 'Host 连接策略检查失败', code: 'REQUEST_REJECTED' }
    }
    return { ok: true }
  }

  function pathOf(req) {
    const rawUrl = String(req?.url || '/')
    try {
      if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) return new URL(rawUrl)
      return new URL(rawUrl, 'http://placeholder.local')
    } catch {
      return null
    }
  }

  async function handleStatus(req, res) {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET') {
      try { res.setHeader?.('Allow', 'GET') } catch {}
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 GET' })
      return
    }
    const url = pathOf(req) || new URL('http://placeholder.local/')
    const force = url.searchParams.get('refresh') === '1'
    const result = await fetchQuota(force)
    if (result.ok) {
      sendJson(res, 200, { ok: true, data: result.data, config: result.config })
      return
    }
    const status = result.code === 'AUTH_REQUIRED' ? 401 : result.code === 'TIMEOUT' ? 504 : 502
    sendJson(res, status, { ok: false, code: result.code, error: result.error, data: result.data, config: result.config })
  }

  async function handleConfig(req, res) {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, config: publicConfig(readConfig()) })
      return
    }
    if (method !== 'POST') {
      try { res.setHeader?.('Allow', 'GET, POST') } catch {}
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 GET / POST' })
      return
    }
    let text
    try {
      text = await readBody(req, MAX_CONFIG_BODY)
    } catch (err) {
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE', error: '请求体不得超过 64KiB' })
        return
      }
      sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: '读取请求体失败' })
      return
    }
    let body
    try {
      body = text.trim() ? JSON.parse(text) : {}
    } catch {
      sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: '请求体不是合法 JSON' })
      return
    }
    try {
      const config = await saveConfig(body)
      sendJson(res, 200, { ok: true, config })
    } catch (err) {
      const code = err?.code || 'BAD_REQUEST'
      const status = code === 'CONFIG_UNAVAILABLE' ? 503 : code === 'BAD_REQUEST' ? 400 : 500
      sendJson(res, status, { ok: false, code, error: redact(err?.message || '保存设置失败', '') })
    }
  }

  async function handleRequest(req, res) {
    const sec = checkRequestSecurity(req)
    if (!sec.ok) {
      sendJson(res, sec.status, { ok: false, code: sec.code, error: sec.error })
      return
    }
    const url = pathOf(req)
    if (!url) {
      sendJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: '无效的请求路径' })
      return
    }
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/u, '') : url.pathname
    try {
      if (pathname === ROUTE_BASE + '/status') return await handleStatus(req, res)
      if (pathname === ROUTE_BASE + '/config') return await handleConfig(req, res)
      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '未找到该接口' })
    } catch (err) {
      sendJson(res, 500, { ok: false, code: 'ERROR', error: redact(err?.message || '服务内部错误', '') })
    }
  }

  function routeDefinitions() {
    return [
      {
        kind: 'exact',
        path: ROUTE_BASE + '/status',
        auth: 'required',
        handler: async (req, res) => {
          const sec = checkRequestSecurity(req)
          if (!sec.ok) return sendJson(res, sec.status, { ok: false, code: sec.code, error: sec.error })
          return handleStatus(req, res)
        },
      },
      {
        kind: 'exact',
        path: ROUTE_BASE + '/config',
        auth: 'required',
        handler: async (req, res) => {
          const sec = checkRequestSecurity(req)
          if (!sec.ok) return sendJson(res, sec.status, { ok: false, code: sec.code, error: sec.error })
          return handleConfig(req, res)
        },
      },
    ]
  }

  return {
    readConfig,
    resolveApiKey,
    fetchQuota,
    saveConfig,
    checkRequestSecurity,
    handleRequest,
    routeDefinitions,
    get config() { return readConfig() },
    get status() {
      return async (force = false) => {
        const result = await fetchQuota(force)
        const status = result.ok ? 200 : result.code === 'AUTH_REQUIRED' ? 401 : result.code === 'TIMEOUT' ? 504 : 502
        return { status, body: result.ok ? { ok: true, data: result.data, config: result.config } : { ok: false, code: result.code, error: result.error, data: result.data, config: result.config } }
      }
    },
  }
}

export function apply(ctx, rawConfig = {}) {
  const service = createHostService(ctx, rawConfig)
  let activeCleanup = () => {}
  const registerRoutes = (webServer) => {
    if (!webServer || typeof webServer.register !== 'function') return () => {}
    const disposers = []
    for (const route of service.routeDefinitions()) {
      try {
        const dispose = webServer.register(route)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (err) {
        for (const dispose of disposers) { try { dispose() } catch {} }
        throw err
      }
    }
    const cleanup = () => {
      for (const dispose of disposers.splice(0)) { try { dispose() } catch {} }
    }
    activeCleanup = cleanup
    return cleanup
  }
  service.dispose = () => {
    try { activeCleanup() } catch {}
    activeCleanup = () => {}
  }
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (scopedCtx) => {
      const ws = (typeof scopedCtx?.get === 'function' ? scopedCtx.get('webServer') : undefined) ?? scopedCtx?.webServer
      if (!ws) return
      const cleanup = registerRoutes(ws)
      if (typeof scopedCtx?.effect === 'function') scopedCtx.effect(() => cleanup)
    })
  } else if (typeof ctx?.effect === 'function') {
    ctx.effect(() => {
      let cleanup = () => {}
      const webServer = (typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined) ?? ctx?.webServer
      if (webServer) cleanup = registerRoutes(webServer)
      return () => { cleanup() }
    })
  } else if (ctx?.webServer) {
    registerRoutes(ctx.webServer)
  }
  return service
}

export default { apply }