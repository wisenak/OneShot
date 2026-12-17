// OneShot service worker: captures the whole page as one tall vector PDF, or as a PNG.

// Pages longer than this many CSS px are split: a PDF into pages of this height in one file, a PNG into several
// files.
const PART_PX = 10000;
const SETTLE_MS = 1000;    // wait after each viewport change so the page can re-lay out and load lazy images
const MAX_PASSES = 6;

const busyTabs = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The file name without its extension. Characters that cannot be part of a file name on macOS or Windows, and
// control characters, become spaces.
function baseNameFromTitle(title) {
  let name = (title || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (name.length > 150) name = name.slice(0, 150).trim();
  return name || 'OneShot';
}

// Waits until the download is no longer in progress. The change event alone is not enough: a small PNG finished
// between its start and this listener being added, a search right after still said "in progress", and no event
// came after that (test Chrome 158, 2026-12-09; the save hung with the file already on disk). So the state is also
// read every half second.
function waitForDownload(downloadId) {
  return new Promise((resolve) => {
    let finished = false;
    let timer = null;
    const check = async () => {
      const [item] = await chrome.downloads.search({ id: downloadId });
      if (finished || !item || item.state === 'in_progress') return;
      finished = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearInterval(timer);
      resolve(item);
    };
    const onChanged = (delta) => {
      if (delta.id === downloadId && delta.state) check();
    };
    chrome.downloads.onChanged.addListener(onChanged);
    timer = setInterval(check, 500);
    check();
  });
}

// Saving the file.
// chrome.downloads.download({ filename }) is not used: when any extension in the browser listens to
// chrome.downloads.onDeterminingFilename, Chrome drops that filename and the PDF is saved as "download.pdf"
// (seen 2026-11-26 with an extension that names downloads installed; reproduced in a test Chrome).
// A name carried by the download link itself (<a download="...">) is Chrome's own default name, which such a
// listener leaves alone. A link needs a page, so the hidden offscreen document clicks it. The file reaches that
// page through Cache Storage, which both share, so large files never pass through a message.
// A link cannot put the file in a folder: Chrome turns "/" in its name into "_" (test Chrome 158, 2026-12-09).
// Saves run one at a time, so the first link download from this extension is the one just started.
const FILE_CACHE = 'oneshot-files';
const START_TIMEOUT_MS = 30000;
let saveQueue = Promise.resolve();

function saveFile(blob, name) {
  const run = () => saveFileNow(blob, name);
  const result = saveQueue.then(run, run);
  saveQueue = result.catch(() => {});
  return result;
}

function nextLinkDownload() {
  const prefix = 'blob:' + self.location.origin + '/';
  let stop = () => {};
  const started = new Promise((resolve, reject) => {
    const onCreated = (item) => {
      if (!item.url.startsWith(prefix)) return;
      stop();
      resolve(item);
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error('No download started.'));
    }, START_TIMEOUT_MS);
    stop = () => {
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
    };
    chrome.downloads.onCreated.addListener(onCreated);
  });
  started.catch(() => {}); // the caller awaits it later; this only keeps an early timeout from being reported as unhandled
  return { started, stop };
}

async function saveFileNow(blob, name) {
  // Cache Storage accepts only http(s) keys. The key is never fetched; .invalid is a reserved domain that never resolves.
  const key = 'https://oneshot.invalid/file/' + crypto.randomUUID();
  const cache = await caches.open(FILE_CACHE);
  await cache.put(key, new Response(blob, { headers: { 'Content-Type': blob.type } }));
  const watch = nextLinkDownload();
  let link = null;
  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({ type: 'save-link', key, name });
    if (!reply || reply.error) throw new Error('No download started: ' + (reply ? reply.error : 'no reply'));
    link = reply.url;
    const item = await watch.started;
    return await waitForDownload(item.id);
  } finally {
    watch.stop();
    await cache.delete(key).catch(() => {});
    if (link) chrome.runtime.sendMessage({ type: 'save-link-done', url: link }).catch(() => {});
  }
}

