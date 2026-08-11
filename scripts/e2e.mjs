/**
 * End-to-end check of the built extension in a real Chrome.
 *
 * Vitest covers the pure logic; this covers the half that only exists in a browser —
 * that tabs really close, that restored tabs really come back unloaded, and that the
 * vault survives the service worker being torn down.
 *
 * Two things about driving Chrome here are worth knowing:
 *
 *  - Chrome 137+ silently ignores `--load-extension`. The supported replacement is the
 *    `Extensions.loadUnpacked` CDP command, unlocked by `--enable-unsafe-extension-debugging`.
 *    Without this you end up inspecting one of Chrome's built-in component extensions
 *    and every check fails for the wrong reason.
 *  - A service worker's own `chrome.runtime.sendMessage` does not reach its own
 *    `onMessage` listener, so every message here is sent from the dashboard page.
 *
 * Usage: npm run build && npm run test:e2e
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'dist');
const SHOTS = join(ROOT, '.e2e');
const PORT = 9333;

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
];

const CHROME = CHROME_CANDIDATES.find((p) => p && existsSync(p));
if (!CHROME) {
  console.error('Could not find Chrome. Set the path in scripts/e2e.mjs.');
  process.exit(1);
}
if (!existsSync(join(EXT, 'manifest.json'))) {
  console.error('dist/manifest.json is missing. Run `npm run build` first.');
  process.exit(1);
}
mkdirSync(SHOTS, { recursive: true });

const TEST_TABS = [
  'https://example.com/',
  'https://example.com/one',
  // Differs from the next one only by a campaign parameter, so dedupe must collapse them.
  'https://example.com/two?utm_source=newsletter',
  'https://example.com/two',
  'https://www.iana.org/help/example-domains',
];

const profile = mkdtempSync(join(tmpdir(), 'tab-vault-e2e-'));
const log = [];
const say = (...a) => {
  const line = a.join(' ');
  log.push(line);
  console.log(line);
};

const chrome = spawn(
  CHROME,
  [
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${PORT}`,
    '--enable-unsafe-extension-debugging',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1400,900',
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.console = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.console.push(`EXCEPTION ${d.exception?.description ?? d.text}`);
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        this.console.push(
          `console.error ${msg.params.args.map((a) => a.description ?? a.value).join(' ')}`,
        );
      }
    });
  }

  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Cdp(ws);
  }

  send(method, params = {}, sessionId, timeoutMs = 25000) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      const done = (fn) => (v) => {
        clearTimeout(timer);
        fn(v);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  async attach(targetId) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    // Runtime.evaluate never settles unless the domain is enabled on the session.
    await this.send('Runtime.enable', {}, sessionId).catch(() => {});
    await this.send('Page.enable', {}, sessionId).catch(() => {});
    return sessionId;
  }

  async evaluate(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? 'evaluate failed');
    }
    return res.result.value;
  }

  /** Wraps in an async IIFE so `await` is legal inside the snippet. */
  run(sessionId, body) {
    return this.evaluate(sessionId, `(async () => { ${body} })()`);
  }

  async findTarget(predicate, tries = 40) {
    for (let i = 0; i < tries; i++) {
      const { targetInfos } = await this.send('Target.getTargets');
      const found = targetInfos.find(predicate);
      if (found) return found;
      await sleep(500);
    }
    return null;
  }

  async waitFor(sessionId, expression, tries = 40) {
    for (let i = 0; i < tries; i++) {
      const ok = await this.evaluate(sessionId, expression).catch(() => false);
      if (ok) return true;
      await sleep(500);
    }
    return false;
  }
}

let failures = 0;
function check(name, ok, detail = '') {
  say(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures++;
}

async function shoot(cdp, session, file, width, height, scale = 1) {
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: scale, mobile: false },
    session,
  );
  await sleep(600);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, session);
  writeFileSync(join(SHOTS, file), Buffer.from(shot.data, 'base64'));
  await cdp.send('Emulation.clearDeviceMetricsOverride', {}, session).catch(() => {});
}

