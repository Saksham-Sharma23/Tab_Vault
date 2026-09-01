# Tab Vault

A Chrome extension that captures your open tabs into a searchable, organised store and
**closes them**, handing the memory back to your PC.

Bookmarks do not fix tab overload, because bookmarking a tab never closes it — the RAM is
never returned, and a nested folder tree gives you no way to keep a working session
together or find a link again later. Tab Vault treats *save* and *close* as a single
action, and is built so that no link is ever lost in the process.

## What it does

- **Save tabs, three ways.** Every save offers **Close** (frees the memory), **Suspend**
  (unloads the tab but leaves it in the strip), or **Keep**. One of them is your default;
  you can override it per save.
- **Save what you choose.** This window, all windows, just this tab, or only the tabs you
  highlighted in the tab strip.
- **Right-click a tab to file it.** The tab strip's context menu gets a **Tab Vault**
  submenu: save the tab, or its whole group, either closing the tabs or leaving them open.
  Select several tabs first and it saves all of them.
- **Your existing Chrome tab groups.** Import every one of them in a click, keeping each
  group's name and colour, or save individual groups from the live list in the popup and
  side panel. Re-importing never duplicates anything.
- **Groups when you want them, an Inbox when you don't.** Saving several tabs creates a
  named, colour-coded group. Saving *one* tab quietly files it in your **Inbox** instead —
  no more one-item groups named after a page. A Chrome tab group you named keeps its name
  either way.
- **Restore without the spike.** Restored tabs come back *parked* by default: they cost
  almost nothing until you click one, and they survive a browser restart. Reopening a
  40-tab session is close to free.
- **Search.** Instant search over everything saved, from the dashboard, the side panel, or
  the address bar (type `tv` then a space). Supports `tag:reading` and `group:work`.
- **Import what you already have.** Pull in your existing bookmark tree and your currently
  open windows. Folders become groups; nesting is flattened into the group name so nothing
  hides three levels down. Importing twice never duplicates a link.
- **Three surfaces.** A popup for fast capture, a full dashboard for organising, and a side
  panel that stays docked while you browse.
- **Review.** A view that answers the two questions a big vault raises: what have I never
  gone back to, and how much of this is just one site.
- **A 30-day trash.** Deleting a group or a link is always recoverable. Groups can be
  locked against deletion.
- **It never loses a tab.** A tab is closed only once its link is confirmed written to
  disk. Anything unconfirmed stays open and tells you so.
- **Backup.** Export the whole vault to JSON and import it back, with merge / append /
  replace.

## Privacy

The extension makes **no network requests at all** — there are no `host_permissions` in the
manifest and no fetch calls in the codebase. Everything stays in `chrome.storage.local` on
your machine. Favicons come from Chrome's own cache via the `favicon` permission, so no
icon URL is ever stored or requested.

## Install

```bash
npm install
npm run build
```

Then in Chrome: **chrome://extensions** → enable **Developer mode** → **Load unpacked** →
choose the `dist/` folder.

### Working on it

```bash
npm run watch
```

Rebuilds `dist/` every time you save, and typechecks in parallel. Leave it running and reload
the extension at **chrome://extensions** to pick up a build — the reload is the only manual
step.

Type errors are printed but never block the rebuild: a half-finished edit is briefly invalid
by definition, and refusing to rebuild would leave you reloading a stale extension wondering
why nothing changed. The banner says `checking types…` until the check lands, so it never
claims a build is clean before it knows.

| Script | Use it when |
|---|---|
| `npm run watch` | Working on the extension and loading it in Chrome |
| `npm run dev` | Iterating on UI in isolation — Vite's dev server with HMR. Serves from memory, so it does **not** keep `dist/` current |
| `npm run build` | A one-off production build (typecheck + bundle) |

## How to use it

### Start here: get your tabs under control

Open the dashboard (**Alt+Shift+V**) → **Import**. Three sources, each previewed before
anything is written:

| Source | What you get | Closes tabs? |
|---|---|---|
| **Your Chrome tab groups** | One vault group per tab group, keeping its name and colour | No |
| **Existing bookmarks** | One group per folder; nesting flattened into the name | No |
| **Tabs open right now** | One group per window | No |

None of these close anything — they only copy links in, so you can see what you have before
deciding. Importing twice never duplicates a link.

### The everyday loop

