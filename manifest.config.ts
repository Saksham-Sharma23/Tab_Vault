import { defineManifest } from '@crxjs/vite-plugin';
import pkg from './package.json' with { type: 'json' };

export default defineManifest({
  manifest_version: 3,
  name: 'Tab Vault',
  description: pkg.description,
  version: pkg.version,

  // Deliberately no `host_permissions` and no network code anywhere in the extension.
  // Everything it knows comes from the browser's own APIs and stays in local storage,
  // which is the privacy claim the whole design is built to keep.
  //
  //   tabs             — read tab url/title in order to save them; close and discard them
  //   tabGroups        — carry a native group's title and colour through a save/restore
  //   bookmarks        — one-time import of the existing bookmark tree
  //   storage          — the vault itself
  //   unlimitedStorage — a heavy tab user accumulates thousands of links; the default
  //                      ~10MB local quota is not a ceiling worth risking
  //   sidePanel        — the docked browsing surface
  //   contextMenus     — "Save this tab / link to Tab Vault"
  //   favicon          — renders icons via chrome://<id>/_favicon/, so imported
  //                      bookmarks get icons and no favicon URL is ever stored
  //   alarms           — the trash TTL has to be swept on a timer; onStartup alone never
  //                      fires for anyone who leaves Chrome running for weeks
  permissions: [
    'tabs',
    'tabGroups',
    'bookmarks',
    'storage',
    'unlimitedStorage',
    'sidePanel',
    'contextMenus',
    'favicon',
    'alarms',
  ],

  icons: {
    16: 'icon-16.png',
    32: 'icon-32.png',
    48: 'icon-48.png',
    128: 'icon-128.png',
  },

  background: {
    service_worker: 'src/background/index.ts',
    type: 'module',
  },

  action: {
    default_popup: 'src/ui/popup/index.html',
    default_title: 'Tab Vault',
    default_icon: {
      16: 'icon-16.png',
      32: 'icon-32.png',
      48: 'icon-48.png',
      128: 'icon-128.png',
    },
  },

  side_panel: {
    default_path: 'src/ui/sidepanel/index.html',
  },

  // Search the vault from the address bar: type `tv`, space, then a query.
  omnibox: { keyword: 'tv' },

  // Chrome honours at most four suggested bindings; anything beyond that is still a
  // real command, just unbound until the user assigns a key at chrome://extensions/shortcuts.
  commands: {
    'save-all-tabs': {
      suggested_key: { default: 'Alt+Shift+S' },
      description: 'Save all tabs in this window',
    },
    'save-current-tab': {
      suggested_key: { default: 'Alt+Shift+D' },
      description: 'Save the current tab',
    },
    'open-dashboard': {
      suggested_key: { default: 'Alt+Shift+V' },
      description: 'Open the Tab Vault dashboard',
    },
    'toggle-side-panel': {
      suggested_key: { default: 'Alt+Shift+E' },
      description: 'Open the Tab Vault side panel',
    },
  },

  web_accessible_resources: [
    {
      // `_favicon/*` is what makes chrome://<id>/_favicon/?pageUrl=... resolvable
      // from our own pages.
      //
      // `parked/index.html` is the page a restored tab sits on until it is opened. It has to
      // be web-accessible because restored tabs navigate to it directly.
      resources: ['src/ui/dashboard/index.html', 'src/ui/parked/index.html', '_favicon/*'],
      matches: ['<all_urls>'],
    },
  ],
});