try {
  let version;
  for (let i = 0; i < 60 && !version; i++) {
    version = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      .then((r) => r.json())
      .catch(() => null);
    if (!version) await sleep(500);
  }
  if (!version) throw new Error('Chrome never opened its debugging port');
  say('Chrome:', version.Browser);

  const cdp = await Cdp.connect(version.webSocketDebuggerUrl);
  await cdp.send('Target.setDiscoverTargets', { discover: true });

  const { id: extId } = await cdp.send('Extensions.loadUnpacked', { path: EXT });
  say('Extension id:', extId);

  const swTarget = await cdp.findTarget(
    (t) => t.type === 'service_worker' && t.url.includes(extId),
  );
  check('service worker registers', !!swTarget);

  // onInstalled opens the welcome page by itself; that is also our dashboard handle.
  const welcome = await cdp.findTarget(
    (t) => t.type === 'page' && t.url.includes(extId) && t.url.includes('dashboard'),
  );
  check('first run opens the import screen', !!welcome, welcome?.url ?? 'not opened');
  if (!welcome) throw new Error('no dashboard page');

  const dash = await cdp.attach(welcome.targetId);
  const ready = await cdp.waitFor(
    dash,
    `document.readyState === 'complete' && !!document.querySelector('.side-brand')`,
  );
  const brand = await cdp.evaluate(
    dash,
    `document.querySelector('.side-brand')?.textContent ?? 'MISSING'`,
  );
  check('dashboard renders', ready && brand.includes('Tab Vault'), brand);
  await shoot(cdp, dash, '1-welcome.png', 1280, 800);

  // --- seed real tabs -------------------------------------------------------
  for (const url of TEST_TABS) {
    await cdp.run(dash, `await chrome.tabs.create({ url: ${JSON.stringify(url)}, active: false });`);
  }
  await sleep(4000);
  const tabsBefore = await cdp.run(dash, `return (await chrome.tabs.query({})).length;`);
  say('Open tabs before capture:', tabsBefore);

  // --- capture, closing the tabs -------------------------------------------
  const capture = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({ type: 'capture', request: { scope: 'all-windows', action: 'close' } });`,
  );
  check('capture succeeds', capture?.type === 'capture-result', capture?.error ?? '');
  const result = capture?.result;
  check(
    'dedupe collapses the utm_source duplicate',
    result?.duplicates === 1,
    `saved=${result?.saved} duplicates=${result?.duplicates} filtered=${result?.filtered}`,
  );

  await sleep(2500);
  const tabsAfter = await cdp.run(dash, `return (await chrome.tabs.query({})).length;`);
  check('tabs actually close', tabsAfter < tabsBefore, `${tabsBefore} -> ${tabsAfter}`);
  check(
    'the dashboard survives its own capture',
    await cdp.evaluate(dash, `document.readyState === 'complete'`),
  );

  // --- storage integrity ----------------------------------------------------
  const stored = await cdp.run(
    dash,
    `const bag = await chrome.storage.local.get(null);
     const index = bag['tv:index'];
     const keys = Object.keys(bag).filter(k => k.startsWith('tv:g:'));
     const items = keys.flatMap(k => bag[k]);
     return {
       counted: index.groups.reduce((s, g) => s + g.count, 0),
       stored: items.length,
       urls: items.map(i => i.url).sort(),
     };`,
  );
  check('links written to storage', stored.stored > 0, `${stored.stored} items`);
  check(
    'denormalised count matches the shards',
    stored.counted === stored.stored,
    `count=${stored.counted} shard=${stored.stored}`,
  );
  check(
    'extension pages are not saved as links',
    !stored.urls.some((u) => u.startsWith('chrome-extension://')),
    stored.urls.join(' | '),
  );

  const clickNav = (label) =>
    cdp.evaluate(
      dash,
      `(() => {
         const btn = [...document.querySelectorAll('.side-item')]
           .find(b => b.textContent.trim().startsWith(${JSON.stringify(label)}));
         btn?.click();
         return !!btn;
       })()`,
    );

  check('sidebar navigation works', await clickNav('Groups'));
  await sleep(1000);
  const cards = await cdp.evaluate(dash, `document.querySelectorAll('.card').length`);
  const rows = await cdp.evaluate(dash, `document.querySelectorAll('.item').length`);
  check('group card lists the saved links', cards === 1 && rows === 4, `${cards} card, ${rows} rows`);
  check(
    'restore is visible without hovering',
    await cdp.evaluate(
      dash,
      `(() => {
         const b = document.querySelector('.card-restore');
         return !!b && getComputedStyle(b).opacity === '1';
       })()`,
    ),
  );
  await shoot(cdp, dash, '2-saved.png', 1280, 800);

  // --- search ---------------------------------------------------------------
  const setSearch = (value) =>
    cdp.evaluate(
      dash,
      `(() => {
         const input = document.getElementById('tv-search');
         const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
         setter.call(input, ${JSON.stringify(value)});
         input.dispatchEvent(new Event('input', { bubbles: true }));
       })()`,
    );

  await setSearch('iana');
  await sleep(900);
  const hits = await cdp.evaluate(dash, `document.querySelectorAll('.item').length`);
  check('search finds the seeded link', hits === 1, `${hits} rows`);
  await shoot(cdp, dash, '3-search.png', 1280, 800);
  await setSearch('');
  await sleep(500);

  // --- restore --------------------------------------------------------------
  const groupId = await cdp.run(
    dash,
    `return (await chrome.storage.local.get('tv:index'))['tv:index'].groups[0].id;`,
  );
  const restored = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({ type: 'restore-group', groupId: ${JSON.stringify(groupId)}, newWindow: false });`,
  );
  await sleep(4000);
  const tabState = await cdp.run(
    dash,
    `const tabs = await chrome.tabs.query({});
     return { total: tabs.length, discarded: tabs.filter(t => t.discarded).length };`,
  );
  check(
    'restore reopens the tabs',
    restored?.type === 'restored' && tabState.total > tabsAfter,
    `${tabsAfter} -> ${tabState.total}`,
  );
  check(
    'restored tabs open unloaded (no memory spike)',
    tabState.discarded > 0,
    `${tabState.discarded} of ${tabState.total} discarded`,
  );

  // --- other views ----------------------------------------------------------
  await clickNav('Trash');
  await sleep(800);
  check(
    'trash starts empty',
    await cdp.evaluate(dash, `document.body.innerText.includes('Nothing in the trash')`),
  );
  await clickNav('Settings');
  await sleep(800);
  await shoot(cdp, dash, '4-settings.png', 1280, 900);
  await clickNav('Groups');
  await sleep(600);

  // --- side panel and popup -------------------------------------------------
  for (const [path, selector, file, w, h] of [
    ['src/ui/sidepanel/index.html', '.sp-brand', '5-sidepanel.png', 380, 760],
    ['src/ui/popup/index.html', '.pop-brand', '6-popup.png', 340, 480],
  ]) {
    await cdp.run(dash, `await chrome.tabs.create({ url: chrome.runtime.getURL('${path}') });`);
    const target = await cdp.findTarget((t) => t.type === 'page' && t.url.includes(path));
    const session = await cdp.attach(target.targetId);
    const ok = await cdp.waitFor(
      session,
      `document.readyState === 'complete' && !!document.querySelector('${selector}')`,
    );
    check(`${file.replace(/^\d-|\.png$/g, '')} renders`, ok);
    await shoot(cdp, session, file, w, h, 2);
  }

  // Dark mode, to prove the token set covers both themes.
  await cdp.evaluate(dash, `document.documentElement.setAttribute('data-theme','dark')`);
  await sleep(500);
  await shoot(cdp, dash, '7-dark.png', 1280, 800);
  await cdp.evaluate(dash, `document.documentElement.removeAttribute('data-theme')`);

  // --- the vault survives a service worker restart ---------------------------
  if (swTarget) {
    await cdp.send('Target.closeTarget', { targetId: swTarget.targetId }).catch(() => {});
    await sleep(3000);
  }
  const afterRestart = await cdp.run(
    dash,
    `const bag = await chrome.storage.local.get(null);
     const keys = Object.keys(bag).filter(k => k.startsWith('tv:g:'));
     return keys.flatMap(k => bag[k]).length;`,
  );
  check('vault survives a service worker restart', afterRestart === stored.stored, `${afterRestart} items`);
  check(
    'service worker revives on demand',
    (await cdp.run(dash, `return chrome.runtime.sendMessage({ type: 'tab-count' });`))?.type ===
      'tab-count',
  );

  if (cdp.console.length > 0) say('CONSOLE:', JSON.stringify(cdp.console, null, 1));
  check('no uncaught page errors', cdp.console.length === 0, `${cdp.console.length} logged`);

  say('');
  say(failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`);
  say(`Screenshots in ${SHOTS}`);
} catch (err) {
  say('ERROR:', err.stack ?? String(err));
  failures++;
} finally {
  writeFileSync(join(SHOTS, 'report.txt'), log.join('\n'));
  chrome.kill();
  await sleep(1200);
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    // A locked profile directory in temp is harmless.
  }
  process.exit(failures === 0 ? 0 : 1);
}
