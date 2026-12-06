// OWNER: pages agent. Settings: account, sign out, appearance (glass system prefs), playback prefs (localStorage `jellyglass.playbackPrefs`).
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CLIENT_NAME, CLIENT_VERSION } from '@/api/jellyfin';
import { useApi, useAuth } from '@/store/auth';
import { GlassButton, GlassPanel, GlassSettingsPicker, GlassSheet } from '@/components/glass';
import { usePlaybackPrefs } from '@/hooks/usePlaybackPrefs';
import { cx } from '@/lib/cx';
import './Settings.css';

// Appearance (glass mode + wallpaper) uses GlassSettingsPicker from the glass system. The list picker below
// is for value lists that are too long for a segmented control (e.g. bitrate).
interface PickerOption<T> {
  value: T;
  label: string;
}

function ListPicker<T extends string | number | null>({
  label,
  title,
  value,
  options,
  onChange,
}: {
  label: string;
  title: string;
  value: T;
  options: PickerOption<T>[];
  onChange: (v: T) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((o) => o.value === value)?.label ?? String(value);
  return (
    <>
      <button type="button" className="settings__row settings__row--button" onClick={() => setOpen(true)} aria-haspopup="dialog">
        <span>{label}</span>
        <span className="jg-muted settings__value">{current}</span>
      </button>
      <GlassSheet open={open} onClose={() => setOpen(false)} title={title} aria-label={title}>
        <div role="radiogroup" aria-label={title} className="settings__options">
          {options.map((o) => (
            <button
              key={String(o.value)}
              type="button"
              role="radio"
              aria-checked={o.value === value}
              className={cx('settings__option', o.value === value && 'is-active')}
              onClick={() => {
                onChange(o.value);
                setOpen(false);
              }}
            >
              {o.label}
              {o.value === value ? <span aria-hidden="true">✓</span> : null}
            </button>
          ))}
        </div>
      </GlassSheet>
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings__section">
      <h2 className="settings__h2">{title}</h2>
      <GlassPanel variant="thin" className="settings__panel">
        {children}
      </GlassPanel>
    </section>
  );
}

const BITRATES: PickerOption<number | null>[] = [
  { value: null, label: 'Auto' },
  ...[120, 80, 60, 40, 20, 10, 8, 4, 2, 1].map((m) => ({ value: m, label: `${m} Mbps` })),
];

export default function Settings() {
  const api = useApi();
  const navigate = useNavigate();
  const userId = useAuth((s) => s.userId);
  const userName = useAuth((s) => s.userName);
  const userImageTag = useAuth((s) => s.userImageTag);
  const isAdmin = useAuth((s) => s.isAdmin);
  const serverName = useAuth((s) => s.serverName);
  const serverVersion = useAuth((s) => s.serverVersion);
  const serverUrl = useAuth((s) => s.serverUrl);
  const deviceId = useAuth((s) => s.deviceId);
  const logout = useAuth((s) => s.logout);
  const [prefs, setPrefs] = usePlaybackPrefs();
  const [confirm, setConfirm] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const avatar = userId ? api.userImageUrl(userId, userImageTag ?? undefined, { maxWidth: 160 }) : undefined;

  const signOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } finally {
      setSigningOut(false);
      setConfirm(false);
      navigate('/login', { replace: true });
    }
  };

  return (
    <div className="jg-page settings">
      <h1 className="settings__title">Settings</h1>

      <Section title="Account">
        <div className="settings__account">
          <span className="settings__avatar" aria-hidden="true">
            {avatar ? <img src={avatar} alt="" /> : <span>{(userName ?? '?').slice(0, 1).toUpperCase()}</span>}
          </span>
          <div className="settings__account-text">
            <strong>{userName ?? 'Unknown user'}</strong>
            <span className="jg-muted">{isAdmin ? 'Administrator' : 'User'}</span>
          </div>
        </div>
        <dl className="settings__facts">
          <dt>Server</dt>
          <dd>{serverName ?? 'Jellyfin'}</dd>
          <dt>Version</dt>
          <dd>{serverVersion ?? 'Unknown'}</dd>
          <dt>Address</dt>
          <dd className="settings__break">{serverUrl ?? '-'}</dd>
        </dl>
        <GlassButton onClick={() => setConfirm(true)}>Sign out</GlassButton>
      </Section>

      <Section title="Appearance">
        <GlassSettingsPicker className="settings__appearance" />
      </Section>

      <Section title="Playback">
        <ListPicker<number | null>
          label="Maximum streaming bitrate"
          title="Maximum streaming bitrate"
          value={prefs.maxBitrateMbps}
          options={BITRATES}
          onChange={(v) => setPrefs((p) => ({ ...p, maxBitrateMbps: v }))}
        />
        <label className="settings__row settings__row--toggle">
          <span>
            Prefer direct play
            <small className="jg-muted settings__hint">Play files without transcoding when your device supports them.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="settings__switch"
            checked={prefs.preferDirectPlay}
            onChange={(e) => setPrefs((p) => ({ ...p, preferDirectPlay: e.target.checked }))}
          />
        </label>
      </Section>

      <Section title="Storage">
        <Link to="/downloads" className="settings__row settings__row--button">
          <span>Downloads</span>
          <span className="jg-muted settings__value">Manage offline media</span>
        </Link>
      </Section>

      <Section title="About">
        <dl className="settings__facts">
          <dt>App</dt>
          <dd>
            {CLIENT_NAME} {CLIENT_VERSION}
          </dd>
          <dt>Device ID</dt>
          <dd className="settings__break">{deviceId}</dd>
        </dl>
      </Section>

      <GlassSheet open={confirm} onClose={() => !signingOut && setConfirm(false)} title="Sign out?" aria-label="Confirm sign out">
        <p className="jg-muted">You will need to enter your password again to sign back in.</p>
        <div className="settings__confirm">
          <GlassButton onClick={() => setConfirm(false)} disabled={signingOut}>
            Cancel
          </GlassButton>
          <GlassButton variant="primary" onClick={() => void signOut()} disabled={signingOut}>
            {signingOut ? 'Signing out...' : 'Sign out'}
          </GlassButton>
        </div>
      </GlassSheet>
    </div>
  );
}
