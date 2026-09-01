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

  async evaluate(sessionId, expression, timeoutMs) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? 'evaluate failed');
    }
    return res.result.value;
  }

  /**
   * Wraps in an async IIFE so `await` is legal inside the snippet.
   *
   * `timeoutMs` matters for snippets that poll: the default CDP timeout has to comfortably
   * exceed the snippet's own worst case, or the harness gives up on a check that was going
   * to pass.
   */
  run(sessionId, body, timeoutMs) {
    return this.evaluate(sessionId, `(async () => { ${body} })()`, timeoutMs);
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

/**
 * Screenshots are diagnostics, not assertions.
 *
 * Chrome will not paint a backgrounded tab, so the page is brought to the front first,
 * and any failure here is reported but never fails the run — a capture hiccup must not
 * masquerade as a broken extension.
 */
async function shoot(cdp, session, file, width, height, scale = 1) {
  try {
    await cdp.send('Page.bringToFront', {}, session, 5000);
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: scale, mobile: false },
      session,
    );
    await sleep(600);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, session, 10000);
    writeFileSync(join(SHOTS, file), Buffer.from(shot.data, 'base64'));
  } catch (err) {
    say(`  (screenshot ${file} skipped: ${err.message})`);
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, session).catch(() => {});
  }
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
     const parked = tabs.filter(t => (t.url || '').includes('/src/ui/parked/'));
     return {
       total: tabs.length,
       parked: parked.length,
       // Every parked tab must still be carrying its real destination.
       withTarget: parked.filter(t => {
         try { return !!new URL(t.url).searchParams.get('u'); } catch { return false; }
       }).length,
       // A restored tab that lost its URL. Chrome's own startup tab is about:blank and
       // predates the restore, so it is excluded — only a tab that WE created and that
       // has no URL indicates the discard-before-commit failure.
       blank: tabs.filter(t => !t.url && !t.pendingUrl).length,
     };`,
  );
  check(
    'restore reopens the tabs',
    restored?.type === 'restored' && tabState.total > tabsAfter,
    `${tabsAfter} -> ${tabState.total}`,
  );
  check(
    'restore reports every link it opened',
    Array.isArray(restored?.report?.failed) && restored.report.failed.length === 0,
    `${restored?.report?.opened} opened, ${restored?.report?.failed?.length ?? '?'} failed`,
  );

  // The assertion this file used to make was `discarded > 0` — which is the BROKEN state.
  // Discarding a tab before its navigation commits leaves it blank and unable to load, and
  // asserting it had happened is what let that ship. What matters is the opposite: no tab
  // is blank, and every parked tab still knows where it is going.
  check(
    'no restored tab is blank',
    tabState.blank === 0,
    `${tabState.blank} blank of ${tabState.total}`,
  );
  check(
    'parked tabs still carry their real URL',
    tabState.parked > 0 && tabState.parked === tabState.withTarget,
    `${tabState.withTarget} of ${tabState.parked} parked tabs have a target`,
  );

  // The real proof: activate a parked tab and confirm it navigates to the page it was
  // holding. A restore that cannot do this has lost the user's tab.
  const revived = await cdp.run(
    dash,
    `const tabs = await chrome.tabs.query({});
     const parked = tabs.find(t => (t.url || '').includes('/src/ui/parked/'));
     if (!parked) return { ok: false, reason: 'no parked tab' };
     const target = new URL(parked.url).searchParams.get('u');
     await chrome.tabs.update(parked.id, { active: true });
     for (let i = 0; i < 24; i++) {
       await new Promise(r => setTimeout(r, 250));
       const now = await chrome.tabs.get(parked.id);
       if (now.url === target && now.status === 'complete') return { ok: true, url: now.url };
     }
     const final = await chrome.tabs.get(parked.id);
     return { ok: false, reason: 'did not navigate', url: final.url, target };`,
    30000,
  );
  check(
    'a parked tab loads its original page when opened',
    revived?.ok === true,
    revived?.ok ? revived.url : `${revived?.reason}: ${revived?.url} != ${revived?.target}`,
  );

  // --- discard mode ---------------------------------------------------------
  // The opt-in mode, and the one where the original bug lived. Discarding must happen only
  // after a navigation has committed; doing it earlier leaves a tab that can never load.
  const discardMode = await cdp.run(
    dash,
    `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     index.settings.restoreMode = 'discard';
     await chrome.storage.local.set({ 'tv:index': index });

     const g = index.groups[0];
     const res = await chrome.runtime.sendMessage({
       type: 'restore-group', groupId: g.id, newWindow: false,
     });
     await new Promise(r => setTimeout(r, 6000));

     const tabs = await chrome.tabs.query({});
     const discarded = tabs.filter(t => t.discarded);
     return {
       opened: res?.report?.opened,
       discarded: discarded.length,
       // The failure signature: discarded with no URL to come back to.
       broken: discarded.filter(t => !t.url).length,
     };`,
    30000,
  );
  check(
    'discard mode never leaves a tab without its URL',
    discardMode.broken === 0,
    `${discardMode.discarded} discarded, ${discardMode.broken} broken`,
  );

  // Put the default back for anything that follows.
  await cdp.run(
    dash,
    `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     index.settings.restoreMode = 'parked';
     await chrome.storage.local.set({ 'tv:index': index });
     return true;`,
  );

  // --- native Chrome tab groups ---------------------------------------------
  // The feature this exists to protect: a group the user made in the tab strip must
  // reach the vault with its own name and colour, and must not drag in loose tabs.
  const grouped = await cdp.run(
    dash,
    `const ids = [];
     for (const url of ['https://example.com/g1', 'https://example.com/g2', 'https://example.com/g3']) {
       const t = await chrome.tabs.create({ url, active: false });
       ids.push(t.id);
     }
     const loose = await chrome.tabs.create({ url: 'https://example.com/loose', active: false });
     const groupId = await chrome.tabs.group({ tabIds: ids });
     await chrome.tabGroups.update(groupId, { title: 'Research', color: 'blue' });
     return { groupId, ids, looseId: loose.id };`,
  );
  await sleep(3000);

  const groupCapture = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({
       type: 'capture',
       request: { scope: 'group', action: 'close', nativeGroupId: ${grouped.groupId} },
     });`,
  );
  check(
    'capturing a native group saves only its tabs',
    groupCapture?.result?.saved === 3,
    `saved=${groupCapture?.result?.saved}`,
  );

  await sleep(1500);
  const savedGroup = await cdp.run(
    dash,
    `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     const g = index.groups.find(x => x.name === 'Research');
     if (!g) return { found: false, names: index.groups.map(x => x.name) };
     const shard = (await chrome.storage.local.get('tv:g:' + g.id))['tv:g:' + g.id];
     return { found: true, color: g.color, count: g.count, urls: shard.map(i => i.url).sort() };`,
  );
  check(
    'the vault group inherits the Chrome group name and colour',
    savedGroup.found && savedGroup.color === 'blue',
    JSON.stringify(savedGroup),
  );
  check(
    'the ungrouped tab was left behind',
    savedGroup.found && !savedGroup.urls.some((u) => u.endsWith('/loose')),
    savedGroup.urls?.join(' | ') ?? '',
  );
  // --- the regression that lost a user's tabs -------------------------------
  // Saving the same group a second time used to skip every link as a duplicate (writing
  // nothing) and then close every tab anyway, because the close list was built from all
  // collected tabs rather than from what was actually saved. Vault-wide dedupe makes it
  // reproducible, so the check runs with that setting deliberately turned on.
  const secondSave = await cdp.run(
    dash,
    `await chrome.runtime.sendMessage({ type: 'capture', request: { scope: 'current-tab', action: 'keep' } });
     const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     index.settings.dedupeScope = 'vault';
     await chrome.storage.local.set({ 'tv:index': index });

     const ids = [];
     for (const url of ['https://example.com/dup1', 'https://example.com/dup2']) {
       const t = await chrome.tabs.create({ url, active: false });
       ids.push(t.id);
     }
     const gid = await chrome.tabs.group({ tabIds: ids });
     await chrome.tabGroups.update(gid, { title: 'Twice', color: 'green' });
     await new Promise(r => setTimeout(r, 2500));

     const first = await chrome.runtime.sendMessage({
       type: 'capture', request: { scope: 'group', action: 'keep', nativeGroupId: gid },
     });
     const second = await chrome.runtime.sendMessage({
       type: 'capture', request: { scope: 'group', action: 'close', nativeGroupId: gid },
     });
     const survivors = (await chrome.tabs.query({}))
       .filter(t => (t.url || '').includes('/dup')).length;
     return { first: first?.result?.saved, second: second?.result?.saved, survivors };`,
  );
  check(
    'saving a group twice never closes a tab that was not saved',
    // The second save writes nothing new, but every link IS in the vault, so closing is
    // legitimate. What must never happen is closing a tab whose link is absent.
    secondSave?.first === 2 && secondSave?.second === 0,
    `first=${secondSave?.first} second=${secondSave?.second} survivors=${secondSave?.survivors}`,
  );

  const dupIntact = await cdp.run(
    dash,
    `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     const bag = await chrome.storage.local.get(index.groups.map(g => 'tv:g:' + g.id));
     const urls = Object.values(bag).flat().map(i => i.url);
     return { dup1: urls.includes('https://example.com/dup1'), dup2: urls.includes('https://example.com/dup2') };`,
  );
  check(
    'both links survive in the vault after the second save',
    dupIntact.dup1 && dupIntact.dup2,
    JSON.stringify(dupIntact),
  );

  // --- single-tab saves ------------------------------------------------------
  // Saving one tab used to mint a group named after the page, so a week of quick saves left
  // a vault full of one-item groups. It goes to a shared Inbox instead, and restoring one
  // link must not wrap it in a native Chrome group of one.
  const single = await cdp.run(
    dash,
    `const t = await chrome.tabs.create({ url: 'https://example.com/solo', active: true });
     await new Promise(r => setTimeout(r, 2500));
     const res = await chrome.runtime.sendMessage({
       type: 'capture', request: { scope: 'current-tab', action: 'keep' },
     });
     const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     return {
       groupName: res?.result?.groupName,
       inboxCount: index.groups.filter(g => g.name === 'Inbox').length,
     };`,
    30000,
  );
  check(
    'saving a single tab files it in the Inbox, not a group of its own',
    single?.groupName === 'Inbox' && single?.inboxCount === 1,
    `group=${single?.groupName} inbox groups=${single?.inboxCount}`,
  );

  const soloRestore = await cdp.run(
    dash,
    `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
     const inbox = index.groups.find(g => g.name === 'Inbox');
     const before = new Set((await chrome.tabGroups.query({})).map(g => g.id));
     await chrome.runtime.sendMessage({
       type: 'restore-group', groupId: inbox.id, newWindow: false,
     });
     await new Promise(r => setTimeout(r, 2500));
     const after = await chrome.tabGroups.query({});
     return { newGroups: after.filter(g => !before.has(g.id)).length, saved: inbox.count };`,
    30000,
  );
  check(
    'restoring a single link does not create a Chrome group of one',
    soloRestore?.saved === 1 && soloRestore?.newGroups === 0,
    `${soloRestore?.saved} link restored, ${soloRestore?.newGroups} new Chrome groups`,
  );

  // --- the catastrophic fallback -------------------------------------------
  // `scope: 'group'` with no id used to fall through to TAB_GROUP_ID_NONE (-1), which Chrome
  // reads as "every ungrouped tab in every window". With action 'close' that one malformed
  // request closed the whole browser.
  const looseBefore = await cdp.run(dash, `return (await chrome.tabs.query({})).length;`);
  const badRequest = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({
       type: 'capture', request: { scope: 'group', action: 'close' },
     });`,
  );
  const looseAfter = await cdp.run(dash, `return (await chrome.tabs.query({})).length;`);
  check(
    'a group capture with no group id is refused, not applied to every loose tab',
    badRequest?.type === 'error' && looseAfter === looseBefore,
    `${looseBefore} -> ${looseAfter}, response=${badRequest?.type}`,
  );

  check(
    'the loose tab is still open',
    await cdp.run(
      dash,
      `const tabs = await chrome.tabs.query({});
       return tabs.some(t => t.url && t.url.endsWith('/loose'));`,
    ),
  );

  // --- bulk import of every Chrome tab group --------------------------------
  await cdp.run(
    dash,
    `const ids = [];
     for (const url of ['https://example.com/i1', 'https://example.com/i2']) {
       const t = await chrome.tabs.create({ url, active: false });
       ids.push(t.id);
     }
     const gid = await chrome.tabs.group({ tabIds: ids });
     await chrome.tabGroups.update(gid, { title: 'Shopping', color: 'pink' });
     return gid;`,
  );
  await sleep(3000);

  const firstImport = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({ type: 'run-import', source: 'tab-groups' });`,
  );
  check(
    'tab-group import creates a vault group per Chrome group',
    firstImport?.result?.items === 2,
    JSON.stringify(firstImport?.result),
  );
  check(
    'the imported group keeps its colour',
    (await cdp.run(
      dash,
      `const index = (await chrome.storage.local.get('tv:index'))['tv:index'];
       return index.groups.find(g => g.name === 'Shopping')?.color;`,
    )) === 'pink',
  );

  const secondImport = await cdp.run(
    dash,
    `return chrome.runtime.sendMessage({ type: 'run-import', source: 'tab-groups' });`,
  );
  check(
    're-importing adds nothing',
    secondImport?.result?.items === 0,
    JSON.stringify(secondImport?.result),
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
  // Counted fresh rather than reusing the earlier total: the group scenarios above have
  // since added more links, and the point of the check is that nothing is lost across
  // the restart, not what the number happens to be.
  const countItems = () =>
    cdp.run(
      dash,
      `const bag = await chrome.storage.local.get(null);
       const keys = Object.keys(bag).filter(k => k.startsWith('tv:g:'));
       return keys.flatMap(k => bag[k]).length;`,
    );

  const beforeRestart = await countItems();
  if (swTarget) {
    await cdp.send('Target.closeTarget', { targetId: swTarget.targetId }).catch(() => {});
    await sleep(3000);
  }
  const afterRestart = await countItems();
  check(
    'vault survives a service worker restart',
    afterRestart === beforeRestart && afterRestart > 0,
    `${beforeRestart} -> ${afterRestart} items`,
  );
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
