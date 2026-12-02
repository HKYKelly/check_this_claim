const automatic = document.getElementById('automatic');
const notice = document.getElementById('auto-status');
const access = { origins: ['http://*/*', 'https://*/*'] };

async function showAutoSetting() {
  const { autoEnabled } = await chrome.storage.local.get('autoEnabled');
  automatic.checked = autoEnabled === true && await chrome.permissions.contains(access);
  automatic.disabled = false;
}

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
    await showAutoSetting();
  }
});
showAutoSetting();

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
