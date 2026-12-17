// OneShot popup. Four states:
// ready, saving, failed, and ready-but-blocked (a page Chrome does not let extensions touch).
// Two buttons, Save as PDF and Save as PNG; each saves at once.
// When the save succeeds the popup closes and Chrome's own download list shows the file.
// Left open, the popup sat under that list and was hard to read.

const $ = (id) => document.getElementById(id);
const views = ['ready', 'saving', 'failed'];

let tabId = null;
let format = 'pdf'; // the format of the last save, which Try Again repeats

function show(view) {
  for (const v of views) $(v).hidden = v !== view;
  // The page title shows before and during the save, not on a failure.
  $('title').hidden = view === 'failed';
}

// Pages an extension cannot attach to. Chrome blocks these; checking up front avoids a failed save.
// OneShot asks for activeTab, not tabs, so Chrome gives the popup the tab's address only on pages the extension
// may act on. No address means a page such as chrome://version (test Chrome 158, 2026-12-08).
function isBlockedUrl(url) {
  if (!url) return true;
  if (/^(chrome|chrome-extension|chrome-untrusted|chrome-search|devtools|edge|about|view-source):/i.test(url)) return true;
  try {
    const u = new URL(url);
    if (u.hostname === 'chromewebstore.google.com') return true;
    if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return true;
  } catch (_) {
    return false;
  }
  return false;
}

function render(result) {
  if (!result) return;
  if (result.ok) {
    window.close();
  } else if (result.canceled || result.busy) {
    show(result.busy ? 'saving' : 'ready');
  } else {
    if (result.format) format = result.format;
    $('failed-title').textContent = format === 'png' ? 'Couldn’t Save PNG' : 'Couldn’t Save PDF';
    $('reason').textContent = result.message || 'Something went wrong while saving.';
    $('reason').title = result.detail || '';
    show('failed');
  }
}

async function save(chosen) {
  format = chosen;
  show('saving');
  const result = await chrome.runtime.sendMessage({ type: 'capture', tabId, format });
  render(result);
}

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;
  $('title').textContent = tab.title || '';

  if (isBlockedUrl(tab.url)) {
    $('save-pdf').disabled = true;
    $('save-png').disabled = true;
    $('blocked').hidden = false;
    show('ready');
    return;
  }

  // The popup may have been closed and reopened while a save was running.
  const status = await chrome.runtime.sendMessage({ type: 'status', tabId });
  show(status && status.busy ? 'saving' : 'ready');
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'done' && msg.tabId === tabId) render(msg.result);
});

$('save-pdf').addEventListener('click', () => save('pdf'));
$('save-png').addEventListener('click', () => save('png'));
$('retry').addEventListener('click', () => save(format));

init();