**Save a whole window.** Click the toolbar icon → **Save all tabs in this window**, or press
**Alt+Shift+S**. Tabs close, memory comes back, and the links land in a group named
`12 tabs · 3 Feb`. Rename it in the dashboard by clicking the title.

**Save one tab.** **Alt+Shift+D**, or "This tab" in the popup. This goes to your **Inbox**
rather than making a group of one — the same place a right-clicked link goes. When the Inbox
gets full, select links in the dashboard and **Move to…** a real group.

**Save a tab group you already made.** The popup and side panel list your live Chrome tab
groups under *Tab groups open now*; each has a Save button. The vault group keeps the name
and colour, and gives them back when you restore.

**Save some but not all tabs.** Ctrl-click or shift-click tabs in the strip, then **Selected**
in the popup. Or right-click any tab → **Tab Vault** → *Save tab & close*.

**Save a link without opening it.** Right-click any link on a page → *Save this link to Tab
Vault*. It goes to the Inbox.

### Choosing what happens to the tabs

Every save offers three actions, and the picker at the top of the popup remembers your choice
for that session:

- **Close** — the point of the extension. Frees the memory completely.
- **Suspend** — unloads the page but leaves the tab in the strip. Good when you want the tab
  visually present but not costing RAM.
- **Keep** — saves a copy and changes nothing. Good for archiving as you go.

Set the one you want most often in **Settings → Default action**.

### Getting tabs back

Hit **Restore** on any group. By default tabs come back **parked**: the tab is there with its
title and icon, but the page has not loaded. Click it and it loads instantly. A 40-tab restore
costs almost nothing until you actually use a tab, and parked tabs survive a browser restart.

Three modes in **Settings → Restoring**:

| Mode | Address bar | Memory | Survives restart |
|---|---|---|---|
| **Parked** (default) | Extension URL until clicked | Near zero | Yes |
| **Unloaded** | The real URL | Freed after load | Not reliably |
| **Load everything** | The real URL | Full | Yes |

Restoring 2+ links rebuilds the Chrome tab group with its name and colour. A single link just
opens a tab. **New window** restores into a fresh window instead.

Restore never removes anything from the vault — reopening a group as many times as you like is
safe.

### Finding things again

- **`/` or Ctrl+F** in the dashboard jumps to search.
- **Address bar:** type `tv`, space, then your query. Pick a result to open it directly.
- **Filters:** `tag:reading`, `group:work`, or both with plain words alongside.

Search covers titles, URLs, hostnames, tags and group names, with recent items ranked slightly
higher.

### Keeping a big vault usable

Once you have a few hundred links, open **Review**:

- **By age** — buckets everything by how long since you last opened it. The
  *Untouched for 90+ days* pile is usually the answer to "what can I delete".
- **By site** — shows which domains dominate your vault. Often reveals that a third of it is
  one site you never actually revisit.

Other habits that help:

- **Lock** groups that matter (the padlock) so they cannot be deleted.
- **Move** links between groups with the checkboxes and *Move to…*.
- **Colour** groups by clicking the dot — colours carry through to restored Chrome groups.

### If something looks wrong

- **"N tabs left open — their links could not be confirmed saved."** Working as intended:
  Tab Vault refused to close tabs it could not prove it had saved. Try the save again.
- **A group named "Recovered N links".** Startup repair found links that had become
  invisible and put them back. It is locked so you can review it safely.
- **Deleted something by mistake.** **Trash** keeps groups and links for 30 days.
- **Moving to another machine.** **Settings → Export to JSON**, then import it there with
  *merge* (skips links you already have), *append*, or *replace*.

### Privacy in one line

No network code, no host permissions, no analytics. Everything stays in local storage on your
machine, and favicons come from Chrome's own cache.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+Shift+S` | Save all tabs in this window |
| `Alt+Shift+D` | Save the current tab |
| `Alt+Shift+V` | Open the dashboard |
| `Alt+Shift+E` | Open the side panel |
| `/` or `Ctrl+F` | Focus search (in the dashboard) |

Rebind any of them at `chrome://extensions/shortcuts`.

## Right-clicking tabs and groups

Right-clicking a **tab** in the tab strip opens a **Tab Vault** submenu with four items:
save the tab or its group, each either closing the tabs or leaving them open. The label
says exactly what will happen, so these ignore your configured default action.

Chrome does not let extensions add items to a **tab group header's** right-click menu —
there is no `tab_group` context in the API — so a group is saved by right-clicking any tab
inside it, from the live group list in the popup or side panel, or through the bulk import
on the Import screen.

