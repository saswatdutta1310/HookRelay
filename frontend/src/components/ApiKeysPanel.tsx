import { useState } from 'react';
import { Check, Copy, KeyRound, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import {
  ApiHttpError,
  type ApiKeyRecord,
  type CreateApiKeyResponse,
} from '../api/types';
import { formatTimestamp } from '../utils/format';
import { ConfirmDialog } from './ConfirmDialog';
import type { ToastVariant } from './ToastRegion';

interface ApiKeysPanelProps {
  keys: ApiKeyRecord[];
  activeKeyId: string;
  loading: boolean;
  onCreateKey: (name: string) => Promise<CreateApiKeyResponse>;
  onRevokeKey: (keyId: string) => Promise<void>;
  onNotify: (variant: ToastVariant, title: string, message?: string) => void;
}

export function ApiKeysPanel({
  keys,
  activeKeyId,
  loading,
  onCreateKey,
  onRevokeKey,
  onNotify,
}: ApiKeysPanelProps) {
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdSecret, setCreatedSecret] = useState<CreateApiKeyResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [pendingRevoke, setPendingRevoke] = useState<ApiKeyRecord | null>(null);
  const [revoking, setRevoking] = useState(false);

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      onNotify('warning', 'Key name required', 'Provide a descriptive label such as ci-deploy.');
      return;
    }
    setCreating(true);
    try {
      const created = await onCreateKey(trimmed);
      setCreatedSecret(created);
      setCopied(false);
      setName('');
      onNotify('success', 'API key created', `Key prefix ${created.prefix} is ready.`);
    } catch (err: unknown) {
      onNotify(
        'error',
        'Failed to create API key',
        err instanceof Error ? err.message : 'Unexpected error',
      );
    } finally {
      setCreating(false);
    }
  };

  const handleCopy = async () => {
    if (!createdSecret) return;
    try {
      await navigator.clipboard.writeText(createdSecret.key);
      setCopied(true);
      onNotify('success', 'Copied API key', 'Save it somewhere safe — it will not be shown again.');
    } catch {
      onNotify('warning', 'Clipboard unavailable', 'Select and copy the key manually.');
    }
  };

  const handleConfirmRevoke = async () => {
    if (!pendingRevoke || revoking) return;
    setRevoking(true);
    try {
      await onRevokeKey(pendingRevoke.id);
      onNotify(
        'success',
        'API key revoked',
        `Key ${pendingRevoke.name} (${pendingRevoke.prefix}) can no longer authenticate.`,
      );
      setPendingRevoke(null);
    } catch (err: unknown) {
      setPendingRevoke(null);
      if (err instanceof ApiHttpError && (err.status === 409 || err.code === 'last_key')) {
        onNotify(
          'warning',
          'Cannot revoke last active key',
          'Create another API key first before revoking the tenant’s last active key.',
        );
        return;
      }
      onNotify(
        'error',
        'Failed to revoke key',
        err instanceof Error ? err.message : 'Unexpected error',
      );
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[var(--hr-text)]">Create API Key</h2>
            <p className="text-xs text-[var(--hr-text-subtle)]">
              Keys are scoped to your tenant. Plaintext keys are displayed once at creation and stored as SHA-256 hashes.
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleCreate(e)} className="mt-3 flex flex-wrap gap-2">
          <input
            type="text"
            aria-label="New API key name"
            placeholder="e.g. production-worker"
            maxLength={100}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={creating}
            className="min-w-[220px] flex-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-3 py-1.5 text-xs text-[var(--hr-text)] placeholder:text-[var(--hr-text-subtle)] focus:border-[var(--hr-accent)] focus:outline-none"
          />
          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--hr-accent)] px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-60 dark:text-slate-950"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            {creating ? 'Creating...' : 'Create API Key'}
          </button>
        </form>

        {createdSecret && (
          <div
            role="status"
            className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-amber-800 dark:text-amber-300">
                <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                Save your new API key now — it will not be shown again
              </div>
              <button
                type="button"
                onClick={() => setCreatedSecret(null)}
                className="text-[11px] font-medium text-[var(--hr-text-subtle)] hover:text-[var(--hr-text)]"
              >
                Dismiss
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="flex-1 break-all rounded-lg border border-amber-500/30 bg-[var(--hr-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--hr-text)]">
                {createdSecret.key}
              </code>
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--hr-border)] bg-[var(--hr-panel)] px-2.5 py-1.5 text-xs font-medium text-[var(--hr-text)] hover:bg-[var(--hr-panel-muted)]"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-xl border border-[var(--hr-border)] bg-[var(--hr-panel)]">
        <div className="flex items-center justify-between border-b border-[var(--hr-border)] px-4 py-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--hr-text-subtle)]" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-[var(--hr-text)]">Tenant API Keys</h2>
          </div>
          <span className="font-mono text-xs text-[var(--hr-text-subtle)]">
            {keys.filter((k) => k.revoked_at === null).length} active
          </span>
        </div>

        {loading && keys.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[var(--hr-text-subtle)]">
            Loading API keys...
          </p>
        ) : keys.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[var(--hr-text-subtle)]">
            No API keys found.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-[var(--hr-border)] text-left text-xs">
              <thead className="bg-[var(--hr-panel-muted)] text-[11px] uppercase tracking-wider text-[var(--hr-text-subtle)]">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Name</th>
                  <th className="px-4 py-2.5 font-semibold">Prefix</th>
                  <th className="px-4 py-2.5 font-semibold">Created</th>
                  <th className="px-4 py-2.5 font-semibold">Last Used</th>
                  <th className="px-4 py-2.5 font-semibold">Status</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--hr-border)]">
                {keys.map((key) => {
                  const isRevoked = key.revoked_at !== null;
                  const isCurrent = key.id === activeKeyId;
                  return (
                    <tr key={key.id} className="hover:bg-[var(--hr-panel-muted)]/60">
                      <td className="px-4 py-2.5 font-medium text-[var(--hr-text)]">
                        <div className="flex items-center gap-2">
                          <span>{key.name}</span>
                          {isCurrent && (
                            <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300">
                              current
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[var(--hr-text-muted)]">
                        hrk_{key.prefix}_…
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] tabular-nums text-[var(--hr-text-subtle)]">
                        {formatTimestamp(key.created_at)}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] tabular-nums text-[var(--hr-text-subtle)]">
                        {key.last_used_at ? formatTimestamp(key.last_used_at) : 'Never'}
                      </td>
                      <td className="px-4 py-2.5">
                        {isRevoked ? (
                          <span className="inline-flex rounded-full border border-[var(--hr-border)] bg-[var(--hr-panel-muted)] px-2 py-0.5 text-[10px] font-medium text-[var(--hr-text-subtle)]">
                            revoked
                          </span>
                        ) : (
                          <span className="inline-flex rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            active
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {!isRevoked && (
                          <button
                            type="button"
                            onClick={() => setPendingRevoke(key)}
                            className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ConfirmDialog
        open={pendingRevoke !== null}
        title="Revoke API key?"
        description={
          pendingRevoke ? (
            <p>
              Revoking{' '}
              <strong className="text-[var(--hr-text)]">{pendingRevoke.name}</strong> (
              <code className="font-mono text-[11px]">hrk_{pendingRevoke.prefix}_…</code>) immediately
              invalidates all requests using this key.
              {pendingRevoke.id === activeKeyId
                ? ' Because this is your current session key, you will be signed out.'
                : ''}
            </p>
          ) : null
        }
        confirmLabel="Revoke Key"
        confirming={revoking}
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => {
          if (!revoking) setPendingRevoke(null);
        }}
      />
    </div>
  );
}
