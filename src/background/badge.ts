import { countOpenTabs } from '@/tabs/collect';

/**
 * Thresholds at which the badge changes colour.
 *
 * The point of the badge is to make tab creep visible before the machine starts to
 * drag — a number you never notice is a number that never changes your behaviour.
 */
const BUSY_AT = 25;
const HEAVY_AT = 50;

const CALM = '#4f46e5';
const BUSY = '#d97706';
const HEAVY = '#dc2626';

export function badgeColorFor(count: number): string {
  if (count >= HEAVY_AT) return HEAVY;
  if (count >= BUSY_AT) return BUSY;
  return CALM;
}

export function badgeTextFor(count: number): string {
  if (count <= 0) return '';
  // Three digits is unreadable in the badge; anything past 99 is "too many" anyway.
  return count > 99 ? '99+' : String(count);
}

export async function updateBadge(): Promise<void> {
  try {
    const count = await countOpenTabs();
    await chrome.action.setBadgeText({ text: badgeTextFor(count) });
    await chrome.action.setBadgeBackgroundColor({ color: badgeColorFor(count) });
  } catch {
    // The badge is decoration. Never let it break a capture.
  }
}