// Replaces vh-type lengths in CSS text (a stylesheet, or a style="" attribute) with pixels. Heights and custom
// properties use heightVh, or stay as they are when it is null; every other property uses vh. Also runs inside the
// page (see viewportUnits), so it uses nothing from outside itself.
function freezeUnits(text, vw, vh, heightVh) {
  // vh and friends written as a value: after ":", a space, "(", ",", or an operator. The lookbehind keeps class
  // names such as ".h-100vh" and file names such as "hero-100vh.jpg" untouched.
  const unit = /(?<=[\s:(,*/+])(-?(?:\d+\.?\d*|\.\d+))(svh|lvh|dvh|vh|vb|vmin|vmax)\b/g;
  // One declaration: the property name, then the colon and the value up to ";" or a brace.
  return text.replace(/([-\w]+)(\s*:[^;{}]*)/g, (declaration, property, value) => {
    const base = /^(--|(min-|max-)?(height|block-size)$)/i.test(property) ? heightVh : vh;
    if (base == null) return declaration;
    return property + value.replace(unit, (match, number, name) => {
      const b = name === 'vmin' ? Math.min(vw, base) : name === 'vmax' ? Math.max(vw, base) : base;
      return ((parseFloat(number) * b) / 100).toFixed(3) + 'px';
    });
  });
}

// The window is made taller than the screen while a file is made (see makeFile), and anything sized in vh would
// grow with it. On an ordinary page the page then grows again and the PDF never fits on one page. On an app-like
// page the blank Notion leaves below the text (`padding-bottom: 30vh`) became 3,000 px in a 10,000 px window and
// gave a second, nearly identical PNG (2026-12-10). So, for the length of the capture only, vh-type lengths are
// replaced with pixels: `freeze` can run more than once, each run working on what the one before left, and
// `restore` puts everything back as it was before the first. Stylesheets added later are caught too.
async function viewportUnits(tabId, send) {
  const sheets = [];
  const onEvent = (source, method, params) => {
    if (source.tabId === tabId && method === 'CSS.styleSheetAdded') sheets.push(params.header.styleSheetId);
  };
  chrome.debugger.onEvent.addListener(onEvent);
  try {
    await send('DOM.enable');
    await send('CSS.enable');
    // CSS.enable reports existing sheets as events; wait until they stop arriving.
    let seen = -1;
    for (let i = 0; i < 20 && seen !== sheets.length; i++) {
      seen = sheets.length;
      await sleep(100);
    }
  } catch (error) {
    chrome.debugger.onEvent.removeListener(onEvent);
    throw error;
  }

  const changed = [];
  const freeze = async (vw, vh, heightVh) => {
    for (const id of sheets) {
      try {
        const { text } = await send('CSS.getStyleSheetText', { styleSheetId: id });
        const frozen = freezeUnits(text, vw, vh, heightVh);
        if (frozen !== text) {
          await send('CSS.setStyleSheetText', { styleSheetId: id, text: frozen });
          changed.push({ id, text });
        }
      } catch (_) {
        // A sheet that cannot be read or written is left as it is.
      }
    }
    // Inline style="" attributes are not stylesheets; rewrite them in the page and keep the originals there.
    await send('Runtime.evaluate', {
      expression: `(() => {
        const freezeUnits = ${freezeUnits};
        const saved = window.__oneshotInline || (window.__oneshotInline = []);
        for (const el of document.querySelectorAll('[style]')) {
          const before = el.getAttribute('style');
          const after = freezeUnits(before, ${vw}, ${vh}, ${heightVh});
          if (after !== before) { saved.push([el, before]); el.setAttribute('style', after); }
        }
      })()`,
    });
  };

  // Undoes the runs newest first, so a sheet or attribute changed twice ends as it was before the first run.
  const restore = async () => {
    chrome.debugger.onEvent.removeListener(onEvent);
    for (const { id, text } of changed.reverse()) {
      await send('CSS.setStyleSheetText', { styleSheetId: id, text }).catch(() => {});
    }
    await send('Runtime.evaluate', {
      expression: `(() => {
        for (const [el, style] of (window.__oneshotInline || []).reverse()) el.setAttribute('style', style);
        delete window.__oneshotInline;
      })()`,
    }).catch(() => {});
    await send('CSS.disable').catch(() => {});
    await send('DOM.disable').catch(() => {});
  };

  return { freeze, restore };
}

function pdfPageCount(base64) {
  const matches = atob(base64).match(/\/Type\s*\/Page(?![s\w])/g);
  return matches ? matches.length : 0;
}

// Chrome's print layout can come out a pixel or two taller than the screen layout it was measured from
// (ko.wikipedia.org "PDF", 2026-11-26: +1 px gave two pages, +2 px gave one). So a little room is added
// below the page, and more if the PDF still has a second page.
const SLACK_PX = [4, 32, 256];

// How far the page's main inner box reaches below its bottom edge, in CSS px. 0 when the page itself scrolls, or
// when no box that scrolls covers at least half the window (a code block or a side list does not count).
// The box is kept in the page as window.__oneshotBox for shootBox; null when there is none.
const INNER_BOX_HIDDEN = `(() => {
  window.__oneshotBox = null;
  if (document.documentElement.scrollHeight > innerHeight + 1) return 0;
  let best = null;
  for (const el of document.body ? document.body.getElementsByTagName('*') : []) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) continue;
    const area = el.clientWidth * el.clientHeight;
    if (!best || area > best.area) best = { el, area, hidden: el.scrollHeight - el.clientHeight };
  }
  if (!best || best.area * 2 < innerWidth * innerHeight) return 0;
  window.__oneshotBox = best.el;
  return best.hidden;
})()`;

async function innerBoxHidden(send) {
  const { result } = await send('Runtime.evaluate', { expression: INNER_BOX_HIDDEN, returnByValue: true });
  return Math.max(0, Math.ceil((result && result.value) || 0));
}

// A page up to PART_PX tall becomes one PDF page. A longer one is printed on pages PART_PX tall and Chrome breaks
// the pages itself, between lines of text. A PDF has one paper size for all its pages, so the last page is PART_PX
// tall too, blank below its content.
async function printPdf(send, width, height) {
  const print = async (paperHeight) => (await send('Page.printToPDF', {
    printBackground: true,
    paperWidth: width / 96,
    paperHeight: paperHeight / 96,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    preferCSSPageSize: false,
  })).data;
  let data = null;
  if (height > PART_PX) {
    data = await print(PART_PX);
  } else {
    for (const slack of SLACK_PX) {
      data = await print(height + slack);
      if (pdfPageCount(data) <= 1) break;
    }
  }
  return base64ToBlob(data, 'application/pdf');
}

async function base64ToBlob(base64, type) {
  return (await fetch(`data:${type};base64,${base64}`)).blob();
}

// PNG, modelled on how GoFullPage does it: the sharpness never drops, a file is at most PART_PX
// tall, and each file after the first starts OVERLAP_PX above where the one before ended, so a line cut at the
// bottom of one file is whole at the top of the next. Nothing is searched or compared; the overlap is fixed.
const OVERLAP_PX = 100;
// The files of one tall picture that is drawn from top to bottom, screen by screen, at the screen's sharpness
// (2 on a Retina Mac): PART_PX tall, each starting OVERLAP_PX above the end of the one before. All values are CSS
// px. `draw` puts an area of a screen at a place in the picture, stretched to `dh` if given; drawing past a file's
// edge is cut off. `done(y)` encodes every file that ends at or above y, so at most two are open at a time.
// `finish(height)` encodes the rest, the last one cut to the picture's height.
function pngFiles(width, pixelRatio) {
  const px = (css) => Math.round(css * pixelRatio);
  const step = PART_PX - OVERLAP_PX;
  const open = new Map();
  const files = [];
  let next = 0;
  const encode = async (index, length) => {
    let { canvas } = open.get(index) || { canvas: new OffscreenCanvas(px(width), px(length)) };
    if (canvas.height !== px(length)) {
      const cut = new OffscreenCanvas(px(width), px(length));
      cut.getContext('2d').drawImage(canvas, 0, 0);
      canvas = cut;
    }
    open.delete(index);
    files.push(await canvas.convertToBlob({ type: 'image/png' }));
  };
  return {
    draw(image, sx, sy, sw, sh, dx, dy, dh = sh) {
      if (sw <= 0 || sh <= 0 || dh <= 0) return;
      for (let index = next; index * step < dy + dh; index++) {
        if (index * step + PART_PX <= dy) continue;
        if (!open.has(index)) open.set(index, new OffscreenCanvas(px(width), px(PART_PX)).getContext('2d'));
        open.get(index).drawImage(image, px(sx), px(sy), px(sw), px(sh), px(dx), px(dy - index * step), px(sw), px(dh));
      }
    },
    async done(y) {
      while (next * step + PART_PX <= y) await encode(next++, PART_PX);
    },
    async finish(height) {
      const count = 1 + Math.max(0, Math.ceil((height - PART_PX) / step));
      for (; next < count; next++) await encode(next, Math.min(PART_PX, height - next * step));
      return files;
    },
  };
}

async function shootScreen(send) {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  return createImageBitmap(await base64ToBlob(data, 'image/png'));
}

// Both kinds of page are shot the way open-source screenshot extensions do it: the window keeps its real size, the
// page is scrolled down one screen at a time, and each screen is shot
// as it is shown, with no `clip`, so on screen the page only moves down. Before (2026-12-09 to 12-11) files were shot
// in strips with `clip`, and Chrome showed every strip on screen and then went back: the screen jumped up and down.
// Scroll bars are hidden with Chrome's own switch, which keeps the page width; OpenScreenShot's style for this gave a
// Mac-style page a 16 px bar gutter (test Chrome 158, 2026-12-11: width 1,280 to 1,264).
const SCREEN_MS = 100;  // wait after each scroll so the screen is drawn before it is shot

// Hides every fixed or sticky element; with `overBox`, only fixed ones over the inner box that do not hold it.
const hidePinned = (overBox) => `(() => {
  const box = ${overBox} ? window.__oneshotBox : null;
  const b = box && box.getBoundingClientRect();
  const hidden = window.__oneshotPinned = [];
  for (const el of document.querySelectorAll('*')) {
    const position = getComputedStyle(el).position;
    if (position !== 'fixed' && (box || position !== 'sticky')) continue;
    if (box) {
      if (el.contains(box)) continue;
      const r = el.getBoundingClientRect();
      if (r.right <= b.left || r.left >= b.right || r.bottom <= b.top || r.top >= b.bottom) continue;
    }
    hidden.push([el, el.style.getPropertyValue('visibility'), el.style.getPropertyPriority('visibility')]);
    el.style.setProperty('visibility', 'hidden', 'important');
  }
})()`;
const SHOW_PINNED = `(() => {
  for (const [el, value, priority] of window.__oneshotPinned || []) {
    if (value) el.style.setProperty('visibility', value, priority);
    else el.style.removeProperty('visibility');
  }
  window.__oneshotPinned = null;
})()`;

// Ordinary pages, after OpenScreenShot (MIT, github.com/PGHQdev/OpenScreenShot, src/background/index.ts and
// src/content/scroll-capture.ts, read 2026-12-11): after the first screen everything fixed or sticky is hidden, so a
// header or a side menu that stays on screen while scrolling appears once, at the top, as on the page itself.
async function shootPage(send, width, view, pixelRatio) {
  const page = async (code) => (await send('Runtime.evaluate', { expression: code, returnByValue: true })).result.value;
  const before = await page('scrollY');
  const files = pngFiles(width, pixelRatio);
  try {
    // Scroll bars first: one that takes room (a Mac with a mouse) would otherwise make the page 15 px narrower
    // when the window goes back to its height, and 15 px wider again when hidden, after the height was read
    // (test Chrome 158, 2026-12-11: the last 1,140 px of "United States" came out empty).
    await send('Emulation.setScrollbarsHidden', { hidden: true });
    // Back to the real window height, at the screen's sharpness. The page keeps its layout: viewport units are
    // frozen (makeFile).
    await send('Emulation.setDeviceMetricsOverride', { width, height: view, deviceScaleFactor: pixelRatio, mobile: false });
    await sleep(SETTLE_MS);
    const height = Math.ceil((await send('Page.getLayoutMetrics')).cssContentSize.height);
    for (let y = 0; y < height; y += view) {
      // Near the end the scroll stops short; the screen then starts at `shown`, above y.
      const shown = await page(`scrollTo({ top: ${y}, behavior: 'instant' }), scrollY`);
      await sleep(SCREEN_MS);
      const screen = await shootScreen(send);
      const bottom = Math.min(height, y + view);
      files.draw(screen, 0, y - shown, width, bottom - y, 0, y);
      screen.close();
      await files.done(bottom);
      if (y === 0) await page(hidePinned(false));
    }
    return await files.finish(height);
  } finally {
    await send('Emulation.setScrollbarsHidden', { hidden: false }).catch(() => {});
    await page(SHOW_PINNED).catch(() => {});
    await page(`scrollTo({ top: ${before}, behavior: 'instant' })`).catch(() => {});
  }
}

// App-like pages (Notion): the page itself does not scroll; its big inner box does (marked by INNER_BOX_HIDDEN).
// After pagesnap (MIT, github.com/limyuquan/pagesnap, src/capture/layout.ts L110-137 and agent/session.ts
// L540-563, read 2026-12-11): the box is scrolled down one screen at a time. The first screen is used from the
// window's top to the box's bottom (the bar above the box, the box, anything beside it); later screens only inside
// the box, so a bar outside the box appears once; the band below the box comes from the last screen. Beside the
// box, below the first screen, each column keeps the colour of the first screen's last row (pagesnap fills runs of
// that row's colours). Sticky elements are put back in their place for the whole capture (pagesnap: `position:
// relative; inset: auto`), so a sticky table header appears where it is, once; after the first screen fixed
// elements over the box are hidden. Notion removes blocks that are off screen, so each part is shot while it is on
// screen. The box's length is read again at every screen: blocks can grow as they come into view. A box that keeps
// growing (an endless feed) stops after MAX_BOX_FILES files. The box goes back to where it was.
const MAX_BOX_FILES = 20;
const UNSTICK = `(() => {
  const changed = window.__oneshotUnstuck = [];
  for (const el of document.querySelectorAll('*')) {
    if (getComputedStyle(el).position !== 'sticky') continue;
    changed.push([el, ['position', 'inset'].map((name) =>
      [name, el.style.getPropertyValue(name), el.style.getPropertyPriority(name)])]);
    el.style.setProperty('position', 'relative', 'important');
    el.style.setProperty('inset', 'auto', 'important');
  }
})()`;
const RESTICK = `(() => {
  for (const [el, styles] of window.__oneshotUnstuck || []) {
    for (const [name, value, priority] of styles) {
      if (value) el.style.setProperty(name, value, priority);
      else el.style.removeProperty(name);
    }
  }
  window.__oneshotUnstuck = null;
})()`;

async function shootBox(send, width, pixelRatio) {
  const px = (css) => Math.round(css * pixelRatio);
  const page = async (code) => (await send('Runtime.evaluate', { expression: code, returnByValue: true })).result.value;
  const box = (code) => page(`(() => { const box = window.__oneshotBox; ${code} })()`);
  const before = await box('return box.scrollTop;');
  const files = pngFiles(width, pixelRatio);
  const most = MAX_BOX_FILES * (PART_PX - OVERLAP_PX) + OVERLAP_PX;
  let start = null;  // the box's top in the picture
  let edge = null;   // the first screen's last row of the box
  let drawn = 0;     // the picture is drawn down to here
  try {
    // Chrome's switch hides only the window's scroll bars; the box's own is hidden with the standard CSS property,
    // before the box is measured (test Chrome 158 with scroll bars that take room, 2026-12-11: the box's bar and
    // its track were in every file).
    await send('Emulation.setScrollbarsHidden', { hidden: true });
    await box(`window.__oneshotBoxBar = [box.style.getPropertyValue('scrollbar-width'), box.style.getPropertyPriority('scrollbar-width')];
      box.style.setProperty('scrollbar-width', 'none', 'important');`);
    await page(UNSTICK);
    for (let target = 0, last = -1; ; ) {
      await box(`box.scrollTop = ${target};`);
      await sleep(SCREEN_MS);
      const [top, total, x, y, w, h] = (await box(`const r = box.getBoundingClientRect();
        return [box.scrollTop, box.scrollHeight, r.left + box.clientLeft, r.top + box.clientTop, box.clientWidth, box.clientHeight];`)).map(Math.round);
      const screen = await shootScreen(send);
      // Every screen is measured: the window can get shorter while the box is shot (test Chrome 158, 2026-12-11:
      // 713 to 657 px once debugging started), and the box with it.
      const shown = Math.round(screen.height / pixelRatio);
      const bottom = Math.min(y + h, shown);
      if (start === null) {
        start = y;
        drawn = bottom;
        files.draw(screen, 0, 0, width, bottom, 0, 0);
        edge = await createImageBitmap(screen, 0, px(bottom - 1), px(width), px(1));
      } else {
        // Row r of this screen, inside the box, is at start + top + (r - y) in the picture.
        const to = start + top + (bottom - y);
        const from = Math.max(drawn, start + top);
        files.draw(screen, x, from - start - top + y, w, to - from, x, from);
        files.draw(edge, 0, 0, x, 1, 0, from, to - from);
        files.draw(edge, x + w, 0, width - x - w, 1, x + w, from, to - from);
        drawn = Math.max(drawn, to);
      }
      if (top + h >= total - 1 || top <= last || drawn >= most) {
        files.draw(screen, 0, bottom, width, shown - bottom, 0, drawn);
        screen.close();
        return await files.finish(drawn + Math.max(0, shown - bottom));
      }
      screen.close();
      await files.done(drawn);
      if (last < 0) await page(hidePinned(true));
      last = top;
      target = top + (bottom - y);
    }
  } finally {
    if (edge) edge.close();
    await send('Emulation.setScrollbarsHidden', { hidden: false }).catch(() => {});
    await page(SHOW_PINNED).catch(() => {});
    await page(RESTICK).catch(() => {});
    await box(`const [value, priority] = window.__oneshotBoxBar || [];
      if (value) box.style.setProperty('scrollbar-width', value, priority);
      else box.style.removeProperty('scrollbar-width');
      window.__oneshotBoxBar = null;`).catch(() => {});
    if (before !== null) await box(`box.scrollTop = ${before};`).catch(() => {});
  }
}

// Prepares the page the same way for both formats, then prints the PDF or shoots the PNG.
// Returns the page title and the files as Blobs: one PDF, or one PNG per part of the page.
async function makeFile(tabId, format) {
  const target = { tabId };
  const send = (method, params) => chrome.debugger.sendCommand(target, method, params);
  const read = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  await chrome.debugger.attach(target, '1.3');
  let units = null;
  try {
    const title = await read('document.title');
    // The screen's sharpness, read before the window is overridden below (2 on a Retina Mac).
    const pixelRatio = Number(await read('devicePixelRatio')) || 1;

    await send('Emulation.setEmulatedMedia', { media: 'screen' });
    const metrics = await send('Page.getLayoutMetrics');
    const width = Math.round(metrics.cssLayoutViewport.clientWidth);
    const windowHeight = metrics.cssLayoutViewport.clientHeight;
    // App-like pages (Notion, 2026-12-08): the page itself is held at the window height and a big box inside it
    // scrolls, so the page height alone covers only what is visible. Grow the window until that box shows all of
    // its content (a PNG is shot without this; see shootBox). Before that, every vh-type length except heights is
    // frozen at the real window height, so spacing keeps its size on screen; heights are left to follow the window,
    // or the page could not grow (Notion: `height: 100vh`), and are frozen at the grown height afterwards.
    // On ordinary pages nothing is hidden, nothing grows, and everything ends frozen at the real window height.
    units = await viewportUnits(tabId, send);
    await units.freeze(width, windowHeight, null);
    let unitHeight = windowHeight;
    let hidden = await innerBoxHidden(send);
    // An app-like page's PNG is shot in the real window, its box scrolled screen by screen (shootBox).
    if (format === 'png' && hidden > 0) return { title, files: await shootBox(send, width, pixelRatio) };
    // Everything else is stretched at sharpness 1: a PDF is vector, and an ordinary page's PNG is shot after the
    // window goes back to its real height (see shootPage).
    for (let pass = 0; hidden > 0 && pass < MAX_PASSES; pass++) {
      unitHeight += hidden;
      await send('Emulation.setDeviceMetricsOverride', { width, height: unitHeight, deviceScaleFactor: 1, mobile: false });
      await sleep(SETTLE_MS);
      hidden = await innerBoxHidden(send);
    }
    await units.freeze(width, windowHeight, unitHeight);
    let height = Math.ceil((await send('Page.getLayoutMetrics')).cssContentSize.height);

    // Make the viewport as tall as the page, repeating until the height stops changing.
    // Without this, footers spill onto a second PDF page, and lazy-loaded images stay empty.
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(SETTLE_MS);
      const next = Math.ceil((await send('Page.getLayoutMetrics')).cssContentSize.height);
      if (next === height) break;
      height = next;
    }

    if (format === 'pdf') return { title, files: [await printPdf(send, width, height)] };
    return { title, files: await shootPage(send, width, windowHeight, pixelRatio) };
  } finally {
    if (units) await units.restore().catch(() => {});
    await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
    await send('Emulation.setEmulatedMedia', { media: '' }).catch(() => {});
    await chrome.debugger.detach(target).catch(() => {});
  }
}

