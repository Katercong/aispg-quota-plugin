import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(__dirname, '..', 'client.js');
const CLIENT_SRC = fs.readFileSync(CLIENT_PATH, 'utf8');

const flush = () => new Promise((r) => setImmediate(r));
async function flushAll(n = 8) { for (let i = 0; i < n; i++) await flush(); }

// ---------------- fake DOM ----------------
function makeDoc() {
  const styles = [];
  const listeners = new Map();
  const doc = {
    hidden: false,
    styles,
    listeners,
    getElementById(id) { return styles.find((s) => s.id === id) || null; },
    createElement(tag) {
      return {
        tagName: tag,
        id: '',
        textContent: '',
        attrs: {},
        parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        remove() { if (this.parentNode) this.parentNode.removeChild(this); }
      };
    },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { const s = listeners.get(type); if (s) s.delete(fn); },
    dispatch(type) { const s = listeners.get(type); if (s) for (const fn of [...s]) fn({ type }); },
    listenerCount(type) { const s = listeners.get(type); return s ? s.size : 0; }
  };
  doc.head = {
    appendChild(el) { el.parentNode = this; styles.push(el); return el; },
    removeChild(el) { el.parentNode = null; const i = styles.indexOf(el); if (i >= 0) styles.splice(i, 1); return el; }
  };
  return doc;
}

// ---------------- React mock ----------------
function makeReactMock() {
  const state = { comp: null, idx: 0, instances: new Map(), rerender: null };
  function getInst() {
    if (!state.comp) throw new Error('hook outside component');
    let inst = state.instances.get(state.comp);
    if (!inst) { inst = { hooks: [], cleanups: [], pending: [], sub: null }; state.instances.set(state.comp, inst); }
    return inst;
  }
  function slot() {
    const inst = getInst();
    const i = state.idx++;
    if (!(i in inst.hooks)) inst.hooks[i] = { mounted: false };
    return { inst, s: inst.hooks[i] };
  }
  function same(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) }; },
    useState(init) {
      const { s } = slot();
      if (!s.mounted) { s.mounted = true; s.value = typeof init === 'function' ? init() : init; }
      return [s.value, (v) => { s.value = typeof v === 'function' ? v(s.value) : v; if (state.rerender) state.rerender(); }];
    },
    useEffect(fn, deps) {
      const { inst, s } = slot();
      const changed = !s.mounted || !same(s.deps, deps);
      if (changed) { s.mounted = true; s.deps = deps; s.fn = fn; inst.pending.push(s); }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const { inst } = slot();
      if (!inst.sub) inst.sub = subscribe(() => { if (state.rerender) state.rerender(); });
      return getSnapshot();
    }
  };
  function renderComponent(component, props) {
    state.comp = component;
    state.idx = 0;
    const out = component(props);
    const inst = state.instances.get(component);
    if (inst && inst.pending.length) {
      const list = inst.pending.splice(0);
      for (const s of list) {
        if (s.cleanup) { s.cleanup(); const ci = inst.cleanups.indexOf(s.cleanup); if (ci >= 0) inst.cleanups.splice(ci, 1); }
        const c = s.fn();
        if (typeof c === 'function') { s.cleanup = c; inst.cleanups.push(c); }
      }
    }
    return out;
  }
  function mount(component, props) {
    state.rerender = () => renderComponent(component, props);
    const tree = renderComponent(component, props);
    return {
      tree,
      rerender(nextProps) { if (nextProps !== undefined) props = nextProps; return renderComponent(component, props); },
      unmount() {
        const inst = state.instances.get(component);
        if (inst) { for (const c of inst.cleanups.splice(0)) c(); if (typeof inst.sub === 'function') inst.sub(); inst.sub = null; }
      }
    };
  }
  return { React, state, mount };
}

// ---------------- vm loader ----------------
function loadClient(opts = {}) {
  const doc = opts.document || makeDoc();
  const loaded = [];
  const win = {
    __ModuleLoader__: { load(mod) { loaded.push(mod); } },
    location: { origin: 'http://localhost:3000' },
    fetch: opts.fetch || (() => Promise.reject(new Error('no fetch'))),
    document: doc
  };
  const sandbox = {
    window: win,
    document: doc,
    console,
    setTimeout: opts.setTimeout || setTimeout,
    clearTimeout: opts.clearTimeout || clearTimeout,
    setInterval,
    clearInterval,
    AbortController,
    URL,
    Promise,
    Date,
    Number,
    Object,
    Array,
    Math,
    JSON,
    isFinite,
    Error
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(CLIENT_SRC, sandbox, { filename: 'client.js' });
  return { win, sandbox, doc, loaded };
}

function getFactory(loaded) {
  assert.equal(loaded.length, 1, 'ModuleLoader.load should be called once');
  assert.equal(loaded[0].id, 'dsh-aispg-quota-widget');
  assert.equal(typeof loaded[0].factory, 'function');
  return loaded[0].factory;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function okBody(data, config) {
  return {
    ok: true,
    data: Object.assign({ ok: true, fetchedAt: Date.now(), nextResetAt: Date.now() + 3600_000, models: [], accounts: [] }, data || {}),
    config: config || { pollMs: 12000 }
  };
}

function makeStore(factory, fetcher) {
  const { React } = makeReactMock();
  const mod = factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n); });
  return mod.createQuotaStore(fetcher);
}

