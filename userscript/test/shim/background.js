// Per-tab object behind GM_getTab / GM_saveTab. Lives as long as the tab.
const api = globalThis.browser ?? globalThis.chrome;
const tabs = new Map();
api.tabs.onRemoved.addListener((id) => tabs.delete(id));
api.runtime.onMessage.addListener((msg, sender, reply) => {
  const id = sender.tab?.id;
  if (msg.type === 'getTab') reply(tabs.get(id) ?? {});
  if (msg.type === 'saveTab') {
    tabs.set(id, msg.tab);
    reply(true);
  }
  return false;
});
