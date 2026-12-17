// OneShot's hidden offscreen document (opened by background.js). It does two jobs a service worker cannot.

// 1. Toolbar icon (see background.js, "Toolbar icon").
// A service worker cannot use matchMedia, so this page tells it whether macOS is light or dark,
// once when it opens and again whenever that changes.
//
// The change event alone is not enough: this document is never drawn, and in testing (2026-11-26)
// the event did not fire here although `matches` had changed. So the value is also read every 2 seconds.
// Only a change is reported, so the service worker is not woken for nothing.

const dark = matchMedia('(prefers-color-scheme: dark)');
let reported = null;

function check() {
  if (dark.matches === reported) return;
  reported = dark.matches;
  chrome.runtime.sendMessage({ type: 'theme', dark: reported }).catch(() => {});
}

dark.addEventListener('change', check);
setInterval(check, 2000);
check();

// 2. Saving (see background.js, "Saving the file").
// A service worker cannot make a blob URL or click a link, so the file is saved from here
// through a download link that carries the file name.

async function clickDownloadLink(key, name) {
  const cache = await caches.open('oneshot-files');
  const response = await cache.match(key);
  if (!response) throw new Error('The file was not found in the cache.');
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  return { url };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'save-link') {
    clickDownloadLink(msg.key, msg.name).then(sendResponse, (error) =>
      sendResponse({ error: String((error && error.message) || error) }),
    );
    return true;
  }
  if (msg.type === 'save-link-done') URL.revokeObjectURL(msg.url);
  return false;
});