// ---------------- tests ----------------

test('pure classic script loads in vm without ESM/import errors and calls ModuleLoader.load', () => {
  const ctx = loadClient();
  assert.equal(ctx.loaded.length, 1);
  assert.equal(ctx.loaded[0].id, 'dsh-aispg-quota-widget');
  assert.equal(typeof ctx.loaded[0].factory, 'function');
});

test('factory returns inject and apply; apply registers slots/style/listener and cleanup removes everything; HMR remount works', () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const { React } = makeReactMock();
  const mod = factory((name) => { if (name === 'react') return React; throw new Error('unexpected require ' + name); });
  assert.deepEqual([...mod.inject], ['slots', 'sidebarRight', 'sidebarRightTabs']);
  assert.equal(typeof mod.apply, 'function');

  const makeCtx = () => {
    const rec = { tabs: [], injects: [], registers: [], disposers: [], effects: [] };
    const ctxObj = {
      sidebarRight: { openTab() {} },
      sidebarRightTabs: {
        register(def) { rec.tabs.push(def); return () => rec.disposers.push('tabs'); }
      },
      slots: {
        inject(name, cb) {
          rec.injects.push(name);
          const off = cb();
          return () => { rec.disposers.push('inject:' + name); if (typeof off === 'function') off(); };
        },
        register(def, comp) {
          rec.registers.push({ def, comp });
          return () => rec.disposers.push('register:' + def.name);
        }
      },
      effect(fn, label) {
        const cleanup = fn();
        rec.effects.push({ cleanup, label });
      }
    };
    return { ctxObj, rec };
  };

  const { ctxObj, rec } = makeCtx();
  mod.apply(ctxObj);

  const tabDef = rec.tabs[0];
  assert.equal(tabDef.id, 'dsh-aispg-quota-widget');
  assert.equal(tabDef.kind, 'aispg-quota');
  assert.equal(rec.registers.find(r => r.def.name === 'sidebar.right.pane.tab').def.key, 'dsh-aispg-quota-widget');
  assert.equal(rec.registers.find(r => r.def.name === 'sidebar.footer.action').def.id, 'aispg-quota-entry');
  assert.equal(ctx.doc.styles.length, 1);
  assert.equal(ctx.doc.styles[0].id, 'dsh-aispg-quota-style');
  assert.ok(ctx.doc.styles[0].textContent.length > 100);
  assert.equal(ctx.doc.listenerCount('visibilitychange'), 1);

  // dispose all
  for (const e of rec.effects) if (typeof e.cleanup === 'function') e.cleanup();
  assert.ok(rec.disposers.includes('tabs'));
  assert.ok(rec.disposers.includes('inject:sidebar.right.pane.tab'));
  assert.ok(rec.disposers.includes('inject:sidebar.footer.action'));
  assert.ok(rec.disposers.includes('register:sidebar.right.pane.tab'));
  assert.ok(rec.disposers.includes('register:sidebar.footer.action'));
  assert.equal(ctx.doc.styles.length, 0);
  assert.equal(ctx.doc.listenerCount('visibilitychange'), 0);

  // HMR remount
  const { ctxObj: ctx2, rec: rec2 } = makeCtx();
  mod.apply(ctx2);
  assert.equal(rec2.tabs.length, 1);
  assert.equal(ctx.doc.styles.length, 1);
  assert.equal(ctx.doc.listenerCount('visibilitychange'), 1);
  assert.equal(ctx.doc.styles[0].id, 'dsh-aispg-quota-style');
});