The tab context menu itself needs **Chrome 150 or newer**. On anything older the submenu is
skipped silently and the page and link items keep working.

## Architecture

```
src/
  background/   service worker: capture orchestration, commands, omnibox, context menus
  storage/      versioned schema + migrate(), sharded repo, JSON export/import
  tabs/         tab collection, URL normalisation/dedupe, close/suspend/restore
  ingest/       bookmark tree and open-window importers
  search/       pure ranking over the vault
  ui/           popup, dashboard, side panel (shared components and state hook)
```

Two decisions carry most of the weight:

**Storage is sharded.** A small always-loaded index (`tv:index`) holds settings and group
metadata; each group's links live in their own key (`tv:g:<id>`). A single blob would mean
rewriting the entire vault to toggle one tag. Group counts are denormalised onto the index
so the list renders without loading every shard, and `writeGroupItems()` is the only
function permitted to write a shard — it updates the count in the same call, which is what
stops the two drifting apart.

**Capture writes, verifies, then acts.**

```
collect -> filter -> dedupe -> write -> VERIFY ON DISK -> ONLY THEN close tabs
```

Awaiting a write only proves the API call resolved. The shard is re-read afterwards to prove
the bytes actually landed, and then — this is the part that matters — a tab is closed only if
**its own URL** is confirmed present, by lookup. Never because a dedupe pass inferred that a
copy exists somewhere. Anything unconfirmed stays open and is reported as `keptOpen`.

**Restore never discards an uncommitted tab.**

`chrome.tabs.create()` resolves before the navigation commits, so discarding at that moment
leaves a tab with no navigation entry — permanently blank and unable to load. Three modes
replace the old boolean:

- **Parked** (default) — tabs open on a tiny extension page holding the real URL in its query
  string, and navigate on first activation. Costs almost nothing, and survives a browser
  restart because the URL lives in that page's own history.
- **Unloaded** — real URLs, discarded only *after* `status: 'complete'`. A tab that does not
  commit in time is left loaded rather than broken.
- **Eager** — ordinary tabs.

Restores are batched, and every link that fails to open is reported with its URL.

**Every write is serialized and atomic.**

All mutations run under a lock, and related keys (shard, index, URL index) go out in a single
`chrome.storage.local.set`. Without both, two concurrent writers dropped whole groups from the
index while their shards stayed on disk — invisible, and unrecoverable through the UI. A
reconciler runs at startup and re-attaches any shard the index has lost.

## Tests

```bash
npm run typecheck   # tsc, no emit
npm test            # vitest — pure logic + the repo layer against an in-memory chrome stub
npm run build       # production bundle into dist/
npm run test:e2e    # drives a real Chrome over CDP (requires a build first)
```

`npm test` covers schema migration against junk input, URL normalisation and dedupe, search
ranking, shard/count integrity, and the trash TTL boundary.

`npm run test:e2e` covers the half that only exists in a browser: that tabs really close,
that **no restored tab is blank and a parked tab loads its original page when opened**, that
discard mode never strips a tab's URL, that saving the same group twice never closes a tab
that was not saved, that a group capture with no group id is refused rather than applied to
every ungrouped tab, that a captured Chrome tab group keeps its name and colour while leaving
ungrouped tabs alone, that re-importing adds nothing, and that the vault survives the service
worker being torn down. It writes screenshots and a report to `.e2e/`.

> An earlier version of this suite asserted `discarded > 0` after a restore — which is the
> broken state, not the working one. It passed while every restore was destroying tabs. The
> assertions now check that a tab can be *revived*, which is the only property that matters.

> Note: Chrome 137+ ignores the `--load-extension` command-line flag, so the e2e script
> installs the extension with the `Extensions.loadUnpacked` DevTools command instead.

## Not built yet

Deliberately deferred, in rough value order:

- Auto-suspend tabs idle for more than N minutes.
- Rule-based auto-categorisation (`github.com` → Dev) with manual override. The Review
  view's domain clustering is the read-only half of this.
- Duplicate and heaviest-tab reports.
- Dead link checking. This would require broad `host_permissions` and real network
  requests, forfeiting the no-network guarantee above, so it is only worth doing as an
  explicit opt-in.
- Cross-device sync. `chrome.storage.sync` caps at 100 KB total and 8 KB per item, so it
  needs chunking plus conflict resolution; JSON export covers the need until it does not.
