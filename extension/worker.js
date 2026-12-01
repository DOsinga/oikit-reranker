// Chrome's automatic openPanelOnActionClick toggle skips the activeTab grant.
// A normal action click grants access, then lets us open the panel in the gesture.
chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
});
