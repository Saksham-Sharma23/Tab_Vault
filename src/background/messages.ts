import type { CaptureRequest, CaptureResult } from './capture';
import type { ImportPreview, ImportResult } from '@/ingest/session';
import type { RestoreReport } from '@/tabs/restore';

export type ImportSource = 'bookmarks' | 'session' | 'tab-groups';

/** Wire protocol between extension pages and the service worker. */
export type Message =
  | { type: 'capture'; request: CaptureRequest }
  | { type: 'undo-capture'; result: CaptureResult }
  | { type: 'restore-group'; groupId: string; newWindow: boolean }
  | { type: 'open-item'; groupId: string; itemId: string }
  /**
   * Opens many links at once. Separate from `open-item` because doing this N times over
   * meant N unthrottled active tabs and N concurrent read-modify-writes on one shard.
   */
  | { type: 'open-items'; groupId: string; itemIds: string[] }
  | { type: 'open-dashboard' }
  | { type: 'preview-import'; source: ImportSource }
  | { type: 'run-import'; source: ImportSource }
  | { type: 'tab-count' };

export type Response =
  | { type: 'capture-result'; result: CaptureResult }
  /** Carries the full report: what opened, and every link that did not. */
  | { type: 'restored'; report: RestoreReport }
  | { type: 'import-preview'; preview: ImportPreview }
  | { type: 'import-result'; result: ImportResult }
  | { type: 'tab-count'; count: number }
  /** Undo reports anything it could not reopen, so the user can recover it by hand. */
  | { type: 'undone'; reopenFailed: string[] }
  | { type: 'ack' }
  | { type: 'error'; error: string; nothingToCapture?: boolean };

export function sendMessage(message: Message): Promise<Response> {
  return chrome.runtime.sendMessage(message);
}

/** Narrows a response to an error, so callers can surface the message verbatim. */
export function isError(response: Response): response is Extract<Response, { type: 'error' }> {
  return response.type === 'error';
}
