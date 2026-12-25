import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import dns from 'node:dns'
import { fileURLToPath } from 'node:url'

try { dns.setDefaultResultOrder('ipv4first') } catch {}

export const name = 'aispg-quota-widget'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const WIDGET_JS_PATH = path.join(PACKAGE_ROOT, 'assets', 'widget.js')
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const CONFIG_PATH = path.join(DSH_HOME, 'aispg-quota-widget.json')

const DEFAULT_BASE_URL = 'https://chen.fengyunshaohua.us.ci:8443'
const DEFAULT_API_KEY_ENV = 'AISTUDIO_API_KEY'
const DEFAULT_QUOTAS = {
  'gemini-4-neon': 50,
  'gemini-4-hydrogen': 100,
  'gemini-helium': 100,
  'gemini-3.8-flash': 100,
}
const DEFAULT_POLL_MS = 15000
const FETCH_TIMEOUT_MS = 10000

const DESKTOP_INJECT_SCRIPT =
  '(function(){try{var d=document.body||document.head||document.documentElement;if(!d)return;' +
  'if(window.__dshAispgQuotaBoot)return;window.__dshAispgQuotaBoot=true;' +
  'var s=document.createElement("script");s.src="/dsh-aispg-quota/widget.js";' +
  's.onerror=function(){};d.appendChild(s)}catch(e){}})()'

function readSetting(value, fallback) {
  const unwrapped = value && typeof value === 'object' && typeof value.get === 'function'
    ? value.get()
    : value
  return unwrapped === undefined || unwrapped === null || unwrapped === '' ? fallback : unwrapped
}

function normalizeOrigin(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/\/+$/u, '')
  if (!s) return DEFAULT_BASE_URL
  return s.replace(/\/(?:v1beta|v1)$/iu, '')
}

function isLoopbackHostname(hn) {
  const h = String(hn || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (!h) return false
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  if (Number(m[1]) !== 127) return false
  return [m[2], m[3], m[4]].every((x) => Number(x) <= 255)
}

function loadUserConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
      if (parsed && typeof parsed === 'object') return parsed
    }
  } catch {}
  return {}
}

function saveUserConfig(patch) {
  const cur = loadUserConfig()
  const next = { ...cur, ...patch }
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8')
  return next
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('Request body too large'))
        try { req.destroy() } catch {}
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        resolve(text ? JSON.parse(text) : {})
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function normalizeTrackedModelName(rawModel, trackedModels) {
  const m = String(rawModel || '').trim()
  if (!m) return ''
  if (trackedModels.includes(m)) return m
  const lower = m.toLowerCase()
  if (trackedModels.includes('gemini-helium') && lower.includes('helium')) return 'gemini-helium'
  return m
}

