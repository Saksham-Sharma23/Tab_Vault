import { useEffect, type ReactNode } from 'react';

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-title">{title}</div>
      {children && <p>{children}</p>}
      {action}
    </div>
  );
}

export function Toast({
  message,
  actionLabel,
  onAction,
  onDismiss,
  danger,
  /** 0 keeps the toast up until dismissed, for anything the user must acknowledge. */
  timeout = 7000,
}: {
  message: ReactNode;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss: () => void;
  danger?: boolean;
  timeout?: number;
}) {
  useEffect(() => {
    if (timeout <= 0) return;
    const timer = setTimeout(onDismiss, timeout);
    return () => clearTimeout(timer);
  }, [timeout, onDismiss]);

  return (
    <div className={`toast${danger ? ' toast-danger' : ''}`} role="status">
      <span className="truncate">{message}</span>
      <span className="spacer" />
      {actionLabel && onAction && (
        <button type="button" className="btn btn-sm" onClick={onAction}>
          {actionLabel}
        </button>
      )}
      <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}

export function ConfirmDialog({
  title,
  body,
  confirmLabel = 'Confirm',
  danger,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  // Escape always cancels; a destructive dialog should never trap anyone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      className="dialog-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="dialog" role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        <p>{body}</p>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
            autoFocus
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
