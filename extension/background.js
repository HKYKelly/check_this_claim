importScripts('theme.js');

const menuId = 'check-selection';
const streamType = 'application/x-ndjson';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: menuId, title: chrome.runtime.getManifest().name, contexts: ['selection'],
      documentUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
    });
  });
});

const autoScriptId = 'claim-selection';
const webOrigins = ['http://*/*', 'https://*/*'];
const watcherFiles = ['result.js', 'selection.js'];

async function autoEnabled() {
  const { autoEnabled } = await chrome.storage.local.get('autoEnabled');
  return autoEnabled === true && await chrome.permissions.contains({ origins: webOrigins });
}

async function shareContextEnabled() {
  const { shareContext } = await chrome.storage.local.get('shareContext');
  return shareContext !== false;
}

let updating = Promise.resolve();
function syncWatcher() {
  updating = updating.catch(() => {}).then(async () => {
    const enabled = await autoEnabled();
    const [registered] = await chrome.scripting.getRegisteredContentScripts({ ids: [autoScriptId] });
    if (!enabled && !registered) return;
    if (enabled && !registered) {
      await chrome.scripting.registerContentScripts([{
        id: autoScriptId, matches: webOrigins, js: watcherFiles, allFrames: true, runAt: 'document_idle',
      }]);
    } else if (!enabled) {
      await chrome.scripting.unregisterContentScripts({ ids: [autoScriptId] });
    }
    // Registration covers future documents. Apply the setting to open tabs as well.
    const tabs = await chrome.tabs.query(enabled ? { url: webOrigins } : {});
    await Promise.allSettled(tabs.map(tab => enabled
      ? chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: watcherFiles })
      : chrome.tabs.sendMessage(tab.id, { type: 'stop-auto' })));
  });
  return updating;
}
chrome.runtime.onInstalled.addListener(syncWatcher);
chrome.runtime.onStartup.addListener(syncWatcher);
chrome.permissions.onRemoved.addListener(syncWatcher);

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === 'set-auto' && sender.url === chrome.runtime.getURL('help.html')) {
    (async () => {
      await chrome.storage.local.set({ autoEnabled: message.enabled === true });
      await syncWatcher();
      respond({ enabled: await autoEnabled() });
    })().catch(() => respond({ error: true }));
    return true;
  }
  if (message.type === 'prepare-auto' && sender.tab?.active) {
    (async () => respond(await autoEnabled() ? await panelConfig(sender.tab) : null))().catch(() => respond(null));
    return true;
  }
});

async function panelConfig(tab) {
  const [html, css, { level }, shareContext, theme] = await Promise.all([
    readAsset('panel.html'), readAsset('style.css'), chrome.storage.local.get('level'),
    shareContextEnabled(), pageTheme(tab),
  ]);
  return { html, css, theme, level, shareContext };
}