function friendlyError(error) {
  const text = String((error && error.message) || error || '');
  if (/cannot access|cannot attach|not allowed|chrome-extension:|chrome:\/\//i.test(text)) {
    return { code: 'blocked', message: 'Chrome doesn’t allow saving this page.' };
  }
  if (/another debugger|already attached/i.test(text)) {
    return { code: 'busy', message: 'Close Developer Tools on this page and try again.' };
  }
  if (/printing failed/i.test(text)) {
    return { code: 'print', message: 'The page is too large to save as a PDF.' };
  }
  if (/capture screenshot|createImageBitmap|convertToBlob|OffscreenCanvas/i.test(text)) {
    return { code: 'image', message: 'The page is too large to save as a PNG.' };
  }
  if (/no download started/i.test(text)) {
    return { code: 'download', message: 'Chrome couldn’t save the file.' };
  }
  return { code: 'other', message: 'Something went wrong while saving.' };
}

// File names: the page title, and for a PNG in parts " - 1 of 3" and so on.
// No folder: the parts go straight into the download folder.
function fileNames(title, format, count) {
  const base = baseNameFromTitle(title);
  if (count === 1) return [`${base}.${format}`];
  return Array.from({ length: count }, (_, i) => `${base} - ${i + 1} of ${count}.${format}`);
}

