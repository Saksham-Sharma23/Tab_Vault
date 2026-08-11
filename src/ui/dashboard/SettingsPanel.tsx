import { useRef, useState } from 'react';
import type { SaveAction, Settings, ThemePref } from '@/storage/schema';
import {
  exportFilename,
  exportVault,
  importExport,
  parseExport,
  type MergeMode,
} from '@/storage/transfer';
import { clearAll } from '@/storage/repo';
import { ConfirmDialog } from '../components/common';

interface Props {
  settings: Settings;
  onChange: (partial: Partial<Settings>) => void;
  onNotify: (message: string, danger?: boolean) => void;
}

export function SettingsPanel({ settings, onChange, onNotify }: Props) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [mergeMode, setMergeMode] = useState<MergeMode>('merge');
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [busy, setBusy] = useState(false);

  const download = async () => {
    setBusy(true);
    try {
      const doc = await exportVault();
      // A Blob URL from this page avoids needing the `downloads` permission at all.
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = exportFilename();
      anchor.click();
      URL.revokeObjectURL(url);
      onNotify(`Exported ${doc.groups.length} groups.`);
    } finally {
      setBusy(false);
    }
  };

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const parsed = parseExport(await file.text());
      if (!parsed.ok) {
        onNotify(parsed.error, true);
        return;
      }
      const summary = await importExport(parsed.doc, mergeMode);
      onNotify(
        `Imported ${summary.items} links into ${summary.groups} groups` +
          (summary.duplicates > 0 ? ` · ${summary.duplicates} already saved` : ''),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  return (
    <div className="panel">
      <h2 className="panel-h">Saving</h2>

      <Field
        label="Default action"
        hint="What happens to tabs when you save them. You can still override this per save."
      >
        <select
          className="input"
          value={settings.defaultSaveAction}
          onChange={(e) => onChange({ defaultSaveAction: e.target.value as SaveAction })}
        >
          <option value="close">Close the tabs (frees the most memory)</option>
          <option value="suspend">Suspend the tabs (keeps them in the strip)</option>
          <option value="keep">Keep the tabs open</option>
        </select>
      </Field>

      <Toggle
        checked={settings.skipPinned}
        onChange={(skipPinned) => onChange({ skipPinned })}
        label="Skip pinned tabs"
        hint="Pinned tabs are usually the ones you deliberately keep open."
      />
      <Toggle
        checked={settings.skipInternal}
        onChange={(skipInternal) => onChange({ skipInternal })}
        label="Skip browser pages"
        hint="Leaves chrome://, about: and extension pages alone."
      />
      <Toggle
        checked={settings.dedupeOnSave}
        onChange={(dedupeOnSave) => onChange({ dedupeOnSave })}
        label="Skip links already in the vault"
        hint="Campaign parameters are ignored when comparing, so the same article from two places counts once."
      />

      <h2 className="panel-h">Restoring</h2>

      <Toggle
        checked={settings.restoreLazily}
        onChange={(restoreLazily) => onChange({ restoreLazily })}
        label="Open restored tabs unloaded"
        hint="Strongly recommended. Without it, restoring a 40-tab group recreates the exact memory spike you saved to avoid."
      />
      <Toggle
        checked={settings.restoreAsNativeGroup}
        onChange={(restoreAsNativeGroup) => onChange({ restoreAsNativeGroup })}
        label="Restore as a Chrome tab group"
        hint="Recreates the group in the tab strip with its name and colour."
      />

      <h2 className="panel-h">Appearance</h2>

      <Field label="Theme">
        <select
          className="input"
          value={settings.theme}
          onChange={(e) => onChange({ theme: e.target.value as ThemePref })}
        >
          <option value="system">Match the system</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
      </Field>

      <h2 className="panel-h">Backup</h2>

      <Field
        label="Export"
        hint="Writes the whole vault to a JSON file. This is also how you move it to another machine."
      >
        <button type="button" className="btn" disabled={busy} onClick={() => void download()}>
          Export to JSON
        </button>
      </Field>

      <Field label="Import" hint="Reads a file exported from Tab Vault.">
        <div className="row">
          <select
            className="input"
            value={mergeMode}
            onChange={(e) => setMergeMode(e.target.value as MergeMode)}
          >
            <option value="merge">Merge, skipping links I already have</option>
            <option value="append">Add everything as new groups</option>
            <option value="replace">Replace my whole vault</option>
          </select>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            Choose file
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void upload(file);
          }}
        />
      </Field>

      <h2 className="panel-h panel-h-danger">Danger zone</h2>
      <Field label="Delete everything" hint="Removes every group, link and trashed item. There is no undo.">
        <button type="button" className="btn btn-danger" onClick={() => setConfirmWipe(true)}>
          Delete all data
        </button>
      </Field>

      {confirmWipe && (
        <ConfirmDialog
          title="Delete your whole vault?"
          body="Every group, link and trashed item is removed permanently. If you have not exported a backup, this cannot be recovered."
          confirmLabel="Delete everything"
          danger
          onCancel={() => setConfirmWipe(false)}
          onConfirm={() => {
            setConfirmWipe(false);
            void clearAll().then(() => onNotify('Vault cleared.'));
          }}
        />
      )}
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="field">
      <div className="field-label">{label}</div>
      {hint && <div className="field-hint faint">{hint}</div>}
      <div className="field-control">{children}</div>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="field-label">{label}</span>
        {hint && <span className="field-hint faint">{hint}</span>}
      </span>
    </label>
  );
}