function readSelectionContext() {
  const sel = document.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  let node = range.commonAncestorContainer;
  if (node && node.nodeType !== 1) node = node.parentElement;
  const block = node?.closest?.('article, main, section, p, li, blockquote, div') || node;
  const raw = (block?.innerText || block?.textContent || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  const selected = sel.toString().replace(/\s+/g, ' ').trim();
  if (!selected || raw.length <= 1200) return raw.slice(0, 1200);
  const idx = raw.indexOf(selected);
  if (idx < 0) return raw.slice(0, 1200);
  const start = Math.max(0, idx - 450);
  const end = Math.min(raw.length, idx + selected.length + 450);
  return raw.slice(start, end);
}

async function checkSelection(info, tab) {
  if (info.menuItemId !== menuId || tab?.id == null) return;
  const tabId = tab.id;
  try {
    const [frames, config, snippetFrames] = await Promise.all([
      chrome.scripting.executeScript({ target: { tabId }, files: ['result.js'] }),
      panelConfig(tab),
      chrome.scripting.executeScript({
        target: info.frameId != null ? { tabId, frameIds: [info.frameId] } : { tabId },
        func: readSelectionContext,
      }).catch(() => []),
    ]);
    let context = null;
    if (config.shareContext) {
      const pageUrl = /^https?:\/\//i.test(tab.url || '') ? tab.url : null;
      const pageTitle = typeof tab.title === 'string' && tab.title.trim() ? tab.title.trim().slice(0, 300) : null;
      const surroundingText = snippetFrames?.[0]?.result || null;
      if (pageUrl || pageTitle || surroundingText) context = { pageUrl, pageTitle, surroundingText };
    }
    await chrome.tabs.sendMessage(tabId, {
      type: 'open-panel', claim: (info.selectionText || '').trim(), context, ...config,
    }, { documentId: frames[0].documentId });
    await chrome.action.setBadgeText({ tabId, text: '' });
    await chrome.action.setTitle({ tabId, title: chrome.runtime.getManifest().name });
  } catch {
    await chrome.action.setBadgeText({ tabId, text: '!' }).catch(() => {});
    await chrome.action.setTitle({ tabId, title: '此页无法显示核查浮窗，请点击查看说明。' }).catch(() => {});
  }
}

async function readAsset(file) {
  const response = await fetch(chrome.runtime.getURL(file));
  if (!response.ok) throw Error();
  return response.text();
}

chrome.contextMenus.onClicked.addListener(checkSelection);

async function* events(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.trim()) yield JSON.parse(line);
      }
    }
    if (buffer.trim()) throw Error();
  } finally { reader.releaseLock(); }
}

function serverError(message) {
  return new Error(typeof message === 'string' && /[\u3400-\u9fff]/.test(message) && message.length <= 240
    ? message : '后台未能完成核查，请稍后重试。');
}

function sanitizeOutgoingContext(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pageUrl = typeof raw.pageUrl === 'string' && /^https?:\/\//i.test(raw.pageUrl) ? raw.pageUrl.slice(0, 2048) : null;
  const pageTitle = typeof raw.pageTitle === 'string' && raw.pageTitle.trim() ? raw.pageTitle.trim().slice(0, 300) : null;
  const surroundingText = typeof raw.surroundingText === 'string' && raw.surroundingText.trim()
    ? raw.surroundingText.trim().slice(0, 1500) : null;
  if (!pageUrl && !pageTitle && !surroundingText) return null;
  return { pageUrl, pageTitle, surroundingText };
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'check-claim' || !port.sender?.tab) return;
  const controller = new AbortController();
  let started = false;
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener(async message => {
    if (message.type !== 'check' || started) return;
    started = true;
    const timeout = setTimeout(() => controller.abort(), 620000);
    try {
      if (message.automatic && !await autoEnabled()) throw Error('自动核查已关闭。');
      const { claim, level } = message;
      if (typeof claim !== 'string' || !claim.trim() || claim.length > 4000 ||
          !['light', 'mild', 'heavy'].includes(level)) throw Error('核查参数无效，请重新选择原文。');
      const context = await shareContextEnabled() ? sanitizeOutgoingContext(message.context) : null;
      await chrome.storage.local.set({ level });
      const response = await fetch('http://127.0.0.1:8765/api/check', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: streamType },
        body: JSON.stringify({ claim, level, context }), signal: controller.signal,
      });
      if (!response.ok) throw serverError((await response.json().catch(() => ({}))).error);
      if (!response.headers.get('Content-Type')?.includes(streamType)) throw Error('后台版本过旧，请重启本地后台。');
      for await (const event of events(response)) {
        if (event.type === 'error') throw serverError(event.error);
        port.postMessage(event);
        if (event.type === 'result') return;
      }
      throw Error('后台连接已中断，请重新核查。');
    } catch (error) {
      const message = controller.signal.aborted ? '核查已中断或超时，请重试。'
        : error instanceof TypeError ? '无法连接本地后台，请确认后台已在端口 8765 启动。'
        : serverError(error.message).message;
      try { port.postMessage({ type: 'error', error: message }); } catch { /* 浮窗已关闭。 */ }
    } finally {
      clearTimeout(timeout);
    }
  });
});
