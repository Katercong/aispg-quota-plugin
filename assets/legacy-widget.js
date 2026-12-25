(function () {
  if (window.__dshAispgQuotaWidgetLoaded) return
  window.__dshAispgQuotaWidgetLoaded = true

  var STORAGE_POS_KEY = 'dsh_aispg_quota_pos_v1'
  var STORAGE_OPEN_KEY = 'dsh_aispg_quota_open_v1'

  function isChatRoot(root) {
    if (!root || !root.querySelector) return false
    return !!(
      root.querySelector('[data-composer-input]') ||
      root.querySelector('[data-composer-seat],[data-composer-card]') ||
      root.querySelector('textarea') ||
      root.querySelector('[contenteditable="true"]') ||
      root.querySelector('[role="textbox"][aria-multiline="true"]')
    )
  }

  var started = false
  var lastCheck = 0
  function tryStart(force) {
    if (started) return true
    var now = Date.now()
    if (!force && now - lastCheck < 250) return false
    lastCheck = now
    if (isChatRoot(document.getElementById('root')) || document.body) {
      if (isChatRoot(document.getElementById('root'))) {
        started = true
        initWidget()
        return true
      }
    }
    return false
  }

  if (!tryStart(true)) {
    var obs = null
    try {
      if (typeof MutationObserver === 'function') {
        obs = new MutationObserver(function () {
          if (tryStart(false)) {
            try { obs.disconnect() } catch (e) {}
          }
        })
        obs.observe(document.documentElement || document.body, { childList: true, subtree: true })
      }
    } catch (e) {}
    var timer = setInterval(function () {
      if (tryStart(true)) {
        clearInterval(timer)
        try { if (obs) obs.disconnect() } catch (e) {}
      }
    }, 1500)
  }

  function initWidget() {
    if (window.__dshAispgQuotaWidgetInit) return
    window.__dshAispgQuotaWidgetInit = true

    var host = document.createElement('div')
    host.id = 'dsh-aispg-quota-host'
    host.style.cssText = 'position:fixed;z-index:2147483000;pointer-events:none;inset:0;'
    document.body.appendChild(host)

    var shadow = host.attachShadow({ mode: 'open' })

    var style = document.createElement('style')
    style.textContent = [
      ':host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }',
      '* { box-sizing: border-box; }',
      '.wrap { position: fixed; right: 20px; bottom: 20px; pointer-events: auto; user-select: none; }',
      '.pill {',
      '  display: flex; align-items: center; gap: 8px; padding: 7px 12px; border-radius: 999px;',
      '  background: rgba(20, 22, 28, 0.90); color: #f4f4f5; border: 1px solid rgba(255,255,255,0.12);',
      '  box-shadow: 0 8px 24px rgba(0,0,0,0.28); backdrop-filter: blur(12px);',
      '  cursor: pointer; font-size: 12px; line-height: 1.2; transition: transform .15s ease, box-shadow .15s ease;',
      '}',
      '.pill:hover { transform: translateY(-1px); box-shadow: 0 10px 28px rgba(0,0,0,0.36); }',
      '.dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: #22c55e; box-shadow: 0 0 8px rgba(34,197,94,0.65); }',
      '.dot.warn { background: #f59e0b; box-shadow: 0 0 8px rgba(245,158,11,0.65); }',
      '.dot.err { background: #ef4444; box-shadow: 0 0 8px rgba(239,68,68,0.65); }',
      '.pill-items { display: flex; align-items: center; gap: 8px; font-variant-numeric: tabular-nums; }',
      '.pill-tag { display: inline-flex; align-items: center; gap: 4px; }',
      '.pill-k { color: #a1a1aa; font-weight: 500; }',
      '.pill-v { color: #fafafa; font-weight: 700; }',
      '.pill-v.low { color: #fbbf24; }',
      '.pill-v.zero { color: #f87171; }',
      '.sep { width: 1px; height: 11px; background: rgba(255,255,255,0.16); }',
      '.panel {',
      '  width: 368px; max-width: calc(100vw - 24px); max-height: min(76vh, 620px);',
      '  display: flex; flex-direction: column; overflow: hidden;',
      '  border-radius: 14px; background: rgba(18, 20, 26, 0.96); color: #f4f4f5;',
      '  border: 1px solid rgba(255,255,255,0.12); box-shadow: 0 16px 48px rgba(0,0,0,0.45);',
      '  backdrop-filter: blur(16px); margin-bottom: 10px;',
      '}',
      '.panel.hidden { display: none; }',
      '.hd {',
      '  display: flex; align-items: center; justify-content: space-between; gap: 8px;',
      '  padding: 11px 14px; border-bottom: 1px solid rgba(255,255,255,0.08); cursor: move;',
      '}',
      '.hd-left { display: flex; align-items: center; gap: 8px; min-width: 0; }',
      '.title { font-size: 13px; font-weight: 700; letter-spacing: 0.02em; color: #fff; white-space: nowrap; }',
      '.badge { font-size: 10.5px; padding: 2px 7px; border-radius: 999px; background: rgba(34,197,94,0.16); color: #86efac; font-weight: 600; }',
      '.badge.err { background: rgba(239,68,68,0.16); color: #fca5a5; }',
      '.hd-btns { display: flex; align-items: center; gap: 4px; }',
      '.ibtn {',
      '  border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05); color: #e4e4e7;',
      '  border-radius: 7px; padding: 3px 8px; font-size: 11px; cursor: pointer; line-height: 1.4;',
      '}',
      '.ibtn:hover { background: rgba(255,255,255,0.12); color: #fff; }',
      '.body { padding: 12px 14px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }',
      '.meta-row { display: flex; justify-content: space-between; align-items: center; font-size: 11px; color: #a1a1aa; }',
      '.cards { display: flex; flex-direction: column; gap: 9px; }',
      '.mcard {',
      '  padding: 10px 11px; border-radius: 10px; background: rgba(255,255,255,0.04);',
      '  border: 1px solid rgba(255,255,255,0.07); display: flex; flex-direction: column; gap: 6px;',
      '}',
      '.mtop { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }',
      '.mname { font-size: 12.5px; font-weight: 700; color: #fafafa; }',
      '.mnum { font-size: 12px; font-variant-numeric: tabular-nums; color: #d4d4d8; }',
      '.mnum strong { font-size: 14px; color: #4ade80; }',
      '.mnum strong.low { color: #fbbf24; }',
      '.mnum strong.zero { color: #f87171; }',
      '.bar { height: 6px; border-radius: 999px; background: rgba(255,255,255,0.09); overflow: hidden; }',
      '.bar-fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #22c55e, #38bdf8); transition: width .25s ease; }',
      '.bar-fill.low { background: linear-gradient(90deg, #f59e0b, #fbbf24); }',
      '.bar-fill.zero { background: #ef4444; }',
      '.msub { display: flex; justify-content: space-between; font-size: 11px; color: #a1a1aa; font-variant-numeric: tabular-nums; }',
      '.sec-hd {',
      '  display: flex; justify-content: space-between; align-items: center; font-size: 11.5px;',
      '  color: #a1a1aa; font-weight: 600; padding-top: 2px; cursor: pointer;',
      '}',
      '.acc-list { display: flex; flex-direction: column; gap: 6px; }',
      '.acc-row {',
      '  padding: 7px 9px; border-radius: 8px; background: rgba(255,255,255,0.03);',
      '  border: 1px solid rgba(255,255,255,0.06); display: flex; flex-direction: column; gap: 4px;',
      '}',
      '.acc-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 11.5px; }',
      '.acc-mail { color: #e4e4e7; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
      '.acc-total { color: #a1a1aa; font-size: 11px; flex-shrink: 0; font-variant-numeric: tabular-nums; }',
      '.acc-tags { display: flex; flex-wrap: wrap; gap: 5px; }',
      '.atag {',
      '  font-size: 10.5px; padding: 2px 6px; border-radius: 6px; font-variant-numeric: tabular-nums;',
      '  background: rgba(255,255,255,0.06); color: #d4d4d8;',
      '}',
      '.atag.low { background: rgba(245,158,11,0.16); color: #fcd34d; }',
      '.atag.zero { background: rgba(239,68,68,0.18); color: #fca5a5; }',
      '.err-box { padding: 10px 12px; border-radius: 9px; background: rgba(239,68,68,0.12); border: 1px solid rgba(239,68,68,0.3); color: #fecaca; font-size: 12px; line-height: 1.5; }',
      '.cfg-box { padding: 10px; border-radius: 10px; background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.08); display: flex; flex-direction: column; gap: 8px; }',
      '.cfg-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: #d4d4d8; }',
      '.cfg-row input {',
      '  width: 110px; padding: 4px 7px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.16);',
      '  background: rgba(0,0,0,0.35); color: #fff; font-size: 11.5px; text-align: right;',
      '}',
      '.cfg-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 2px; }',
      '.btn-primary { background: #2563eb; border-color: #3b82f6; color: #fff; }',
      '.btn-primary:hover { background: #1d4ed8; }',
    ].join('\n')
    shadow.appendChild(style)

    var wrap = document.createElement('div')
    wrap.className = 'wrap'

    var panel = document.createElement('div')
    panel.className = 'panel hidden'

    var pill = document.createElement('div')
    pill.className = 'pill'
    pill.title = '点击展开/收起 AISPG 每日剩余额度看板（支持拖动）'

    wrap.appendChild(panel)
    wrap.appendChild(pill)
    shadow.appendChild(wrap)

    // Restore position
    try {
      var savedPos = JSON.parse(localStorage.getItem(STORAGE_POS_KEY) || 'null')
      if (savedPos && typeof savedPos.right === 'number' && typeof savedPos.bottom === 'number') {
        wrap.style.right = Math.max(8, Math.min(window.innerWidth - 100, savedPos.right)) + 'px'
        wrap.style.bottom = Math.max(8, Math.min(window.innerHeight - 50, savedPos.bottom)) + 'px'
      }
    } catch (e) {}

    var state = {
      open: localStorage.getItem(STORAGE_OPEN_KEY) === '1',
      showAccounts: true,
      showConfig: false,
      loading: false,
      data: null,
      pollTimer: null,
    }

    if (state.open) panel.classList.remove('hidden')

    function shortModelName(m) {
      if (m === 'gemini-4-neon') return 'Neon'
      if (m === 'gemini-4-hydrogen') return 'Hydrogen'
      if (m === 'gemini-helium' || m === 'gemini-4-helium') return 'Helium'
      if (m === 'gemini-3.8-flash') return '3.8-Flash'
      return m.replace(/^gemini-/, '')
    }

    function levelClass(remain, total) {
      if (total <= 0) return ''
      if (remain <= 0) return 'zero'
      if (remain / total <= 0.2) return 'low'
      return ''
    }

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    }

    function fmtTime(ts) {
      if (!ts) return '—'
      try {
        var d = new Date(ts)
        return String(d.getHours()).padStart(2, '0') + ':' +
          String(d.getMinutes()).padStart(2, '0') + ':' +
          String(d.getSeconds()).padStart(2, '0')
      } catch (e) {
        return '—'
      }
    }

    function renderPill() {
      var d = state.data
      if (!d) {
        pill.innerHTML = '<span class="dot warn"></span><span class="pill-items"><span class="pill-k">AISPG</span><span class="pill-v">加载中…</span></span>'
        return
      }
      if (!d.ok) {
        pill.innerHTML = '<span class="dot err"></span><span class="pill-items"><span class="pill-k">AISPG</span><span class="pill-v zero">连接异常</span></span>'
        return
      }
      var tracked = (d.models || []).filter(function (m) { return m.tracked })
      var hasZero = tracked.some(function (m) { return m.totalLimit > 0 && m.remaining <= 0 })
      var hasLow = tracked.some(function (m) { return m.totalLimit > 0 && m.remaining / m.totalLimit <= 0.2 })
      var dotCls = hasZero ? 'err' : (hasLow ? 'warn' : '')

      var parts = tracked.map(function (m) {
        var cls = levelClass(m.remaining, m.totalLimit)
        return '<span class="pill-tag"><span class="pill-k">' + esc(shortModelName(m.model)) +
          '</span><span class="pill-v ' + cls + '">' + m.remaining + '</span></span>'
      })
      pill.innerHTML = '<span class="dot ' + dotCls + '"></span><span class="pill-items">' +
        parts.join('<span class="sep"></span>') + '</span>'
    }

    function renderPanel() {
      var d = state.data
      var badgeHtml = d && d.ok
        ? '<span class="badge">' + d.activeAccountCount + ' 账号在线</span>'
        : '<span class="badge err">离线</span>'

      var html = ''
      html += '<div class="hd" data-drag-handle="1">'
      html += '  <div class="hd-left"><span class="title">AISPG 每日剩余额度</span>' + badgeHtml + '</div>'
      html += '  <div class="hd-btns">'
      html += '    <button class="ibtn" data-act="refresh" title="立即刷新">' + (state.loading ? '刷新中' : '↻ 刷新') + '</button>'
      html += '    <button class="ibtn" data-act="config" title="配置单号额度">⚙</button>'
      html += '    <button class="ibtn" data-act="close" title="收起">✕</button>'
      html += '  </div>'
      html += '</div>'

      html += '<div class="body">'
      if (!d) {
        html += '<div class="meta-row"><span>正在读取网关数据…</span></div>'
      } else if (!d.ok) {
        html += '<div class="err-box">' + esc(d.error || '读取失败') + '</div>'
      } else {
        html += '<div class="meta-row">'
        html += '  <span>' + esc(d.resetHint || 'UTC+8 15:00 刷新') + (d.dailyBucket ? ' · ' + esc(d.dailyBucket) : '') + '</span>'
        html += '  <span>更新 ' + fmtTime(d.fetchedAt) + '</span>'
        html += '</div>'

        var tracked = (d.models || []).filter(function (m) { return m.tracked })
        html += '<div class="cards">'
        tracked.forEach(function (m) {
          var cls = levelClass(m.remaining, m.totalLimit)
          var pct = m.totalLimit > 0 ? Math.max(0, Math.min(100, (m.remaining / m.totalLimit) * 100)) : 0
          html += '<div class="mcard">'
          html += '  <div class="mtop">'
          html += '    <span class="mname">' + esc(m.model) + '</span>'
          html += '    <span class="mnum">剩 <strong class="' + cls + '">' + m.remaining + '</strong> / ' + m.totalLimit + '</span>'
          html += '  </div>'
          html += '  <div class="bar"><div class="bar-fill ' + cls + '" style="width:' + pct.toFixed(1) + '%"></div></div>'
          html += '  <div class="msub">'
          html += '    <span>已用 ' + m.used + ' 条（单号 ' + m.perAccountLimit + ' 条/日）</span>'
          html += '    <span>' + (m.exhaustedAccounts > 0 ? ('耗尽 ' + m.exhaustedAccounts + '/' + m.activeAccounts) : ('剩余 ' + m.remainPercent + '%')) + '</span>'
          html += '  </div>'
          html += '</div>'
        })
        html += '</div>'

        if (state.showConfig) {
          var q = d.quotas || {}
          html += '<div class="cfg-box">'
          html += '  <div style="font-size:11.5px;font-weight:700;color:#fff;">单账号每日配额设置</div>'
          Object.keys(q).forEach(function (k) {
            html += '  <label class="cfg-row"><span>' + esc(k) + '</span>' +
              '<input type="number" min="0" step="1" data-quota-key="' + esc(k) + '" value="' + Number(q[k] || 0) + '"></label>'
          })
          html += '  <div class="cfg-actions">'
          html += '    <button class="ibtn" data-act="config-cancel">取消</button>'
          html += '    <button class="ibtn btn-primary" data-act="config-save">保存</button>'
          html += '  </div>'
          html += '</div>'
        }

        var accs = d.accounts || []
        html += '<div class="sec-hd" data-act="toggle-accounts">'
        html += '  <span>分账号剩余明细（' + accs.length + ' 个账号 · 今日共 ' + (d.totalRequestsToday || 0) + ' 次）</span>'
        html += '  <span>' + (state.showAccounts ? '收起 ▲' : '展开 ▾') + '</span>'
        html += '</div>'

        if (state.showAccounts) {
          html += '<div class="acc-list">'
          accs.forEach(function (a) {
            var label = a.email || a.accountId
            html += '<div class="acc-row">'
            html += '  <div class="acc-top">'
            html += '    <span class="acc-mail" title="' + esc(a.accountId) + '">' + (a.sessionDead ? '⚠ ' : '') + esc(label) + '</span>'
            html += '    <span class="acc-total">已用 ' + a.requestsCount + '</span>'
            html += '  </div>'
            html += '  <div class="acc-tags">'
            tracked.forEach(function (tm) {
              var pm = (a.perModel && a.perModel[tm.model]) || { used: 0, limit: tm.perAccountLimit, remaining: tm.perAccountLimit }
              var cls = levelClass(pm.remaining, pm.limit)
              html += '<span class="atag ' + cls + '">' + esc(shortModelName(tm.model)) + ' 剩 ' + pm.remaining + '/' + pm.limit + '</span>'
            })
            html += '  </div>'
            html += '</div>'
          })
          html += '</div>'
        }
      }
      html += '</div>'

      panel.innerHTML = html
    }

    function render() {
      renderPill()
      if (state.open) renderPanel()
    }

    async function fetchStatus(force) {
      state.loading = true
      if (state.open) renderPanel()
      try {
        var res = await fetch('/dsh-aispg-quota/status.json' + (force ? '?refresh=1' : ''), {
          credentials: 'same-origin',
          cache: 'no-store',
        })
        state.data = await res.json()
      } catch (err) {
        state.data = { ok: false, error: '请求插件接口失败: ' + (err && err.message ? err.message : String(err)) }
      } finally {
        state.loading = false
        render()
        schedulePoll()
      }
    }

    function schedulePoll() {
      if (state.pollTimer) clearTimeout(state.pollTimer)
      var ms = (state.data && state.data.pollMs) ? Number(state.data.pollMs) : 15000
      if (!Number.isFinite(ms) || ms < 5000) ms = 15000
      state.pollTimer = setTimeout(function () {
        if (document.visibilityState === 'hidden') {
          schedulePoll()
          return
        }
        fetchStatus(false)
      }, ms)
    }

    panel.addEventListener('click', async function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null
      if (!target) return
      var act = target.getAttribute('data-act')
      if (act === 'close') {
        state.open = false
        localStorage.setItem(STORAGE_OPEN_KEY, '0')
        panel.classList.add('hidden')
      } else if (act === 'refresh') {
        fetchStatus(true)
      } else if (act === 'toggle-accounts') {
        state.showAccounts = !state.showAccounts
        renderPanel()
      } else if (act === 'config') {
        state.showConfig = !state.showConfig
        renderPanel()
      } else if (act === 'config-cancel') {
        state.showConfig = false
        renderPanel()
      } else if (act === 'config-save') {
        var inputs = panel.querySelectorAll('input[data-quota-key]')
        var quotas = {}
        inputs.forEach(function (inp) {
          var k = inp.getAttribute('data-quota-key')
          var v = Number(inp.value)
          if (k && Number.isFinite(v) && v >= 0) quotas[k] = Math.round(v)
        })
        try {
          await fetch('/dsh-aispg-quota/config.json', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quotas: quotas }),
          })
          state.showConfig = false
          fetchStatus(true)
        } catch (e) {}
      }
    })

    // Drag support on pill and panel header
    var drag = null
    function onPointerDown(ev) {
      if (ev.button !== 0) return
      var isPill = ev.currentTarget === pill
      var isHeader = !isPill && ev.target && ev.target.closest && ev.target.closest('[data-drag-handle]') && !ev.target.closest('button')
      if (!isPill && !isHeader) return
      var rect = wrap.getBoundingClientRect()
      drag = {
        startX: ev.clientX,
        startY: ev.clientY,
        startRight: window.innerWidth - rect.right,
        startBottom: window.innerHeight - rect.bottom,
        moved: false,
        fromPill: isPill,
      }
      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp, { once: true })
    }

    function onPointerMove(ev) {
      if (!drag) return
      var dx = ev.clientX - drag.startX
      var dy = ev.clientY - drag.startY
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true
      if (!drag.moved) return
      var nextRight = Math.max(8, Math.min(window.innerWidth - 80, drag.startRight - dx))
      var nextBottom = Math.max(8, Math.min(window.innerHeight - 40, drag.startBottom - dy))
      wrap.style.right = nextRight + 'px'
      wrap.style.bottom = nextBottom + 'px'
    }

    function onPointerUp() {
      window.removeEventListener('pointermove', onPointerMove)
      if (!drag) return
      var wasMoved = drag.moved
      var fromPill = drag.fromPill
      drag = null
      if (wasMoved) {
        try {
          var rect = wrap.getBoundingClientRect()
          localStorage.setItem(STORAGE_POS_KEY, JSON.stringify({
            right: Math.round(window.innerWidth - rect.right),
            bottom: Math.round(window.innerHeight - rect.bottom),
          }))
        } catch (e) {}
      } else if (fromPill) {
        state.open = !state.open
        localStorage.setItem(STORAGE_OPEN_KEY, state.open ? '1' : '0')
        if (state.open) {
          panel.classList.remove('hidden')
          renderPanel()
        } else {
          panel.classList.add('hidden')
        }
      }
    }

    pill.addEventListener('pointerdown', onPointerDown)
    panel.addEventListener('pointerdown', onPointerDown)

    fetchStatus(false)
  }
})()