async function capture(tabId, format) {
  if (busyTabs.has(tabId)) return { ok: false, busy: true, format };
  busyTabs.add(tabId);
  let result;
  try {
    let made;
    try {
      made = await makeFile(tabId, format);
    } catch (error) {
      result = { ok: false, format, ...friendlyError(error), detail: String((error && error.message) || error) };
      return result;
    }
    const names = fileNames(made.title, format, made.files.length);
    for (let i = 0; i < made.files.length; i++) {
      const item = await saveFile(made.files[i], names[i]);
      if (!item || item.state !== 'complete') {
        const canceled = item && item.error === 'USER_CANCELED';
        result = canceled
          ? { ok: false, format, canceled: true }
          : { ok: false, format, code: 'download', message: 'Chrome couldn’t save the file.', detail: item && item.error };
        return result;
      }
    }
    result = { ok: true, format };
    return result;
  } catch (error) {
    result = { ok: false, format, ...friendlyError(error), detail: String((error && error.message) || error) };
    return result;
  } finally {
    busyTabs.delete(tabId);
    // Tell a popup that was reopened during the save. No listener is not an error.
    chrome.runtime.sendMessage({ type: 'done', tabId, result }).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'capture') {
    capture(msg.tabId, msg.format === 'png' ? 'png' : 'pdf').then(sendResponse);
    return true;
  }
  if (msg.type === 'status') {
    sendResponse({ busy: busyTabs.has(msg.tabId) });
    return false;
  }
  if (msg.type === 'theme') {
    chrome.action.setIcon({ path: msg.dark ? TOOLBAR_ICON.dark : TOOLBAR_ICON.light });
    return false;
  }
  return false;
});

