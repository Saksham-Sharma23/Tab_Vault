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
- **Groups.** Every capture becomes a named, colour-coded group. If the tabs came from a
  native Chrome tab group, its name and colour carry through and come back on restore.
- **Restore without the spike.** Restored tabs open *unloaded* by default, so reopening a
  40-tab session costs almost nothing until you actually click a tab.
- **Search.** Instant search over everything saved, from the dashboard, the side panel, or
  the address bar (type `tv` then a space). Supports `tag:reading` and `group:work`.
- **Import what you already have.** Pull in your existing bookmark tree and your currently
  open windows. Folders become groups; nesting is flattened into the group name so nothing
  hides three levels down. Importing twice never duplicates a link.
- **Three surfaces.** A popup for fast capture, a full dashboard for organising, and a side
  panel that stays docked while you browse.
- **A 30-day trash.** Deleting a group or a link is always recoverable. Groups can be
  locked against deletion.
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

For development with hot reload, `npm run dev` and load `dist/` the same way.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| `Alt+Shift+S` | Save all tabs in this window |
| `Alt+Shift+D` | Save the current tab |
| `Alt+Shift+V` | Open the dashboard |
| `Alt+Shift+E` | Open the side panel |
| `/` or `Ctrl+F` | Focus search (in the dashboard) |

Rebind any of them at `chrome://extensions/shortcuts`.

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

**Capture writes before it acts.**

```
collect -> filter -> dedupe -> write -> await -> ONLY THEN close or discard tabs
```

Every storage write is awaited before a single tab is touched. If a write rejects, the
capture throws and your tabs are left exactly as they were. The reverse order would trade a
storage hiccup for lost links.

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
that restored tabs really come back unloaded, that extension pages are never saved as
links, and that the vault survives the service worker being torn down. It writes
screenshots and a report to `.e2e/`.

> Note: Chrome 137+ ignores the `--load-extension` command-line flag, so the e2e script
> installs the extension with the `Extensions.loadUnpacked` DevTools command instead.

## Not built yet

Deliberately deferred, in rough value order:

- Auto-suspend tabs idle for more than N minutes.
- Rule-based auto-categorisation (`github.com` → Dev) with manual override.
- Duplicate and heaviest-tab reports.
- Stale link review — "saved 8 months ago, never opened", so the vault does not quietly
  become a landfill.
- Dead link checking. This would require broad `host_permissions` and real network
  requests, forfeiting the no-network guarantee above, so it is only worth doing as an
  explicit opt-in.
- Cross-device sync. `chrome.storage.sync` caps at 100 KB total and 8 KB per item, so it
  needs chunking plus conflict resolution; JSON export covers the need until it does not.
