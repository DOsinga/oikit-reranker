chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setOptions({ enabled: false }).catch(console.error);
});

chrome.action.onClicked.addListener(tab => {
  if (tab.id == null) return;

  chrome.sidePanel.setOptions({ tabId: tab.id, path: 'panel.html', enabled: true }).catch(console.error);
  chrome.sidePanel.open({ tabId: tab.id }).catch(console.error);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') return;
  chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(console.error);
});
