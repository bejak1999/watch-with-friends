// Extension side of the stand-in for Tampermonkey: storage and the tab object.
const api = globalThis.browser ?? globalThis.chrome;
const isFirefox = typeof window.wrappedJSObject === 'object'; // getBrowserInfo is not there in content scripts

const ask = (msg) => new Promise((resolve) => api.runtime.sendMessage(msg, resolve));
const readAll = () => new Promise((resolve) => api.storage.local.get(null, (values) => {
  const failed = api.runtime.lastError;
  resolve(failed ? undefined : values);
}));
/** A freshly started Firefox now and then answers the first question with an error instead of the values. */
const loadAll = async () => {
  for (let tries = 0; tries < 50; tries++) {
    const values = await readAll();
    if (values) return values;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the storage does not answer');
};

if (isFirefox) {
  // As with "@sandbox JavaScript": the script runs outside the page, behind Xrays.
  globalThis.wwfShimBackend = async () => {
    const values = await loadAll();
    return {
      values,
      set: (key, value) => api.storage.local.set({ [key]: value }),
      remove: (key) => api.storage.local.remove(key),
      onChange: (fn) => api.storage.onChanged.addListener((changes) => {
        for (const [key, c] of Object.entries(changes)) fn(key, c.oldValue, c.newValue);
      }),
      getTab: () => ask({ type: 'getTab' }),
      saveTab: (tab) => ask({ type: 'saveTab', tab: JSON.parse(JSON.stringify(tab)) }),
      page: window.wrappedJSObject,
    };
  };
} else {
  // Chrome: Tampermonkey puts the script into the page's own world, so relay there.
  const send = (msg) => document.dispatchEvent(new CustomEvent('gm-shim-in', { detail: JSON.stringify(msg) }));
  document.addEventListener('gm-shim-out', async (e) => {
    const { id, type, ...rest } = JSON.parse(e.detail);
    let result = null;
    if (type === 'init') result = await loadAll();
    if (type === 'set') api.storage.local.set({ [rest.key]: rest.value });
    if (type === 'remove') api.storage.local.remove(rest.key);
    if (type === 'getTab' || type === 'saveTab') result = await ask({ type, tab: rest.tab });
    if (id) send({ id, result });
  });
  api.storage.onChanged.addListener((changes) => {
    for (const [key, c] of Object.entries(changes)) send({ change: key, old: c.oldValue, value: c.newValue });
  });
}
