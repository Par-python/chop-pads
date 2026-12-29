// Keyboard command (Alt+Shift+P by default): toggle the pads on the active tab.
browser.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-pads') return;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) browser.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {});
});
