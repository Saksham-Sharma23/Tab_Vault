import { describe, expect, it } from 'vitest';
import { menuActionFor, resolveTabMenuTarget, TAB_GROUP_ID_NONE } from './menus';

const clicked = (over: Partial<{ tabId: number; windowId: number; groupId: number }> = {}) => ({
  tabId: 1,
  windowId: 10,
  groupId: TAB_GROUP_ID_NONE,
  ...over,
});

const sel = (...ids: number[]) => ids.map((tabId) => ({ tabId }));

describe('resolveTabMenuTarget — group actions', () => {
  it('captures the whole native group when the clicked tab is in one', () => {
    const target = resolveTabMenuTarget('save-group-close', clicked({ groupId: 7 }), sel(1));
    expect(target.target.scope).toBe('group');
    expect((target.target as { nativeGroupId?: number }).nativeGroupId).toBe(7);
    expect(target.fellBackToTab).toBe(false);
  });

  it('falls back to the single tab when that tab is not in a group', () => {
    const target = resolveTabMenuTarget('save-group-keep', clicked({ tabId: 3 }), sel(3));
    expect(target.target.scope).toBe('tabs');
    expect((target.target as { tabIds?: number[] }).tabIds).toEqual([3]);
    // Surfaced so the caller can tell the user what actually happened.
    expect(target.fellBackToTab).toBe(true);
  });

  it('ignores the wider selection — the group is the target, not the highlight', () => {
    const target = resolveTabMenuTarget('save-group-close', clicked({ groupId: 7 }), sel(1, 2, 3));
    expect(target.target.scope).toBe('group');
    expect((target.target as { tabIds?: number[] }).tabIds).toBeUndefined();
  });
});

describe('resolveTabMenuTarget — tab actions', () => {
  it('captures just the clicked tab when nothing else is selected', () => {
    const target = resolveTabMenuTarget('save-tab-close', clicked({ tabId: 5 }), sel(5));
    expect(target.target.scope).toBe('tabs');
    expect((target.target as { tabIds?: number[] }).tabIds).toEqual([5]);
  });

  it('captures every highlighted tab when the clicked tab is part of the selection', () => {
    const target = resolveTabMenuTarget('save-tab-close', clicked({ tabId: 2 }), sel(1, 2, 3));
    expect((target.target as { tabIds?: number[] }).tabIds).toEqual([1, 2, 3]);
  });

  it('captures only the clicked tab when it sits outside the selection', () => {
    // Matches how the tab strip itself behaves: right-clicking away from a selection
    // acts on the tab under the cursor.
    const target = resolveTabMenuTarget('save-tab-keep', clicked({ tabId: 9 }), sel(1, 2, 3));
    expect((target.target as { tabIds?: number[] }).tabIds).toEqual([9]);
  });

  it('treats a single-tab highlight as no selection at all', () => {
    const target = resolveTabMenuTarget('save-tab-close', clicked({ tabId: 4 }), sel(4));
    expect((target.target as { tabIds?: number[] }).tabIds).toEqual([4]);
  });
});

describe('resolveTabMenuTarget — save action', () => {
  it('takes the action from the menu item, never from the stored default', () => {
    expect(resolveTabMenuTarget('save-tab-close', clicked(), sel(1)).saveAction).toBe('close');
    expect(resolveTabMenuTarget('save-tab-keep', clicked(), sel(1)).saveAction).toBe('keep');
    expect(
      resolveTabMenuTarget('save-group-close', clicked({ groupId: 7 }), sel(1)).saveAction,
    ).toBe('close');
    expect(
      resolveTabMenuTarget('save-group-keep', clicked({ groupId: 7 }), sel(1)).saveAction,
    ).toBe('keep');
  });
});

describe('menuActionFor', () => {
  it('maps every registered id and rejects anything else', () => {
    expect(menuActionFor('tv-tab-close')).toBe('save-tab-close');
    expect(menuActionFor('tv-tab-keep')).toBe('save-tab-keep');
    expect(menuActionFor('tv-group-close')).toBe('save-group-close');
    expect(menuActionFor('tv-group-keep')).toBe('save-group-keep');
    expect(menuActionFor('tv-save-page')).toBe('save-page');
    expect(menuActionFor('tv-save-link')).toBe('save-link');
    // The parent item is not clickable, and other extensions' ids must not match.
    expect(menuActionFor('tv-root')).toBeNull();
    expect(menuActionFor('something-else')).toBeNull();
  });
});
