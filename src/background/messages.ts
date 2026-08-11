import type { CaptureRequest, CaptureResult } from './capture';
import type { ImportPreview, ImportResult } from '@/ingest/session';

export type ImportSource = 'bookmarks' | 'session';

/** Wire protocol between extension pages and the service worker. */
export type Message =
  | { type: 'capture'; request: CaptureRequest }
  | { type: 'undo-capture'; result: CaptureResult }
  | { type: 'restore-group'; groupId: string; newWindow: boolean }
  | { type: 'open-item'; groupId: string; itemId: string }
  | { type: 'open-dashboard' }
  | { type: 'preview-import'; source: ImportSource }
  | { type: 'run-import'; source: ImportSource }
  | { type: 'tab-count' };

export type Response =
  | { type: 'capture-result'; result: CaptureResult }
  | { type: 'restored'; count: number }
  | { type: 'import-preview'; preview: ImportPreview }
  | { type: 'import-result'; result: ImportResult }
  | { type: 'tab-count'; count: number }
  | { type: 'ack' }
  | { type: 'error'; error: string; nothingToCapture?: boolean };

export function sendMessage(message: Message): Promise<Response> {
  return chrome.runtime.sendMessage(message);
}

/** Narrows a response to an error, so callers can surface the message verbatim. */
export function isError(response: Response): response is Extract<Response, { type: 'error' }> {
  return response.type === 'error';
}
