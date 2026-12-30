// OWNER: pages agent. Settings: account, sign out, appearance (glass system prefs), playback prefs (localStorage `jellyglass.playbackPrefs`).
// Layout: iOS inset grouped list (flat opaque groups, hairline separators, no glass on content).
import { JellyImg } from '@/components/media/JellyImg';
import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { CLIENT_NAME, CLIENT_VERSION } from '@/api/jellyfin';
import { useApi, useAuth } from '@/store/auth';
import { GlassButton, GlassSettingsPicker, GlassSheet } from '@/components/glass';
import { usePlaybackPrefs } from '@/hooks/usePlaybackPrefs';
import { MAX_CONNECTIONS, MIN_CONNECTIONS, useDownloadPrefs } from '@/hooks/useDownloadPrefs';
import { cx } from '@/lib/cx';
import { ServerAddressSheet } from '@/components/ServerAddressSheet';
import { IntegrationsSection } from '@/arr/IntegrationsSection';
import { useGesturePrefs } from '@/lib/gestures/prefs';
import { PLAYERS, isValidPackage, type PlayerId } from '@/external/intent';
import { useExternalPrefs } from '@/external/prefs';
import '@/external/external.css';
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
        <span className="settings__label">{label}</span>
        <span className="settings__value">{current}</span>
        <Chevron />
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

function Chevron() {
  return (
    <svg className="settings__chevron" width="8" height="13" viewBox="0 0 8 13" aria-hidden="true">
      <path d="M1.5 1.5 6.5 6.5l-5 5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Section({ title, footer, children }: { title: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="settings__section">
      <h2 className="settings__h2">{title}</h2>
      <div className="settings__group">{children}</div>
      {footer ? <p className="settings__footer">{footer}</p> : null}
    </section>
  );
}

function Fact({ label, children, wrap = false }: { label: string; children: ReactNode; wrap?: boolean }) {
  return (
    <div className={cx('settings__row', wrap && 'settings__row--wrap')}>
      <span className="settings__label">{label}</span>
      <span className={cx('settings__value', wrap && 'settings__break')}>{children}</span>
    </div>
  );
}

const CONNECTIONS: PickerOption<number>[] = Array.from({ length: MAX_CONNECTIONS - MIN_CONNECTIONS + 1 }, (_, i) => {
  const n = MIN_CONNECTIONS + i;
  return { value: n, label: n === 1 ? '1 (single connection)' : n === 4 ? '4 (default)' : String(n) };
});

const BITRATES: PickerOption<number | null>[] = [
  { value: null, label: 'Auto' },
  ...[120, 80, 60, 40, 20, 10, 8, 4, 2, 1].map((m) => ({ value: m, label: `${m} Mbps` })),
];

const PLAYER_OPTIONS: PickerOption<PlayerId>[] = PLAYERS.map((p) => ({ value: p.id, label: p.label }));

