// OWNER: music/offline agent. Inline SVG icons used by the music and offline UIs (kept local to avoid touching foundation's icons.tsx).
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement>;
const base = {
  width: 24,
  height: 24,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};
const solid = { ...base, fill: 'currentColor', stroke: 'none' };

export const PlayGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" />
  </svg>
);
export const PauseGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <rect x="6" y="4" width="4.5" height="16" rx="1.2" />
    <rect x="13.5" y="4" width="4.5" height="16" rx="1.2" />
  </svg>
);
export const NextGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <path d="M5 5.2v13.6a.9.9 0 0 0 1.4.75l9.6-6.8a.9.9 0 0 0 0-1.5L6.4 4.45A.9.9 0 0 0 5 5.2z" />
    <rect x="17" y="4.5" width="2.8" height="15" rx="1.2" />
  </svg>
);
export const PrevGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <path d="M19 5.2v13.6a.9.9 0 0 1-1.4.75l-9.6-6.8a.9.9 0 0 1 0-1.5l9.6-6.8A.9.9 0 0 1 19 5.2z" />
    <rect x="4.2" y="4.5" width="2.8" height="15" rx="1.2" />
  </svg>
);
export const ShuffleGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5" />
  </svg>
);
export const RepeatGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="m17 2 4 4-4 4" />
    <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
    <path d="m7 22-4-4 4-4" />
    <path d="M21 13v1a4 4 0 0 1-4 4H3" />
  </svg>
);
export const RepeatOneGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="m17 2 4 4-4 4" />
    <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
    <path d="m7 22-4-4 4-4" />
    <path d="M21 13v1a4 4 0 0 1-4 4H3" />
    <path d="M11 10h1v4" />
  </svg>
);
export const QueueGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M3 6h13M3 12h13M3 18h9" />
    <path d="m17 15 5 3-5 3z" fill="currentColor" />
  </svg>
);
export const ChevronDownGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="m6 9 6 6 6-6" />
  </svg>
);
export const CloseGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
);
export const GripGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <circle cx="9" cy="6" r="1.6" />
    <circle cx="15" cy="6" r="1.6" />
    <circle cx="9" cy="12" r="1.6" />
    <circle cx="15" cy="12" r="1.6" />
    <circle cx="9" cy="18" r="1.6" />
    <circle cx="15" cy="18" r="1.6" />
  </svg>
);
export const MoreGlyph = (p: P) => (
  <svg {...solid} {...p}>
    <circle cx="12" cy="5" r="1.8" />
    <circle cx="12" cy="12" r="1.8" />
    <circle cx="12" cy="19" r="1.8" />
  </svg>
);
export const TrashGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" />
  </svg>
);
export const CheckGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="m5 12.5 4.5 4.5L19 7" />
  </svg>
);
export const NoteGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M9 18V5l12-2v13" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="16" r="3" />
  </svg>
);
export const VolumeGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M11 5 6 9H3v6h3l5 4z" />
    <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
  </svg>
);
export const DownloadGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M12 3v12m0 0-4-4m4 4 4-4M4 21h16" />
  </svg>
);
export const WifiOffGlyph = (p: P) => (
  <svg {...base} {...p}>
    <path d="M2 2l20 20M8.5 16.4a5 5 0 0 1 7 0M2 8.8a15 15 0 0 1 4.2-2.6M10.7 5.1A15 15 0 0 1 22 8.8M5 12.9a10 10 0 0 1 5.2-2.8M13.7 10.2A10 10 0 0 1 19 12.9M12 20h.01" />
  </svg>
);
export const FilmGlyph = (p: P) => (
  <svg {...base} {...p}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" />
  </svg>
);
