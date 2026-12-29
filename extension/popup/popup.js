const statusEl = document.getElementById('status');
const toggleBtn = document.getElementById('toggle');
let tabId = null;

function show(res) {
  if (!res || !res.videoId) {
    statusEl.textContent = 'Open a YouTube video to start chopping.';
    toggleBtn.hidden = true;
    return;
  }
  statusEl.textContent = res.on
    ? `Pads are on · ${res.chops}/10 chops set for this video.`
    : 'Pads are off on this video.';
  toggleBtn.textContent = res.on ? 'Turn pads off' : 'Turn pads on';
  toggleBtn.hidden = false;
}

(async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;
  try {
    show(await browser.tabs.sendMessage(tabId, { type: 'status' }));
  } catch {
    show(null); // not a YouTube tab (or the page hasn't loaded the script yet)
  }
})();

toggleBtn.addEventListener('click', async () => {
  try {
    show(await browser.tabs.sendMessage(tabId, { type: 'toggle' }));
  } catch {
    show(null);
  }
});
