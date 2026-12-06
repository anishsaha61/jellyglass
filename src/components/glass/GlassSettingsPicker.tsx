// OWNER: glass design system agent. Drop-in appearance settings (glass mode + wallpaper) for a settings
// sheet/page. Persists via setGlassPreference() / setWallpaper().
import { forwardRef, type HTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlass, type GlassPreference, type Wallpaper } from '@/lib/glass';
import { GlassSegmented } from './GlassSegmented';

export type GlassSettingsPickerProps = HTMLAttributes<HTMLDivElement>;

const MODE_OPTIONS: ReadonlyArray<{ value: GlassPreference; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'liquid', label: 'Liquid' },
  { value: 'frosted', label: 'Frosted' },
  { value: 'solid', label: 'Solid' },
];
const WALLPAPER_OPTIONS: ReadonlyArray<{ value: Wallpaper; label: string }> = [
  { value: 'ambient', label: 'Ambient' },
  { value: 'aurora', label: 'Aurora' },
  { value: 'accent', label: 'Accent' },
  { value: 'plain', label: 'Plain' },
];
const MODE_NAME = { liquid: 'Liquid', frosted: 'Frosted', solid: 'Solid' } as const;

export const GlassSettingsPicker = forwardRef<HTMLDivElement, GlassSettingsPickerProps>(function GlassSettingsPicker(
  { className, ...rest },
  ref,
) {
  const g = useGlass();
  let hint: string;
  if (g.preference === 'auto') {
    hint = `Auto is using ${MODE_NAME[g.mode]} on this device.`;
    if (g.mode !== 'liquid' && !g.supportsRefraction) hint += ' Refraction needs a Chromium browser.';
    if (g.reducedTransparency) hint += ' Reduce Transparency is on.';
  } else if (g.preference === 'liquid' && g.mode !== 'liquid') {
    hint = 'This browser cannot render refraction, so Frosted is used instead.';
  } else if (g.preference === 'liquid') {
    hint = 'Glass bends the content behind it. Uses more GPU on older phones.';
  } else if (g.preference === 'frosted') {
    hint = 'Blurred glass without refraction. Lighter on battery.';
  } else {
    hint = 'Opaque surfaces, no blur or wallpaper. Best for readability and battery.';
  }

  return (
    <div ref={ref} className={cx('glass-settings-picker', className)} {...rest}>
      <div className="glass-settings-picker__group">
        <div className="glass-settings-picker__label" id="jg-glass-mode-label">
          Glass
        </div>
        <GlassSegmented
          aria-labelledby="jg-glass-mode-label"
          options={MODE_OPTIONS}
          value={g.preference}
          onChange={g.setPreference}
        />
        <div className="glass-settings-picker__hint">{hint}</div>
      </div>
      <div className="glass-settings-picker__group">
        <div className="glass-settings-picker__label" id="jg-wallpaper-label">
          Wallpaper
        </div>
        <GlassSegmented
          aria-labelledby="jg-wallpaper-label"
          options={WALLPAPER_OPTIONS}
          value={g.wallpaper}
          onChange={g.setWallpaper}
          disabled={g.mode === 'solid'}
        />
        {g.mode === 'solid' ? (
          <div className="glass-settings-picker__hint">Solid mode hides the wallpaper.</div>
        ) : null}
      </div>
    </div>
  );
});