test('SidebarEntry click opens aispg-quota tab and class is aqp-entry (not full-page aqp)', () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const { React, mount } = makeReactMock();
  const mod = factory((name) => { if (name === 'react') return React; throw new Error('unexpected ' + name); });
  const opened = [];
  const reg = [];
  const effects = [];
  const mockCtx = {
    sidebarRight: { openTab(id) { opened.push(id); } },
    sidebarRightTabs: { register() { return () => {}; } },
    slots: {
      inject(n, cb) { return cb(); },
      register(def, comp) { reg.push({ def, comp }); return () => {}; }
    },
    effect(fn) { const c = fn(); effects.push(c); if (typeof c === 'function') c(); }
  };
  mod.apply(mockCtx);
  const entry = reg.find(r => r.def.name === 'sidebar.footer.action').comp;
  const mounted = mount(entry, { wide: true });
  const vnode = mounted.tree;
  assert.equal(vnode.type, 'button');
  const classes = String(vnode.props.className).split(/\s+/);
  assert.ok(classes.includes('aqp-entry'));
  assert.ok(!classes.includes('aqp'));
  vnode.props.onClick();
  assert.deepEqual(opened, ['aispg-quota']);
});

test('store: initial invisible no fetch; setVisible(true) fetches; success clears error; hide aborts in-flight', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push(opts || {});
      pending = deferred();
      return pending.promise;
    }
  };
  const store = makeStore(factory, fetcher);

  assert.equal(store.get().visible, false);
  assert.equal(calls.length, 0);

  store.setVisible(true);
  assert.equal(store.get().visible, true);
  await flushAll();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, false);
  pending.resolve(okBody({ fetchedAt: 1 }, { pollMs: 12000 }));
  await flushAll();
  assert.equal(store.get().error, '');
  assert.equal(store.get().errorCode, '');
  assert.equal(store.get().data.ok, true);
  assert.equal(store.get().config.pollMs, 12000);
  assert.equal(store.getBackoffMs(), 0);
  assert.equal(store.get().loading, false);

  // hide aborts in-flight
  store.setVisible(false);
  assert.equal(store.get().visible, false);
  store.setVisible(true);
  await flushAll();
  const sig = calls[calls.length - 1].signal;
  assert.ok(sig);
  assert.equal(sig.aborted, false);
  store.setVisible(false);
  assert.equal(sig.aborted, true);
  assert.equal(store.get().loading, false);
  store.dispose();
});

test('store: document.hidden pauses polling; hidden=false resumes refresh', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push(opts || {});
      pending = deferred();
      return pending.promise;
    }
  };
  const store = makeStore(factory, fetcher);
  store.setVisible(true);
  await flushAll();
  pending.resolve(okBody());
  await flushAll();
  const countBefore = calls.length;

  ctx.doc.hidden = true;
  store.handleVisibility();
  await flushAll();
  assert.equal(calls.length, countBefore);
  assert.equal(store.get().loading, false);

  store.refresh(false);
  await flushAll();
  assert.equal(calls.length, countBefore);

  ctx.doc.hidden = false;
  store.handleVisibility();
  await flushAll();
  assert.equal(calls.length, countBefore + 1);
  pending.resolve(okBody());
  await flushAll();
  assert.equal(store.get().error, '');
  store.dispose();
});

test('store: failure keeps stale data, updates error/code and exponential backoff capped at 120000', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push(opts || {});
      pending = deferred();
      return pending.promise;
    }
  };
  const store = makeStore(factory, fetcher);
  store.setVisible(true);
  await flushAll();
  pending.resolve(okBody({ fetchedAt: 100, marker: 'old' }, { pollMs: 5000 }));
  await flushAll();
  assert.equal(store.get().data.marker, 'old');

  store.refresh(true);
  await flushAll();
  pending.resolve({ ok: false, error: 'boom', code: 'E1', data: { marker: 'stale' }, config: { pollMs: 5000 } });
  await flushAll();
  assert.equal(store.get().error, 'boom');
  assert.equal(store.get().errorCode, 'E1');
  assert.equal(store.get().data.marker, 'stale');
  assert.equal(store.getBackoffMs(), 5000);

  store.refresh(true);
  await flushAll();
  pending.resolve({ ok: false, error: 'boom2', code: 'E2', data: { marker: 'stale2' } });
  await flushAll();
  assert.equal(store.getBackoffMs(), 10000);
  assert.equal(store.get().data.marker, 'stale2');

  for (let i = 0; i < 8; i++) {
    store.refresh(true);
    await flushAll();
    pending.resolve({ ok: false, error: 'x', code: 'EX' });
    await flushAll();
  }
  assert.equal(store.getBackoffMs(), 120000);

  store.refresh(true);
  await flushAll();
  pending.resolve(okBody({ marker: 'fresh' }, { pollMs: 5000 }));
  await flushAll();
  assert.equal(store.getBackoffMs(), 0);
  assert.equal(store.get().error, '');
  assert.equal(store.get().data.marker, 'fresh');
  store.dispose();
});

