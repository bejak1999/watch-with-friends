// The GM_* functions the userscript uses, on top of isolated.js.
globalThis.wwfShim = async (script) => {
  let backend;
  if (globalThis.wwfShimBackend) backend = await globalThis.wwfShimBackend();
  else {
    let n = 0;
    const waiting = new Map();
    const changes = [];
    const out = (msg) => document.dispatchEvent(new CustomEvent('gm-shim-out', { detail: JSON.stringify(msg) }));
    const ask = (msg) => new Promise((resolve) => { waiting.set(++n, resolve); out({ id: n, ...msg }); });
    document.addEventListener('gm-shim-in', (e) => {
      const msg = JSON.parse(e.detail);
      if (msg.change) changes.forEach((fn) => fn(msg.change, msg.old, msg.value));
      else { waiting.get(msg.id)?.(msg.result); waiting.delete(msg.id); }
    });
    backend = {
      values: await ask({ type: 'init' }),
      set: (key, value) => out({ type: 'set', key, value }),
      remove: (key) => out({ type: 'remove', key }),
      onChange: (fn) => changes.push(fn),
      getTab: () => ask({ type: 'getTab' }),
      saveTab: (tab) => ask({ type: 'saveTab', tab }),
      page: window,
    };
  }
  const listeners = [];
  const own = new Map();
  backend.onChange((key, old, value) => {
    backend.values[key] = value;
    if (value === undefined) delete backend.values[key];
    const remote = own.get(key) !== value;
    for (const [k, fn] of listeners) if (k === key) fn(key, old, value, remote);
  });
  script({
    GM_getValue: (key, fallback) => (key in backend.values ? backend.values[key] : fallback),
    GM_setValue: (key, value) => { own.set(key, value); backend.values[key] = value; backend.set(key, value); },
    GM_deleteValue: (key) => { delete backend.values[key]; backend.remove(key); },
    GM_listValues: () => Object.keys(backend.values),
    GM_addValueChangeListener: (key, fn) => listeners.push([key, fn]),
    GM_getTab: (cb) => backend.getTab().then(cb),
    GM_saveTab: (tab, cb) => backend.saveTab(tab).then(() => cb?.()),
    GM_registerMenuCommand: () => 0,
    unsafeWindow: backend.page,
  });
};
