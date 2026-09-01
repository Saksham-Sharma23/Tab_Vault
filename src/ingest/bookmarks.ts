import { newId, type GroupColor, type Item } from '@/storage/schema';
import { isInternalUrl } from '@/tabs/dedupe';

/** Structural subset of chrome.bookmarks.BookmarkTreeNode, so tests need no browser. */
export interface BookmarkNode {
  id: string;
  title: string;
  url?: string;
  children?: BookmarkNode[];
}

export interface DraftGroup {
  name: string;
  items: Item[];
  /** Carried through by importers that have a colour to preserve, such as tab groups. */
  color?: GroupColor;
}

/** Chrome's unnamed root containers; their titles come from the browser locale. */
const ROOT_FALLBACKS: Record<string, string> = {
  '1': 'Bookmarks bar',
  '2': 'Other bookmarks',
  '3': 'Mobile bookmarks',
};

/**
 * Turns a bookmark tree into flat groups, one per folder that directly contains links.
 *
 * Nesting is flattened into the group *name* ("Dev / Rust / Async") rather than
 * preserved as structure. The vault is deliberately one level deep: an unbrowsable
 * nested tree is what made the user's bookmarks useless in the first place, so
 * reproducing it here would import the problem along with the data.
 */
export function flattenBookmarkTree(nodes: BookmarkNode[], now = Date.now()): DraftGroup[] {
  const groups: DraftGroup[] = [];

  const walk = (node: BookmarkNode, path: string[]): void => {
    const children = node.children ?? [];
    const links = children.filter((child) => child.url && !isInternalUrl(child.url));
    const folders = children.filter((child) => !child.url && child.children);

    if (links.length > 0) {
      groups.push({
        name: path.length > 0 ? path.join(' / ') : 'Bookmarks',
        items: links.map((link) => ({
          id: newId(),
          url: link.url!,
          title: link.title?.trim() || link.url!,
          addedAt: now,
          tags: [],
          source: 'bookmark' as const,
        })),
      });
    }

    for (const folder of folders) {
      const name = folder.title?.trim() || ROOT_FALLBACKS[folder.id] || 'Folder';
      walk(folder, [...path, name]);
    }
  };

  // The tree root itself is an unnamed container; start the path empty so its children
  // ("Bookmarks bar", …) become the first path segment rather than a nameless parent.
  for (const root of nodes) walk(root, []);

  return groups.filter((group) => group.items.length > 0);
}

export async function readBookmarkGroups(now = Date.now()): Promise<DraftGroup[]> {
  const tree = await chrome.bookmarks.getTree();
  return flattenBookmarkTree(tree as BookmarkNode[], now);
}
