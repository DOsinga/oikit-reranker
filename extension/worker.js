chrome.action.onClicked.addListener(async tab => {
  if (tab.id == null) return;

  try {
    await chrome.sidePanel.setOptions({ tabId: tab.id, path: 'panel.html', enabled: true });
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch (error) {
    console.error(error);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== 'loading') return;
  chrome.sidePanel.setOptions({ tabId, enabled: false }).catch(console.error);
});