// Toolbar icon: black on a light toolbar, light grey on a dark one.
// Chrome has no manifest setting for this, and a service worker cannot read the colour scheme,
// so the hidden offscreen document watches prefers-color-scheme and reports it here.
// The icon set with setIcon stays until Chrome restarts or the extension reloads; both start
// this service worker again, which opens the offscreen document again, which reports again.
const TOOLBAR_ICON = {
  light: { 16: 'icons/icon16.png', 32: 'icons/icon32.png' },
  dark: { 16: 'icons/icon16-dark.png', 32: 'icons/icon32-dark.png' },
};

// The hidden offscreen document (offscreen.html) does the two jobs a service worker cannot: the toolbar
// icon above and the download link in "Saving the file". An extension may have only one, so they share it.
const OFFSCREEN = {
  url: 'offscreen.html',
  reasons: ['MATCH_MEDIA', 'BLOBS'],
  justification: 'Switch the toolbar icon between its light and dark versions, and save the file under the page title.',
};

let offscreenOpening = null;

// Checking and creating happen inside one shared promise, so two callers never both try to create it.
function ensureOffscreen() {
  offscreenOpening ??= (async () => {
    const open = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!open.length) await chrome.offscreen.createDocument(OFFSCREEN);
  })().finally(() => {
    offscreenOpening = null;
  });
  return offscreenOpening;
}

const openOffscreenAtStart = () => ensureOffscreen().catch((e) => console.warn('OneShot: offscreen document', e));
chrome.runtime.onStartup.addListener(openOffscreenAtStart);
chrome.runtime.onInstalled.addListener(openOffscreenAtStart);
openOffscreenAtStart();
