// Ao clicar no ícone da extensão, abre o painel numa janela pequena,
// já ligado à aba em que você estava.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || tab.id == null) return;
  const url = chrome.runtime.getURL(
    `painel.html?tab=${tab.id}&win=${tab.windowId}`
  );
  await chrome.windows.create({ url, type: 'popup', width: 440, height: 720 });
});
