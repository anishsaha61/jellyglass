// OWNER: glass design system agent.
// Public surface of the glass design system. Names and prop contracts are STABLE:
// other agents import from '@/components/glass'. Add optional props / new components freely.
import '@/styles/glass/glass.css';
import '@/styles/glass/surfaces.css';

export { GlassPanel, type GlassPanelProps } from './GlassPanel';
export { GlassButton, type GlassButtonProps } from './GlassButton';
export { GlassTabBar, type GlassTabBarProps } from './GlassTabBar';
export { GlassFloat, type GlassFloatProps } from './GlassFloat';
export { GlassCard, type GlassCardProps } from './GlassCard';
export { GlassSlider, type GlassSliderProps } from './GlassSlider';
export { GlassSheet, type GlassSheetProps } from './GlassSheet';
export { GlassInput, type GlassInputProps } from './GlassInput';

// Added by the glass design system (liquid glass port)
export { GlassBackdrop, type GlassBackdropProps } from './GlassBackdrop';
export {
  GlassMenu,
  GlassMenuItem,
  GlassMenuSeparator,
  type GlassMenuProps,
  type GlassMenuItemProps,
} from './GlassMenu';
export { GlassToast, type GlassToastProps } from './GlassToast';
export { GlassChip, type GlassChipProps } from './GlassChip';
export { GlassSegmented, type GlassSegmentedProps, type GlassSegmentedOption } from './GlassSegmented';
export { GlassSettingsPicker, type GlassSettingsPickerProps } from './GlassSettingsPicker';

// Engine hooks re-exported for convenience (also available from '@/lib/glass').
export {
  useGlass,
  useLens,
  setGlassPreference,
  getGlassPreference,
  setWallpaper,
  type GlassMode,
  type GlassPreference,
  type Wallpaper,
} from '@/lib/glass';