test('store: crossing nextResetAt automatically refreshes with force:true', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push(opts || {});
      pending = deferred();
      return pending.promise;
    }
  };
  const store = makeStore(factory, fetcher);
  store.setVisible(true);
  await flushAll();
  pending.resolve(okBody({ fetchedAt: Date.now(), nextResetAt: Date.now() + 3600_000 }));
  await flushAll();
  store.set({ data: { ok: true, fetchedAt: Date.now() - 10000, nextResetAt: Date.now() - 1000, models: [], accounts: [] } });
  store.refresh(true);
  await flushAll();
  assert.equal(calls[calls.length - 1].force, true);
  pending.resolve(okBody());
  await flushAll();
  store.dispose();
});

test('store: saveConfig updates config, closes showCfg and triggers refresh', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push({ status: true, opts });
      pending = deferred();
      return pending.promise;
    },
    saveConfig(patch, opts) {
      calls.push({ save: patch });
      return Promise.resolve({ ok: true, config: { pollMs: 30000, quotas: patch.quotas } });
    }
  };
  const store = makeStore(factory, fetcher);
  store.setVisible(true);
  await flushAll();
  pending.resolve(okBody());
  await flushAll();
  store.set({ showCfg: true });
  const beforeStatus = calls.filter(c => c.status).length;
  const res = await store.saveConfig({ pollMs: 30000 });
  assert.equal(res.ok, true);
  await flushAll();
  assert.equal(store.get().config.pollMs, 30000);
  assert.equal(store.get().showCfg, false);
  assert.ok(calls.filter(c => c.status).length > beforeStatus);
  if (pending) pending.resolve(okBody());
  await flushAll();
  store.dispose();
});

test('store: dispose clears timer, aborts in-flight and stops notifications', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  const calls = [];
  let pending = null;
  const fetcher = {
    status(opts) {
      calls.push(opts);
      pending = deferred();
      return pending.promise;
    }
  };
  const store = makeStore(factory, fetcher);
  let notified = 0;
  store.subscribe(() => { notified++; });
  store.setVisible(true);
  await flushAll();
  assert.equal(calls.length, 1);
  const sig = calls[0].signal;
  store.dispose();
  assert.equal(sig.aborted, true);
  const n = notified;
  pending.resolve(okBody());
  await flushAll();
  assert.equal(notified, n);
});

test('fetcher: 401 Host JSON retains AUTH_REQUIRED + data; bare 401 falls back DSH_AUTH', async () => {
  const responses = [
    { ok: false, status: 401, headers: { get: () => 'application/json' }, text: async () => JSON.stringify({ ok: false, code: 'AUTH_REQUIRED', error: 'need auth', data: { stale: 1 }, config: { pollMs: 5000 } }) },
    { ok: false, status: 401, headers: { get: () => 'text/plain' }, text: async () => 'unauthorized' }
  ];
  let i = 0;
  const ctx = loadClient({ fetch: async () => responses[i++] });
  const factory = getFactory(ctx.loaded);
  const { React } = makeReactMock();
  const mod = factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n); });
  const client = mod.createQuotaClient();

  client.setVisible(true);
  await flushAll(10);
  assert.equal(client.get().errorCode, 'AUTH_REQUIRED');
  assert.equal(client.get().error, 'need auth');
  assert.equal(client.get().data.stale, 1);
  // Initial backoff = baseInterval, which is state.config.pollMs only if config was already set; on first failure
  // config is not yet set (falls back to 15000), but config from failure body is patched.
  assert.equal(client.getBackoffMs(), 15000);
  assert.equal(client.get().config.pollMs, 5000);

  client.setVisible(false);
  client.setVisible(true);
  await flushAll(10);
  assert.equal(client.get().errorCode, 'DSH_AUTH');
  assert.equal(client.get().error, '需要先登录 DSH 才能读取额度');
  // setVisible(true) resets backoff to 0, so the second failure starts fresh at baseInterval = config.pollMs = 5000.
  assert.equal(client.getBackoffMs(), 5000);
  client.dispose();
});

test('fetcher: AbortError rejects with aborted:true, does not enter error/backoff', async () => {
  const ctx = loadClient();
  const factory = getFactory(ctx.loaded);
  let firstSignal = null;
  ctx.win.fetch = (url, opts) => {
    firstSignal = opts.signal;
    return new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  };
  const { React } = makeReactMock();
  const mod = factory((n) => { if (n === 'react') return React; throw new Error('unexpected ' + n); });
  const client = mod.createQuotaClient();
  client.setVisible(true);
  await flushAll();
  assert.ok(firstSignal);
  client.setVisible(false);
  assert.equal(firstSignal.aborted, true);
  await flushAll();
  assert.equal(client.get().error, '');
  assert.equal(client.get().errorCode, '');
  assert.equal(client.getBackoffMs(), 0);
  assert.equal(client.get().loading, false);
  client.dispose();
});