/** Android player app that "Open in external player" targets (src/external). */
function ExternalPlayerSection() {
  const [p, setP] = useExternalPrefs();
  const badPackage = p.player === 'other' && p.customPackage.trim() !== '' && !isValidPackage(p.customPackage);
  return (
    <Section
      title="External player"
      footer="Opens the original file (never converted) in a player app on your phone, so every audio track and codec your player supports works. Only on Chrome for Android. The link contains your Jellyfin login token: only use player apps you trust. Watch progress is not sent back to Jellyfin; Jellyglass asks 'Mark as watched?' when you return. Save to phone: Chrome downloads the original file to the phone's Downloads folder (plays in any player app, not tracked in Jellyglass). If nothing appears, Chrome may have blocked an insecure (http) download: allow 'Insecure content' for this site in Chrome's site settings, or use Copy download link."
    >
      <ListPicker<PlayerId>
        label="Preferred player"
        title="Preferred player"
        value={p.player}
        options={PLAYER_OPTIONS}
        onChange={(v) => setP((x) => ({ ...x, player: v }))}
      />
      {p.player === 'other' ? (
        <label className="settings__row">
          <span className="settings__label">Package name</span>
          <input
            type="text"
            className="settings__input"
            inputMode="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="com.example.player"
            aria-label="Player package name"
            aria-invalid={badPackage}
            value={p.customPackage}
            onChange={(e) => setP((x) => ({ ...x, customPackage: e.target.value }))}
          />
        </label>
      ) : null}
      {badPackage ? (
        <p className="settings__footer jg-warning" role="status">
          That is not a valid package name (like com.example.player). The system chooser is used instead.
        </p>
      ) : null}
      <label className="settings__row settings__row--toggle">
        <span className="settings__label">
          Pass resume position
          <small className="jg-muted settings__hint">Start where you stopped (VLC, MX Player and mpv read it).</small>
        </span>
        <input type="checkbox" role="switch" className="settings__switch" checked={p.passPosition} onChange={(e) => setP((x) => ({ ...x, passPosition: e.target.checked }))} />
      </label>
      <label className="settings__row settings__row--toggle">
        <span className="settings__label">
          Suggest it when the app cannot play a file
          <small className="jg-muted settings__hint">Shows a one-tap button for files with codecs this phone cannot decode (e.g. HEVC, AC3, DTS, MKV).</small>
        </span>
        <input type="checkbox" role="switch" className="settings__switch" checked={p.offerWhenUnsupported} onChange={(e) => setP((x) => ({ ...x, offerWhenUnsupported: e.target.checked }))} />
      </label>
    </Section>
  );
}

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
  const [dlPrefs, setDlPrefs] = useDownloadPrefs();
  const [gestures, setGestures] = useGesturePrefs();
  const [confirm, setConfirm] = useState(false);
  const [editServer, setEditServer] = useState(false);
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
        <div className="settings__row settings__account">
          <span className="settings__avatar" aria-hidden="true">
            {avatar ? <JellyImg src={avatar} alt="" /> : <span>{(userName ?? '?').slice(0, 1).toUpperCase()}</span>}
          </span>
          <div className="settings__account-text">
            <strong>{userName ?? 'Unknown user'}</strong>
            <span className="jg-muted">{isAdmin ? 'Administrator' : 'User'}</span>
          </div>
        </div>
        <Fact label="Server">{serverName ?? 'Jellyfin'}</Fact>
        <Fact label="Version">{serverVersion ?? 'Unknown'}</Fact>
        <Fact label="Address" wrap>
          {serverUrl ?? '-'}
        </Fact>
        <button type="button" className="settings__row settings__row--button" onClick={() => setEditServer(true)}>
          Change server address
        </button>
        <button type="button" className="settings__row settings__row--button settings__row--danger" onClick={() => setConfirm(true)}>
          Sign out
        </button>
      </Section>

      <Section title="Appearance">
        <div className="settings__row settings__row--stack">
          <GlassSettingsPicker className="settings__appearance" />
        </div>
      </Section>

      <Section
        title="Gestures"
        footer="Swipe left or right on Home, Search, Music and Downloads to move to the next tab, like WhatsApp. Also switches sections in Library and Requests. The tab bar always works."
      >
        <label className="settings__row settings__row--toggle">
          <span className="settings__label">
            Swipe between tabs
            <small className="jg-muted settings__hint">Turn off if swipes get in the way of scrolling rows.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="settings__switch"
            checked={gestures.swipeTabs}
            onChange={(e) => setGestures((p) => ({ ...p, swipeTabs: e.target.checked }))}
          />
        </label>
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
          <span className="settings__label">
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

      <Section
        title="Downloads"
        footer="Parallel connections download several parts of a file at once, which is much faster when a single connection is slow. If a server does not support it, the app falls back to one connection automatically."
      >
        <ListPicker<number>
          label="Parallel connections"
          title="Parallel connections per download"
          value={Math.max(MIN_CONNECTIONS, Math.min(MAX_CONNECTIONS, dlPrefs.connections))}
          options={CONNECTIONS}
          onChange={(v) => setDlPrefs((p) => ({ ...p, connections: v }))}
        />
        <label className="settings__row settings__row--toggle">
          <span className="settings__label">
            Keep downloading when screen is off
            <small className="jg-muted settings__hint">Plays a silent sound and shows a media notification while downloading so the browser does not freeze the app. Uses some battery.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="settings__switch"
            checked={dlPrefs.keepAlive !== false}
            onChange={(e) => setDlPrefs((p) => ({ ...p, keepAlive: e.target.checked }))}
          />
        </label>
      </Section>

      <ExternalPlayerSection />

      <IntegrationsSection />

      <Section title="Storage">
        <Link to="/downloads" className="settings__row settings__row--button">
          <span className="settings__label">Downloads</span>
          <span className="settings__value">Manage offline media</span>
          <Chevron />
        </Link>
      </Section>

      <Section title="About">
        <Fact label="App">
          {CLIENT_NAME} {CLIENT_VERSION}
        </Fact>
        <Fact label="Build">
          {__BUILD_ID__}
        </Fact>
        <Fact label="Built" wrap>
          {__BUILD_TIME__}
        </Fact>
        <Fact label="Device ID" wrap>
          {deviceId}
        </Fact>
        <Link to="/settings/diagnostics" className="settings__row settings__row--button">
          <span className="settings__label">Diagnostics</span>
          <span className="settings__value">Troubleshoot images</span>
          <Chevron />
        </Link>
      </Section>

      <ServerAddressSheet open={editServer} onClose={() => setEditServer(false)} />

      <GlassSheet open={confirm} onClose={() => !signingOut && setConfirm(false)} title="Sign out?" aria-label="Confirm sign out">
        <p className="jg-muted">You will need to enter your password again to sign back in.</p>
        <div className="settings__confirm">
          <GlassButton onClick={() => setConfirm(false)} disabled={signingOut}>
            Cancel
          </GlassButton>
          <GlassButton className="glass-button--danger" onClick={() => void signOut()} disabled={signingOut}>
            {signingOut ? 'Signing out...' : 'Sign out'}
          </GlassButton>
        </div>
      </GlassSheet>
    </div>
  );
}
