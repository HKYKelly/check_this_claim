const automatic = document.getElementById('automatic');
const shareContext = document.getElementById('share-context');
const notice = document.getElementById('auto-status');
const access = { origins: ['http://*/*', 'https://*/*'] };

async function showSettings() {
  const { autoEnabled, shareContext: savedShare } = await chrome.storage.local.get(['autoEnabled', 'shareContext']);
  automatic.checked = autoEnabled === true && await chrome.permissions.contains(access);
  automatic.disabled = false;
  shareContext.checked = savedShare !== false;
}

shareContext.addEventListener('change', async () => {
  const enabled = shareContext.checked;
  await chrome.storage.local.set({ shareContext: enabled });
  notice.textContent = enabled ? '已开启网页语境辅助与防自证过滤。' : '已关闭网页语境，仅发送所选文字。';
});

automatic.addEventListener('change', async () => {
  const enabled = automatic.checked;
  automatic.disabled = true;
  try {
    if (enabled && !await chrome.permissions.request(access)) {
      notice.textContent = '未获得网页访问权限，仍可使用右键核查。';
      return;
    }
    const result = await chrome.runtime.sendMessage({ type: 'set-auto', enabled });
    if (result?.enabled !== enabled) throw Error();
    if (!enabled) await chrome.permissions.remove(access);
    notice.textContent = enabled ? '自动核查已开启。' : '自动核查已关闭。';
  } catch {
    notice.textContent = '未能更新设置，请重试。';
  } finally {
    await showSettings();
  }
});
showSettings();

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id == null) return;
  try {
    const theme = await pageTheme(tab);
    for (const [name, value] of Object.entries(theme)) document.documentElement.style.setProperty(name, value);
  } catch { /* Restricted browser pages use the default palette. */ }
  if (await chrome.action.getBadgeText({ tabId: tab.id }) === '!') {
    document.getElementById('restricted').hidden = false;
  }
})();