function computeQuotaSummary(rawData, quotas) {
  const accounts = Array.isArray(rawData?.accounts) ? rawData.accounts : []
  const activeAccounts = accounts.filter((a) => !a?.sessionDead)
  const activeCount = activeAccounts.length
  const totalCount = accounts.length

  const trackedModels = Object.keys(quotas)
  const modelMap = new Map()
  for (const m of trackedModels) {
    const perAcc = Math.max(0, Number(quotas[m]) || 0)
    modelMap.set(m, {
      model: m,
      perAccountLimit: perAcc,
      totalLimit: perAcc * activeCount,
      used: 0,
      remaining: 0,
      exhaustedAccounts: 0,
      activeAccounts: activeCount,
      tracked: true,
    })
  }

  const accountRows = accounts.map((a) => {
    const tops = Array.isArray(a?.topModels) ? a.topModels : []
    const usageByModel = {}
    for (const item of tops) {
      if (!item || !item.model) continue
      const m = normalizeTrackedModelName(item.model, trackedModels)
      if (!m) continue
      const cnt = Math.max(0, Number(item.count) || 0)
      usageByModel[m] = (usageByModel[m] || 0) + cnt
      if (!a.sessionDead && !modelMap.has(m)) {
        modelMap.set(m, {
          model: m,
          perAccountLimit: 0,
          totalLimit: 0,
          used: 0,
          remaining: 0,
          exhaustedAccounts: 0,
          activeAccounts: activeCount,
          tracked: false,
        })
      }
    }

    if (!a.sessionDead) {
      for (const [m, entry] of modelMap.entries()) {
        const cnt = usageByModel[m] || 0
        entry.used += cnt
        if (entry.tracked) {
          entry.remaining += Math.max(0, entry.perAccountLimit - cnt)
          if (entry.perAccountLimit > 0 && cnt >= entry.perAccountLimit) {
            entry.exhaustedAccounts += 1
          }
        }
      }
    }

    const perModel = {}
    for (const m of trackedModels) {
      const limit = Math.max(0, Number(quotas[m]) || 0)
      const used = usageByModel[m] || 0
      perModel[m] = {
        used,
        limit,
        remaining: Math.max(0, limit - used),
      }
    }

    return {
      accountId: a.accountId || '',
      email: a.email || '',
      g1Tier: a.g1Tier || 'TIER0',
      sessionDead: !!a.sessionDead,
      status: a.status || 'unknown',
      dailyBucket: a.dailyBucket || '',
      requestsCount: Number(a.requestsCount) || 0,
      lastUsedAt: a.lastUsedAt || null,
      poolState: a.pool?.state ? String(a.pool.state).toUpperCase() : 'COLD',
      usageByModel,
      perModel,
    }
  })

  const models = Array.from(modelMap.values()).map((m) => {
    if (m.tracked) {
      m.usedPercent = m.totalLimit > 0 ? Math.min(100, Math.round((m.used / m.totalLimit) * 1000) / 10) : 0
      m.remainPercent = m.totalLimit > 0 ? Math.max(0, Math.round((m.remaining / m.totalLimit) * 1000) / 10) : 0
    } else {
      m.usedPercent = 0
      m.remainPercent = 0
    }
    return m
  })

  const totalUsedAll = accounts.reduce((sum, a) => sum + (Number(a?.requestsCount) || 0), 0)
  const trackedTotalLimit = models.filter((m) => m.tracked).reduce((s, m) => s + m.totalLimit, 0)
  const trackedTotalUsed = models.filter((m) => m.tracked).reduce((s, m) => s + m.used, 0)
  const trackedTotalRemain = models.filter((m) => m.tracked).reduce((s, m) => s + m.remaining, 0)

  return {
    ok: true,
    fetchedAt: Date.now(),
    tenantId: rawData?.tenantId || '',
    tenantName: rawData?.tenantName || '',
    dailyBucket: accounts[0]?.dailyBucket || '',
    resetHint: 'UTC+8 15:00 刷新',
    accountCount: totalCount,
    activeAccountCount: activeCount,
    deadAccountCount: totalCount - activeCount,
    totalRequestsToday: totalUsedAll,
    trackedSummary: {
      totalLimit: trackedTotalLimit,
      totalUsed: trackedTotalUsed,
      totalRemaining: trackedTotalRemain,
      remainPercent: trackedTotalLimit > 0 ? Math.round((trackedTotalRemain / trackedTotalLimit) * 1000) / 10 : 0,
    },
    quotas,
    models,
    accounts: accountRows,
  }
}

