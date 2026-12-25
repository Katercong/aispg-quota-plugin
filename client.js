/* AISPG daily quota monitor — DSH native Web Client module.
 * Classic browser script: NO top-level import/export. Registers itself through
 * window.__ModuleLoader__.load({ id, factory(require) { ... } }) like DSH's own
 * client bundles do. All network calls are same-origin Host HTTP API only:
 *   GET  /api/aispg-quota/status[?refresh=1]
 *   POST /api/aispg-quota/config
 * Credentials never leave the Host; the browser renders normalized estimates.
 */
(function () {
  'use strict';

  var MODULE_ID = 'dsh-aispg-quota-widget';
  var NS = 'dsh-aispg-quota-widget';
  var TAB_ID = 'dsh-aispg-quota-widget';
  var TAB_KIND = 'aispg-quota';
  var ENTRY_ID = 'aispg-quota-entry';
  var STYLE_ID = 'dsh-aispg-quota-style';

  var POLL_MIN = 5000;
  var POLL_MAX = 300000;
  var BACKOFF_MAX = 120000;
  var RESET_STALE_MS = 3000;

  function clamp(n, lo, hi) {
    var v = Number(n);
    if (!isFinite(v)) return lo;
    return Math.max(lo, Math.min(hi, v));
  }

  function readResponse(res) {
    if (!res) return Promise.reject(Object.assign(new Error('无响应'), { code: 'NETWORK' }));
    var ct = '';
    try { ct = (res.headers && res.headers.get && res.headers.get('content-type')) || ''; } catch (e) { ct = ''; }
    var isJson = ct.indexOf('json') !== -1;
    if (typeof res.text === 'function') {
      return res.text().then(function (txt) {
        var body = null;
        if (txt) {
          try { body = JSON.parse(txt); } catch (e) { body = null; }
        }
        if (res.ok) {
          if (body && typeof body === 'object') return body;
          if (!isJson && res.status === 200) {
            return { ok: false, error: 'Host 接口返回了非 JSON 响应（可能需要重新加载插件）', code: 'BAD_RESPONSE' };
          }
          return { ok: false, error: 'Host 接口返回了无法解析的响应', code: 'BAD_RESPONSE' };
        }
        if (body && typeof body === 'object' && typeof body.error === 'string') {
          return { ok: false, error: body.error, code: body.code || 'HTTP_' + res.status, data: body.data || null, config: body.config || null };
        }
        if (res.status === 401 || res.status === 403) {
          return { ok: false, error: '需要先登录 DSH 才能读取额度', code: 'DSH_AUTH' };
        }
        return { ok: false, error: 'Host 接口返回 HTTP ' + res.status, code: 'HTTP_' + res.status };
      });
    }
    if (typeof res.json === 'function') {
      return res.json().then(function (body) {
        if (res.ok) return body;
        return { ok: false, error: (body && body.error) || 'Host 接口返回 HTTP ' + res.status, code: (body && body.code) || 'HTTP_' + res.status, data: (body && body.data) || null, config: (body && body.config) || null };
      });
    }
    return Promise.reject(new Error('无法读取 Host 响应'));
  }

  function createFetcher() {
    var base = (typeof window !== 'undefined' && window.location && window.location.origin) || '';
    function request(path, options, signal) {
      var fetchFn = (typeof window !== 'undefined' && window.fetch) || (typeof globalThis !== 'undefined' && globalThis.fetch);
      if (typeof fetchFn !== 'function') return Promise.reject(Object.assign(new Error('当前环境不支持 fetch'), { code: 'NO_FETCH' }));
      var url = base ? base + path : path;
      var opts = {
        method: (options && options.method) || 'GET',
        credentials: 'same-origin',
        headers: Object.assign({ Accept: 'application/json' }, (options && options.headers) || {}),
        cache: 'no-store'
      };
      if (options && options.body !== undefined) opts.body = options.body;
      if (signal) opts.signal = signal;
      return fetchFn(url, opts).then(readResponse, function (err) {
        if (err && err.name === 'AbortError') return Promise.reject(Object.assign(new Error('已取消'), { code: 'ABORTED', aborted: true }));
        return Promise.reject(Object.assign(new Error('无法连接 DSH Host：' + (err && err.message ? err.message : String(err))), { code: 'NETWORK' }));
      });
    }
    return {
      status: function (opts) {
        var force = opts && opts.force;
        return request('/api/aispg-quota/status' + (force ? '?refresh=1' : ''), { method: 'GET' }, opts && opts.signal);
      },
      saveConfig: function (patch, opts) {
        return request('/api/aispg-quota/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(patch)
        }, opts && opts.signal);
      }
    };
  }

  function makeModel(fetcher) {
    var f = fetcher || createFetcher();
    var state = {
      data: null,
      config: null,
      error: '',
      errorCode: '',
      loading: false,
      busy: false,
      showCfg: false,
      showAccounts: false,
      showAllModels: false,
      visible: false
    };
    var listeners = new Set();
    var epoch = 0;
    var timer = null;
    var controller = null;
    var backoffMs = 0;
    var lastFetchAt = 0;
    var lastVisible = null;
    var disposed = false;

    function emit() {
      state = Object.assign({}, state);
      listeners.forEach(function (fn) { try { fn(); } catch (e) {} });
    }
    function patch(p) {
      state = Object.assign({}, state, p);
      listeners.forEach(function (fn) { try { fn(); } catch (e) {} });
    }
    function clearTimer() {
      if (timer !== null) { clearTimeout(timer); timer = null; }
    }
    function abortInFlight() {
      if (controller) {
        try { controller.abort(); } catch (e) {}
        controller = null;
      }
    }
    function baseInterval() {
      var fromCfg = state.config && state.config.pollMs;
      var fromData = state.data && state.data.config && state.data.config.pollMs;
      return clamp(fromCfg || fromData || 15000, POLL_MIN, POLL_MAX);
    }
    function isDomHidden() {
      return typeof document !== 'undefined' ? Boolean(document.hidden) : false;
    }
    function resetDue() {
      var d = state.data;
      if (!d || !Number.isFinite(Number(d.nextResetAt))) return false;
      return Date.now() >= Number(d.nextResetAt) && (Date.now() - lastFetchAt) > RESET_STALE_MS;
    }
    function delayForNext() {
      if (backoffMs > 0) return backoffMs;
      var due = lastFetchAt + baseInterval();
      return Math.max(0, due - Date.now());
    }
    function schedule() {
      clearTimer();
      if (disposed || !state.visible || isDomHidden()) return;
      var wait = delayForNext();
      if (resetDue()) wait = 0;
      timer = setTimeout(function () {
        timer = null;
        if (disposed || !state.visible || isDomHidden()) return;
        var force = resetDue();
        refresh(force);
      }, clamp(wait, 0, POLL_MAX));
      if (typeof timer === 'object' && timer && typeof timer.unref === 'function') timer.unref();
    }

    function refresh(force) {
      if (disposed) return Promise.resolve();
      if (!state.visible || isDomHidden()) return Promise.resolve();
      var myEpoch = ++epoch;
      abortInFlight();
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      controller = ctrl;
      var signal = ctrl ? ctrl.signal : undefined;
      patch({ loading: true });
      return Promise.resolve()
        .then(function () { return f.status({ force: !!force, signal: signal }); })
        .then(function (body) {
          if (myEpoch !== epoch || disposed) return;
          controller = null;
          lastFetchAt = Date.now();
          if (body && body.ok === true) {
            backoffMs = 0;
            var cfg = body.config || (body.data && body.data.config) || state.config;
            patch({
              data: body.data || null,
              config: cfg || state.config,
              error: '',
              errorCode: '',
              loading: false
            });
          } else {
            var stale = body && body.data ? body.data : null;
            var nextBackoff = backoffMs > 0 ? Math.min(BACKOFF_MAX, backoffMs * 2) : baseInterval();
            backoffMs = nextBackoff;
            patch({
              data: stale || state.data,
              config: (body && body.config) || state.config,
              error: (body && body.error) || '额度读取失败',
              errorCode: (body && body.code) || 'ERROR',
              loading: false
            });
          }
          schedule();
        })
        .catch(function (err) {
          if (myEpoch !== epoch || disposed) return;
          controller = null;
          lastFetchAt = Date.now();
          if (err && err.aborted) { patch({ loading: false }); return; }
          var nextBackoff = backoffMs > 0 ? Math.min(BACKOFF_MAX, backoffMs * 2) : baseInterval();
          backoffMs = nextBackoff;
          patch({
            error: (err && err.message) || '额度读取失败',
            errorCode: (err && err.code) || 'ERROR',
            loading: false
          });
          schedule();
        });
    }

    function setVisible(on) {
      on = !!on;
      if (on === lastVisible) return;
      lastVisible = on;
      if (!on) {
        epoch++;
        clearTimer();
        abortInFlight();
        patch({ visible: false, loading: false });
        return;
      }
      patch({ visible: true });
      if (isDomHidden()) return;
      backoffMs = 0;
      refresh(false);
    }

    function handleVisibility() {
      if (disposed) return;
      if (isDomHidden()) {
        epoch++;
        clearTimer();
        abortInFlight();
        patch({ loading: false });
        return;
      }
      if (state.visible) {
        backoffMs = 0;
        refresh(resetDue());
      }
    }

    function saveConfig(input) {
      if (disposed) return Promise.resolve({ ok: false, error: '已卸载' });
      var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      patch({ busy: true });
      return Promise.resolve()
        .then(function () { return f.saveConfig(input, { signal: ctrl ? ctrl.signal : undefined }); })
        .then(function (body) {
          if (disposed) return body;
          if (body && body.ok === true) {
            patch({ busy: false, config: body.config || state.config, showCfg: false });
            if (state.visible && !isDomHidden()) {
              backoffMs = 0;
              refresh(true);
            }
            return body;
          }
          patch({ busy: false });
          return Object.assign({ ok: false, error: (body && body.error) || '保存失败', code: (body && body.code) || 'ERROR' }, body || {});
        })
        .catch(function (err) {
          if (!disposed) patch({ busy: false });
          return { ok: false, error: (err && err.message) || '保存失败', code: (err && err.code) || 'ERROR' };
        });
    }

    function dispose() {
      disposed = true;
      epoch++;
      clearTimer();
      abortInFlight();
      listeners.clear();
    }

    return {
      get: function () { return state; },
      subscribe: function (fn) {
        listeners.add(fn);
        return function () { listeners.delete(fn); };
      },
      refresh: refresh,
      setVisible: setVisible,
      handleVisibility: handleVisibility,
      saveConfig: saveConfig,
      set: function (p) { patch(p); },
      getBackoffMs: function () { return backoffMs; },
      dispose: dispose
    };
  }

  var CSS_TEXT = [
    '.aqp{--aqp-ink:var(--dsw-alias-label-primary,#18233e);--aqp-bg:var(--dsw-alias-bg-base,#ffffff);--aqp-layer:var(--dsw-alias-bg-layer-1,#f7f8fa);--aqp-border:var(--dsw-alias-border-l2,#dde4ed);--aqp-hover:var(--dsw-alias-interactive-bg-hover,#f0f3f8);--aqp-muted:var(--dsw-alias-label-secondary,#65738b);--aqp-accent:var(--dsw-alias-brand-primary,#3859db);--aqp-ok:#12966e;--aqp-low:#b87712;--aqp-zero:#c94444;--aqp-unknown:var(--aqp-muted)}',
    '@media (prefers-color-scheme:dark){.aqp{--aqp-ok:#5ed4b4;--aqp-low:#f1bb65;--aqp-zero:#ff9a9a}}',
    '.aqp *{box-sizing:border-box}',
    '.aqp{min-width:0;min-height:100%;overflow:auto;padding:14px 16px 22px;display:flex;flex-direction:column;gap:12px;color:var(--aqp-ink);background:var(--aqp-bg);font:13px/1.5 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}',
    '.aqp h2,.aqp h3,.aqp p{margin:0}',
    '.aqp h2{font-size:15px;font-weight:650;letter-spacing:.01em}',
    '.aqp h3{font-size:13px;font-weight:640}',
    '.aqp button,.aqp input{font:inherit}',
    '.aqp button{cursor:pointer;color:inherit;background:transparent;border:1px solid var(--aqp-border);border-radius:7px;padding:4px 9px;min-height:28px;white-space:nowrap;font-size:12px;transition:background .12s,border-color .12s}',
    '.aqp button:hover:not(:disabled){background:var(--aqp-hover)}',
    '.aqp button:disabled{opacity:.5;cursor:default}',
    '.aqp button:focus-visible,.aqp input:focus-visible,.aqp summary:focus-visible{outline:2px solid var(--aqp-accent);outline-offset:2px}',
    '.aqp button.primary{background:var(--aqp-accent);border-color:var(--aqp-accent);color:#fff}',
    '.aqp button.primary:hover:not(:disabled){filter:brightness(1.06);background:var(--aqp-accent)}',
    '.aqp .row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}',
    '.aqp .fill{flex:1 1 auto}',
    '.aqp .num{font-variant-numeric:tabular-nums}',
    '.aqp .muted{font-size:11.5px;line-height:1.65;color:var(--aqp-muted)}',
    '.aqp .chip{display:inline-flex;align-items:center;font-size:11px;border-radius:999px;padding:1px 8px;background:var(--aqp-layer);border:1px solid var(--aqp-border);color:var(--aqp-muted)}',
    '.aqp .box{padding:10px 12px;border:1px solid var(--aqp-border);border-radius:10px;background:var(--aqp-bg);display:grid;gap:6px;line-height:1.6}',
    '.aqp .box.error{border-color:var(--aqp-zero)}',
    '.aqp .card{padding:10px 12px;border:1px solid var(--aqp-border);border-radius:10px;background:var(--aqp-bg);display:grid;gap:6px}',
    '.aqp .model{font-size:13px;font-weight:640;overflow-wrap:anywhere}',
    '.aqp .val{font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.aqp .val strong{font-size:16px;font-weight:690}',
    '.aqp .good{color:var(--aqp-ok)}',
    '.aqp .low{color:var(--aqp-low)}',
    '.aqp .zero{color:var(--aqp-zero)}',
    '.aqp .unknown{color:var(--aqp-unknown)}',
    '.aqp .bar{height:6px;overflow:hidden;border-radius:6px;background:var(--aqp-layer)}',
    '.aqp .bar>i{display:block;height:100%;border-radius:6px;background:var(--aqp-ok);transition:width .25s ease}',
    '.aqp .bar>i.low{background:var(--aqp-low)}',
    '.aqp .bar>i.zero{background:var(--aqp-zero)}',
    '.aqp .bar>i.unknown{background:var(--aqp-border)}',
    '.aqp details{border-top:1px solid var(--aqp-border);padding-top:10px}',
    '.aqp summary{cursor:pointer;font-size:12px;font-weight:640;user-select:none}',
    '.aqp .acct{border:1px solid var(--aqp-border);border-radius:8px;padding:8px 10px;display:grid;gap:5px;background:var(--aqp-layer)}',
    '.aqp .email{font-size:12px;font-weight:600;overflow-wrap:anywhere}',
    '.aqp .tags{display:flex;flex-wrap:wrap;gap:4px}',
    '.aqp .tag{font-size:11px;border-radius:6px;padding:1px 7px;border:1px solid var(--aqp-border);background:var(--aqp-bg);font-variant-numeric:tabular-nums;white-space:nowrap}',
    '.aqp .field{display:grid;gap:4px}',
    '.aqp .field>span{font-size:12px;font-weight:600}',
    '.aqp input{width:100%;color:var(--aqp-ink);background:var(--aqp-bg);border:1px solid var(--aqp-border);border-radius:7px;padding:5px 8px;font-variant-numeric:tabular-nums}',
    '.aqp .settings .grid{display:grid;gap:10px}',
    '.aqp-entry{--aqp-ink:var(--dsw-alias-label-primary,#18233e);--aqp-bg:var(--dsw-alias-bg-base,#ffffff);--aqp-layer:var(--dsw-alias-bg-layer-1,#f7f8fa);--aqp-border:var(--dsw-alias-border-l2,#dde4ed);--aqp-hover:var(--dsw-alias-interactive-bg-hover,#f0f3f8);--aqp-muted:var(--dsw-alias-label-secondary,#65738b);--aqp-accent:var(--dsw-alias-brand-primary,#3859db);--aqp-ok:#12966e;--aqp-low:#b87712;--aqp-zero:#c94444;display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;border-radius:8px;padding:6px 8px;min-height:30px;font:12px/1.4 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:var(--aqp-ink);cursor:pointer}',
    '@media (prefers-color-scheme:dark){.aqp-entry{--aqp-ok:#5ed4b4;--aqp-low:#f1bb65;--aqp-zero:#ff9a9a}}',
    '.aqp-entry:hover{background:var(--aqp-hover)}',
    '.aqp-entry:focus-visible{outline:2px solid var(--aqp-accent);outline-offset:2px}',
    '.aqp-entry .dot{width:7px;height:7px;border-radius:50%;background:var(--aqp-muted);flex:none}',
    '.aqp-entry .dot.live{background:var(--aqp-ok)}',
    '.aqp-entry .dot.warn{background:var(--aqp-low)}',
    '.aqp-entry .dot.bad{background:var(--aqp-zero)}',
    '.aqp-entry .label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.aqp-entry .badge{margin-left:auto;font-size:11px;color:var(--aqp-muted);font-variant-numeric:tabular-nums}',
    '.aqp-entry.collapsed{justify-content:center;padding:6px;width:100%}',
    '.aqp .spin{display:inline-block;width:11px;height:11px;border:2px solid var(--aqp-border);border-top-color:var(--aqp-accent);border-radius:50%;animation:aqp-spin .8s linear infinite;vertical-align:-1px;margin-right:5px}',
    '@keyframes aqp-spin{to{transform:rotate(360deg)}}'
  ].join('\n');

  function levelOf(remaining, capacity) {
    if (capacity === null || capacity === undefined || capacity <= 0) return 'unknown';
    if (remaining === null || remaining === undefined) return 'unknown';
    if (remaining <= 0) return 'zero';
    if (remaining / capacity <= 0.2) return 'low';
    return 'good';
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function clockText(ms) {
    var s = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
    return pad2(Math.floor(s / 3600)) + ':' + pad2(Math.floor(s / 60) % 60) + ':' + pad2(s % 60);
  }

  function fmtNum(n) {
    if (n === null || n === undefined || !isFinite(Number(n))) return '—';
    try { return Number(n).toLocaleString('zh-CN'); } catch (e) { return String(n); }
  }

  function fmtTime(ts) {
    if (!ts || !isFinite(Number(ts))) return '—';
    try {
      return new Date(Number(ts)).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) { return '—'; }
  }

  function fmtDateTime(ts) {
    if (!ts || !isFinite(Number(ts))) return '—';
    try {
      return new Date(Number(ts)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return '—'; }
  }

  function fmtCooldown(until) {
    var left = Number(until) - Date.now();
    if (!(left > 0)) return '';
    var s = Math.ceil(left / 1000);
    if (s < 60) return s + ' 秒';
    if (s < 3600) return Math.ceil(s / 60) + ' 分钟';
    return (s / 3600).toFixed(1) + ' 小时';
  }

  var factory = function (require) {
    var React = require('react');
    var h = React.createElement;

    var QuotaTabBody = null;
    var QuotaBody = null;

    function useModel(model) {
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(model.subscribe, model.get, model.get);
      }
      var pair = React.useState(model.get());
      React.useEffect(function () {
        var off = model.subscribe(function () { pair[1](model.get()); });
        pair[1](model.get());
        return off;
      }, [model]);
      return pair[0];
    }

    function useTick(active) {
      var pair = React.useState(0);
      var setTick = pair[1];
      React.useEffect(function () {
        if (!active) return undefined;
        var id = setInterval(function () { setTick(function (n) { return n + 1; }); }, 1000);
        return function () { clearInterval(id); };
      }, [active]);
      return pair[0];
    }

    function makeComponents(model, ctx, tabs) {
      function renderErrorCard(s, onRetry) {
        if (!s.error) return null;
        var isAuth = s.errorCode === 'AUTH_REQUIRED';
        var hint = isAuth
          ? '请检查 DSH 凭据 AISTUDIO_API_KEY，或确认站点配置（baseURL / 登录态）是否有效。'
          : '';
        return h('div', { className: 'box error', role: 'alert' },
          h('div', { className: 'row' },
            h('strong', null, isAuth ? '需要 AISPG 登录凭据' : '额度刷新失败'),
            h('span', { className: 'fill' }),
            h('button', { type: 'button', disabled: s.loading, onClick: onRetry }, s.loading ? '重试中…' : '重试')
          ),
          h('p', { className: 'muted' }, s.error),
          hint ? h('p', { className: 'muted' }, hint) : null,
          s.data ? h('p', { className: 'muted' }, '当前显示的是上一次成功读取的缓存数据，可能已过期。') : null
        );
      }

      function renderHeader(s, actions) {
        return h('div', { className: 'row' },
          h('h2', null, 'AISPG 每日额度'),
          h('span', { className: 'fill' }),
          actions
        );
      }

      function renderMain(s) {
        var d = s.data;
        var models = Array.isArray(d.models) ? d.models : [];
        var tracked = models.filter(function (m) { return m.tracked; });
        var shown = s.showAllModels ? models : (tracked.length ? tracked : models);
        var nowMs = Date.now();
        var nextReset = Number(d.nextResetAt) || 0;
        var remain = Math.max(0, nextReset - nowMs);

        var actions = h('div', { className: 'row' },
          h('button', { type: 'button', disabled: s.loading, onClick: function () { model.refresh(true); }, title: '立即重新读取 AISPG 用量' },
            s.loading ? h('span', null, h('span', { className: 'spin' }), '刷新中…') : '↻ 刷新'),
          h('button', { type: 'button', disabled: s.busy, onClick: function () { model.set({ showCfg: true }); } }, '设置')
        );

        var meta = h('div', { className: 'row' },
          h('span', { className: 'chip' }, '按可调度账号估算 · 非实时余额'),
          h('span', { className: 'fill' }),
          h('span', { className: 'muted num' }, (s.loading ? '刷新中 · ' : '') + '更新于 ' + fmtTime(d.fetchedAt))
        );

        var clockRow = h('div', { className: 'row' },
          h('span', { className: 'muted' }, '距太平洋时间换日'),
          h('strong', { className: 'num' }, clockText(remain)),
          h('span', { className: 'fill' }),
          h('span', { className: 'muted num' }, '北京时间 ' + fmtDateTime(nextReset))
        );

        var cards = shown.length ? h('div', { style: { display: 'grid', gap: '8px' } }, shown.map(function (m) {
          var cls = levelOf(m.remaining, m.capacity);
          var pct = (m.percent === null || m.percent === undefined) ? 0 : Math.max(0, Math.min(100, Number(m.percent)));
          var parts = [];
          parts.push((Number(m.ready) || 0) + '/' + (Number(d.accountCount) || 0) + ' 号可调度');
          parts.push('今日已用 ' + fmtNum(m.used));
          if (m.cooling) parts.push(m.cooling + ' 号冷却');
          if (m.unknown) parts.push(m.unknown + ' 号缺参考值');
          if (m.exhausted) parts.push(m.exhausted + ' 号达参考值');
          return h('section', { className: 'card', key: m.model },
            h('div', { className: 'row' },
              h('span', { className: 'model' }, m.model),
              h('span', { className: 'fill' }),
              h('span', { className: 'val' },
                '约剩 ', h('strong', { className: cls }, m.remaining === null || m.remaining === undefined ? '—' : fmtNum(m.remaining)),
                m.capacity ? ' / ' + fmtNum(m.capacity) + ' 次' : ''
              )
            ),
            h('div', { className: 'bar' }, h('i', { className: cls, style: { width: pct + '%' } })),
            h('span', { className: 'muted num' }, parts.join(' · ')),
            h('span', { className: 'muted' }, m.source || d.quotaPolicy || '按可调度账号估算')
          );
        })) : h('div', { className: 'box' }, '当前没有可估算的模型，可在设置中调整参考额度。');

        var toggleAll = models.length > tracked.length
          ? h('div', { className: 'row' },
              h('span', { className: 'muted' }, '仅展示 tracked 模型 · 共 ' + models.length + ' 个观测模型'),
              h('span', { className: 'fill' }),
              h('button', { type: 'button', onClick: function () { model.set({ showAllModels: !s.showAllModels }); } },
                s.showAllModels ? '收起非 tracked 模型' : '查看全部模型')
            )
          : null;

        var acctOpen = !!s.showAccounts;
        var accounts = Array.isArray(d.accounts) ? d.accounts : [];
        var details = h('details', { open: acctOpen, onToggle: function (ev) {
          var open = !!(ev && ev.currentTarget && ev.currentTarget.open);
          if (open !== !!model.get().showAccounts) model.set({ showAccounts: open });
        } },
          h('summary', null, '分账号明细 · ' + accounts.length + ' 号 · 今日 ' + fmtNum(d.requestsToday) + ' 次'),
          h('div', { style: { display: 'grid', gap: '6px', marginTop: '8px' } }, accounts.map(function (a, i) {
            var perModel = a.perModel || {};
            var modelChips = tracked.concat(models.filter(function (mm) { return !mm.tracked; })).filter(function (mm, idx, arr) { return arr.findIndex(function (x) { return x.model === mm.model; }) === idx; }).map(function (mm) {
              var r = perModel[mm.model];
              if (!r) return null;
              var text;
              var cls = 'tag';
              if (r.cooling && r.until) {
                var cd = fmtCooldown(r.until);
                text = mm.model.replace(/^gemini-/, '') + ' 冷却' + (cd ? ' ' + cd : '');
                cls += ' low';
              } else if (r.limit && r.remaining !== null && r.remaining !== undefined) {
                text = mm.model.replace(/^gemini-/, '') + ' 余 ' + fmtNum(r.remaining) + ' / ' + fmtNum(r.limit);
                cls += ' ' + levelOf(r.remaining, r.limit);
              } else if (r.limit) {
                text = mm.model.replace(/^gemini-/, '') + ' 已用 ' + fmtNum(r.used) + ' / ' + fmtNum(r.limit);
              } else {
                text = mm.model.replace(/^gemini-/, '') + ' —';
              }
              return h('span', { className: cls, key: mm.model }, text);
            });
            var statusText = a.available ? ('就绪' + (a.route ? ' · ' + a.route : '')) : '不可用';
            return h('div', { className: 'acct', key: a.accountId || a.email || i },
              h('div', { className: 'row' },
                h('span', { className: 'email' }, a.email || a.accountId || '未识别账号'),
                h('span', { className: 'fill' }),
                h('span', { className: 'muted' }, statusText)
              ),
              h('div', { className: 'tags' }, modelChips),
              !a.available ? h('span', { className: 'muted' },
                a.sessionDead ? '会话过期，请在官网重新登录此账号' : (a.error || ('当前不可调度（' + (a.status || 'unknown') + '）'))
              ) : null
            );
          }))
        );

        return h('div', { className: 'aqp' },
          renderHeader(s, actions),
          renderErrorCard(s, function () { model.refresh(true); }),
          meta,
          clockRow,
          cards,
          toggleAll,
          h('p', { className: 'muted' }, '每日估算基于可调度账号与参考限额，并非 Google 实时余额；异常账号或已过期用量不计入余量。'),
          details
        );
      }

      function SettingsView(props) {
        var s = props.s;
        var d = s.data || {};
        var cfg = (d.config || s.config || {});
        var models = Array.isArray(d.models) ? d.models : [];
        var tracked = models.filter(function (m) { return m.tracked; });
        var msgPair = React.useState('');
        var message = msgPair[0];
        var setMessage = msgPair[1];
        var curPoll = Math.round((cfg.pollMs || 15000) / 1000);
        var curQuotas = cfg.quotas || d.quotas || {};

        function submit(ev) {
          ev.preventDefault();
          if (model.get().busy) return;
          var form = ev.currentTarget;
          var poll = Number(form.poll.value);
          if (!isFinite(poll) || poll < 5 || poll > 300) {
            setMessage('自动刷新间隔须为 5–300 秒');
            return;
          }
          var quotas = {};
          var quotaCount = 0;
          var list = tracked.length ? tracked : models;
          for (var i = 0; i < list.length; i++) {
            var m = list[i];
            var input = form['quota-' + m.model];
            if (!input) continue;
            var raw = String(input.value || '').trim();
            if (raw === '') continue;
            var v = Number(raw);
            if (!Number.isSafeInteger(v) || v < 0 || v > 100000000) {
              setMessage(m.model + ' 的参考额度须为 0–100,000,000 的整数');
              return;
            }
            quotas[m.model] = v;
            quotaCount++;
          }
          setMessage('');
          var payload = { pollMs: Math.round(poll) * 1000 };
          if (quotaCount > 0) payload.quotas = quotas;
          model.saveConfig(payload).then(function (res) {
            if (res && res.ok === false) setMessage(res.error || '保存失败');
          });
        }

        var fields = (tracked.length ? tracked : models).map(function (m) {
          return h('label', { className: 'field', key: m.model },
            h('span', null, m.model),
            h('input', {
              type: 'number',
              name: 'quota-' + m.model,
              min: 0,
              max: 100000000,
              step: 1,
              defaultValue: String(curQuotas[m.model] !== undefined ? curQuotas[m.model] : (m.perAccountLimit || '')),
              placeholder: '留空恢复自动'
            })
          );
        });

        return h('div', { className: 'aqp settings' },
          renderHeader(s, h('button', { type: 'button', disabled: s.busy, onClick: function () { model.set({ showCfg: false }); } }, '返回额度')),
          h('form', { onSubmit: submit, style: { display: 'grid', gap: '12px' } },
            h('div', { className: 'grid' },
              h('label', { className: 'field' },
                h('span', null, '自动刷新间隔（秒，5–300）'),
                h('input', { type: 'number', name: 'poll', min: 5, max: 300, step: 1, defaultValue: String(curPoll) })
              ),
              fields
            ),
            h('p', { className: 'muted' }, '参考限额仅用于估算余量，不修改站点策略或 Google 实际限额；留空表示沿用自动参考值。'),
            h('div', { className: 'row' },
              message ? h('span', { className: 'muted fill', role: 'alert' }, message) : h('span', { className: 'fill' }),
              h('button', { type: 'button', disabled: s.busy, onClick: function () { model.set({ showCfg: false }); } }, '取消'),
              h('button', { className: 'primary', type: 'submit', disabled: s.busy }, s.busy ? '保存中…' : '保存设置')
            )
          )
        );
      }

      QuotaBody = function QuotaBody(props) {
        var s = useModel(model);
        var active = !!(s.visible && !(typeof document !== 'undefined' && document.hidden));
        var tick = useTick(active && !s.showCfg);
        void tick;
        if (s.showCfg) return h(SettingsView, { s: s, model: model });
        var d = s.data;
        if (!d || !d.ok) {
          var actions = h('div', { className: 'row' },
            h('button', { type: 'button', disabled: s.loading || !s.visible, onClick: function () { model.refresh(true); } },
              s.loading ? h('span', null, h('span', { className: 'spin' }), '刷新中…') : '↻ 刷新'),
            h('button', { type: 'button', disabled: s.busy || !d, onClick: function () { model.set({ showCfg: true }); } }, '设置')
          );
          return h('div', { className: 'aqp' },
              renderHeader(s, actions),
            renderErrorCard(s, function () { model.refresh(true); }),
            h('div', { className: 'box' },
              h('strong', null, s.loading ? '正在读取 AISPG 额度…' : '暂时无法读取额度'),
              h('p', { className: 'muted' }, s.error || '正在读取可调度账号、当日用量与参考限额…')
            ),
            h('p', { className: 'muted' }, '面板可见时按配置间隔自动刷新（当前 ' + Math.round((((s.config && s.config.pollMs) || 15000)) / 1000) + ' 秒）。')
          );
        }
        return renderMain(s);
      };

      QuotaTabBody = function QuotaTabBody(props) {
        var tabInfo = null;
        try {
          tabInfo = (props && typeof props.useTabInfo === 'function') ? props.useTabInfo() : null;
        } catch (e) { tabInfo = null; }
        var isVisible = tabInfo ? Boolean(tabInfo.tab && tabInfo.tab.visible) : true;

        React.useEffect(function () {
          model.setVisible(isVisible);
        }, [isVisible]);

        React.useEffect(function () {
          return function () { model.setVisible(false); };
        }, []);

        React.useEffect(function () {
          var actions = tabInfo && tabInfo.tab && tabInfo.tab.actions;
          if (!actions || typeof actions.bindCommands !== 'function') return undefined;
          try {
            var dispose = actions.bindCommands({ refresh: function () { model.refresh(true); } });
            return typeof dispose === 'function' ? dispose : undefined;
          } catch (e) {
            return undefined;
          }
        }, [tabInfo && tabInfo.tab && tabInfo.tab.actions]);

        return h(QuotaBody, props || {});
      };

      function SidebarEntry(props) {
        var s = useModel(model);
        var wide = props ? props.wide !== false : true;
        var d = s.data;
        var dotCls = 'dot';
        var badge = '';
        if (s.error) dotCls += ' bad';
        else if (d && d.ok) {
          var tracked = (d.models || []).filter(function (m) { return m.tracked; });
          var minPct = tracked.length ? Math.min.apply(null, tracked.map(function (m) { return m.percent === null ? 0 : Number(m.percent); })) : 100;
          if (minPct <= 0) dotCls += ' bad';
          else if (minPct <= 20) dotCls += ' warn';
          else dotCls += ' live';
          badge = tracked.length ? Math.round(minPct) + '%' : '';
        }
        var label = h('span', { className: 'label' }, 'AISPG 额度');
        return h('button', {
          type: 'button',
          className: 'aqp-entry' + (wide ? '' : ' collapsed'),
          title: '打开 AISPG 额度面板',
          'aria-label': '打开 AISPG 额度面板',
          onClick: function () {
            if (tabs && typeof tabs.openTab === 'function') tabs.openTab(TAB_KIND);
          }
        },
          h('span', { className: dotCls }),
          wide ? label : null,
          wide && badge ? h('span', { className: 'badge' }, badge) : null
        );
      }

      return { QuotaBody: QuotaBody, QuotaTabBody: QuotaTabBody, SidebarEntry: SidebarEntry };
    }

    function apply(ctx) {
      var model = makeModel();
      var components = makeComponents(model, ctx, ctx.sidebarRight);

      ctx.effect(function () {
        if (typeof document === 'undefined') return undefined;
        var old = typeof document.getElementById === 'function' ? document.getElementById(STYLE_ID) : null;
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var mount = document.head || document.documentElement || null;
        if (!mount || typeof document.createElement !== 'function') return undefined;
        var el = document.createElement('style');
        el.id = STYLE_ID;
        el.setAttribute('data-aispg-quota', '1');
        el.textContent = CSS_TEXT;
        mount.appendChild(el);
        return function () {
          if (el.parentNode) el.parentNode.removeChild(el);
        };
      }, 'aispg-quota: style sheet');

      ctx.effect(function () {
        var offTabs = ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          title: function () { return 'AISPG 额度'; },
          guide: [{
            id: TAB_ID,
            order: 60,
            title: function () { return 'AISPG 额度'; },
            description: function () { return '查看 AISPG 每日估算余量与分账号状态'; }
          }]
        });
        return function () { if (typeof offTabs === 'function') offTabs(); };
      }, 'aispg-quota: sidebar right tab type');

      ctx.effect(function () {
        var off = ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, components.QuotaTabBody);
        });
        return function () { if (typeof off === 'function') off(); };
      }, 'aispg-quota: right pane tab body');

      ctx.effect(function () {
        var off = ctx.slots.inject('sidebar.footer.action', function () {
          return ctx.slots.register({ name: 'sidebar.footer.action', id: ENTRY_ID, order: 50 }, components.SidebarEntry);
        });
        return function () { if (typeof off === 'function') off(); };
      }, 'aispg-quota: sidebar footer action');

      ctx.effect(function () {
        if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
        var onVis = function () { model.handleVisibility(); };
        document.addEventListener('visibilitychange', onVis);
        return function () { document.removeEventListener('visibilitychange', onVis); };
      }, 'aispg-quota: visibility listener');

      ctx.effect(function () {
        return function () {
          model.setVisible(false);
          model.dispose();
          if (typeof document !== 'undefined') {
            var el = document.getElementById(STYLE_ID);
            if (el && el.parentNode) el.parentNode.removeChild(el);
          }
        };
      }, 'aispg-quota: model + style cleanup');
    }

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply: apply,
      createQuotaStore: makeModel,
      createQuotaClient: function () { return makeModel(); }
    };
  };

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({ id: MODULE_ID, factory: factory });
  } else if (typeof globalThis !== 'undefined') {
    globalThis.__dshAispgQuotaClientFactory = factory;
  }
})();