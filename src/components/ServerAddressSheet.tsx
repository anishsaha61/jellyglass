// "Change server address": same Jellyfin server, new URL (e.g. http -> https behind Caddy). Keeps the session and downloads.
import { useEffect, useState, type FormEvent } from 'react';
import { GlassButton, GlassInput, GlassSheet } from '@/components/glass';
import { httpsCandidates } from '@/lib/serverAddress';
import { useAuth } from '@/store/auth';
import './ServerAddressSheet.css';

export function ServerAddressSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const serverUrl = useAuth((s) => s.serverUrl);
  const changeServer = useAuth((s) => s.changeServer);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setValue(serverUrl ?? '');
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const attempt = async (addresses: string[], failure?: string) => {
    setBusy(true);
    setError(null);
    try {
      await changeServer(addresses);
      onClose();
    } catch (e) {
      setError(failure ?? (e instanceof Error ? e.message : 'Could not change the address.'));
    } finally {
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) void attempt([value]);
  };
  const https = httpsCandidates(serverUrl);

  return (
    <GlassSheet open={open} onClose={() => !busy && onClose()} title="Server address" aria-label="Change server address">
      <form onSubmit={submit} className="server-address">
        <p className="jg-muted">For the same Jellyfin server at a new address. You stay signed in and keep your downloads.</p>
        <GlassInput
          label="Address"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="https://192.168.1.10:8920"
          inputMode="url"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          error={error ?? undefined}
        />
        <div className="server-address__actions">
          {https.length ? (
            <GlassButton disabled={busy} onClick={() => void attempt(https, 'No https answer on the usual ports. Type the full https address, including its port.')}>
              Try https
            </GlassButton>
          ) : (
            <GlassButton disabled={busy} onClick={onClose}>
              Cancel
            </GlassButton>
          )}
          <GlassButton type="submit" variant="primary" disabled={busy || !value.trim()}>
            {busy ? 'Checking...' : 'Save'}
          </GlassButton>
        </div>
      </form>
    </GlassSheet>
  );
}