export function apply(root, pluginConfig = {}) {
  const rowDisposers = []
  root.effect(() => () => {
    for (const d of rowDisposers) {
      try { d() } catch {}
    }
  })

  // 桌面端 Electron 注入通道（与 dsh-whale-widget 一致，立即注册防启动竞态）
  rowDisposers.push(root.on('webserver/index-inject', (table) => {
    try {
      if (!Array.isArray(table)) return
      for (const row of table) {
        if (!row) continue
        if (row.kind === 'script' && typeof row.text === 'string' && row.text.includes('/dsh-aispg-quota/widget.js')) {
          return
        }
      }
      table.push({ kind: 'script', placement: 'body', text: DESKTOP_INJECT_SCRIPT })
    } catch {}
  }))

  root.inject(['webServer', 'credentials', 'connection'], (ctx) => {
    const disposers = []

    function getEffectiveConfig() {
      const fileCfg = loadUserConfig()
      const baseURL = normalizeOrigin(
        fileCfg.baseURL || readSetting(pluginConfig?.baseURL, DEFAULT_BASE_URL),
      )
      const apiKeyEnv = String(
        fileCfg.apiKeyEnv || readSetting(pluginConfig?.apiKeyEnv, DEFAULT_API_KEY_ENV),
      ).trim() || DEFAULT_API_KEY_ENV
      const pollMs = Math.max(
        5000,
        Math.min(300000, Number(fileCfg.pollMs || readSetting(pluginConfig?.pollMs, DEFAULT_POLL_MS)) || DEFAULT_POLL_MS),
      )
      const cfgQuotas = readSetting(pluginConfig?.quotas, null)
      const quotas = {
        ...DEFAULT_QUOTAS,
        ...(cfgQuotas && typeof cfgQuotas === 'object' ? cfgQuotas : {}),
        ...(fileCfg.quotas && typeof fileCfg.quotas === 'object' ? fileCfg.quotas : {}),
      }
      return { baseURL, apiKeyEnv, pollMs, quotas }
    }

    async function resolveApiKey(apiKeyEnv) {
      try {
        const credSvc = ctx.get('credentials') || ctx.credentials
        if (credSvc && typeof credSvc.resolve === 'function') {
          const val = await credSvc.resolve(apiKeyEnv)
          if (typeof val === 'string' && val.trim()) return val.trim()
          if (val && typeof val === 'object' && typeof val.value === 'string' && val.value.trim()) {
            return val.value.trim()
          }
        }
      } catch {}
      const envVal = process.env[apiKeyEnv]
      return typeof envVal === 'string' && envVal.trim() ? envVal.trim() : ''
    }

    function connectionFence() {
      try {
        const conn = ctx.get('connection') || ctx.connection
        return conn && typeof conn.requestRejection === 'function' ? conn : null
      } catch {
        return null
      }
    }

    function rejected(req, res) {
      const deny = (code) => {
        try { res.statusCode = code || 403; res.end() } catch {}
        return true
      }
      try {
        const headers = req?.headers || {}
        const hostUrl = new URL('http://' + String(headers.host || ''))
        const conn = connectionFence()
        if (!isLoopbackHostname(hostUrl.hostname) && !conn) return deny(403)
        if (String(headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') return deny(403)
        if (typeof headers.origin === 'string' && headers.origin && headers.origin !== 'null') {
          const originUrl = new URL(headers.origin)
          if (originUrl.host.toLowerCase() !== hostUrl.host.toLowerCase()) return deny(403)
        }
        const method = String(req?.method || 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'HEAD' && !isLoopbackHostname(hostUrl.hostname)) {
          return deny(403)
        }
        if (conn) {
          const code = conn.requestRejection(req)
          if (code !== undefined && code !== null && code !== false) {
            return deny(typeof code === 'number' ? code : 403)
          }
        }
        return false
      } catch {
        return deny(403)
      }
    }

    function registerRoute(route) {
      return ctx.webServer.register({
        ...route,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          return route.handler(req, res)
        },
      })
    }

    let cachedPayload = null
    let cachedAt = 0
    let inFlight = null

    async function fetchQuota(forceRefresh = false) {
      const now = Date.now()
      if (!forceRefresh && cachedPayload && now - cachedAt < 3000) {
        return cachedPayload
      }
      if (inFlight) return inFlight

      inFlight = (async () => {
        const cfg = getEffectiveConfig()
        const apiKey = await resolveApiKey(cfg.apiKeyEnv)
        if (!apiKey) {
          return {
            ok: false,
            error: `未找到凭据 ${cfg.apiKeyEnv}，请确认已在 DSH 模型设置中配置 AISTUDIO_API_KEY`,
            baseURL: cfg.baseURL,
            apiKeyEnv: cfg.apiKeyEnv,
            pollMs: cfg.pollMs,
            quotas: cfg.quotas,
          }
        }

        const targetUrl = `${cfg.baseURL}/api/status`
        const res = await fetch(targetUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })

        if (!res.ok) {
          const text = await res.text().catch(() => '')
          return {
            ok: false,
            error: `网关返回 HTTP ${res.status}${text ? ': ' + text.slice(0, 120) : ''}`,
            baseURL: cfg.baseURL,
            apiKeyEnv: cfg.apiKeyEnv,
            pollMs: cfg.pollMs,
            quotas: cfg.quotas,
          }
        }

        const raw = await res.json()
        const summary = computeQuotaSummary(raw, cfg.quotas)
        summary.baseURL = cfg.baseURL
        summary.apiKeyEnv = cfg.apiKeyEnv
        summary.pollMs = cfg.pollMs
        cachedPayload = summary
        cachedAt = Date.now()
        return summary
      })().catch((err) => ({
        ok: false,
        error: `请求失败: ${err?.message || String(err)}`,
        ...getEffectiveConfig(),
      })).finally(() => {
        inFlight = null
      })

      return inFlight
    }

    disposers.push(registerRoute({
      kind: 'exact',
      path: '/dsh-aispg-quota/status.json',
      handler: async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost')
        const refresh = url.searchParams.get('refresh') === '1'
        const data = await fetchQuota(refresh)
        sendJson(res, 200, data)
      },
    }))

    disposers.push(registerRoute({
      kind: 'exact',
      path: '/dsh-aispg-quota/config.json',
      handler: async (req, res) => {
        const method = String(req.method || 'GET').toUpperCase()
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, config: getEffectiveConfig() })
          return
        }
        if (method === 'POST') {
          try {
            const body = await readJsonBody(req)
            const patch = {}
            if (typeof body.baseURL === 'string' && body.baseURL.trim()) {
              patch.baseURL = normalizeOrigin(body.baseURL)
            }
            if (typeof body.apiKeyEnv === 'string' && body.apiKeyEnv.trim()) {
              patch.apiKeyEnv = body.apiKeyEnv.trim()
            }
            if (body.pollMs !== undefined) {
              const ms = Number(body.pollMs)
              if (Number.isFinite(ms) && ms >= 5000 && ms <= 300000) patch.pollMs = Math.round(ms)
            }
            if (body.quotas && typeof body.quotas === 'object' && !Array.isArray(body.quotas)) {
              const clean = {}
              for (const [k, v] of Object.entries(body.quotas)) {
                const key = String(k || '').trim()
                const num = Number(v)
                if (key && Number.isFinite(num) && num >= 0) clean[key] = Math.round(num)
              }
              if (Object.keys(clean).length > 0) patch.quotas = clean
            }
            saveUserConfig(patch)
            cachedPayload = null
            cachedAt = 0
            sendJson(res, 200, { ok: true, config: getEffectiveConfig() })
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err?.message || 'Invalid JSON' })
          }
          return
        }
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' })
      },
    }))

    disposers.push(registerRoute({
      kind: 'exact',
      path: '/dsh-aispg-quota/widget.js',
      handler: (_req, res) => {
        try {
          const js = fs.readFileSync(WIDGET_JS_PATH, 'utf8')
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
          })
          res.end(js)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('widget.js unavailable: ' + (err?.message || err))
        }
      },
    }))

    // Web 端 HTML 注入通道
    disposers.push(ctx.webServer.tapIndex((html) => {
      if (html.includes('/dsh-aispg-quota/widget.js')) return html
      const tag = '<script defer src="/dsh-aispg-quota/widget.js"></script>'
      if (html.includes('</body>')) return html.replace('</body>', tag + '</body>')
      return html + tag
    }))

    ctx.effect(() => () => {
      for (const d of disposers) {
        try { d() } catch {}
      }
    })
  })
}

export default { name, apply }
