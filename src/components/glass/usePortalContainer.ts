// OWNER: glass design system agent. Where overlays (sheets, menus, toasts) should portal to.
// Element fullscreen renders ONLY the fullscreen element's subtree (it sits in the browser's top layer),
// so an overlay portaled to <body> is invisible while e.g. the video player is fullscreen. This hook
// returns the current fullscreen element (when it can hold children) and <body> otherwise, and updates
// on fullscreenchange so the overlay is re-parented as the user enters / leaves fullscreen.
import { useEffect, useState } from 'react';

type FsDocument = Document & { webkitFullscreenElement?: Element | null };

const LEAF = 'video,audio,img,iframe,canvas,embed,object,input,textarea,select';

function pick(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const d = document as FsDocument;
  const fs = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (fs instanceof HTMLElement && fs !== document.documentElement && fs !== document.body && !fs.matches(LEAF)) return fs;
  return document.body;
}

export function usePortalContainer(): HTMLElement | null {
  const [el, setEl] = useState<HTMLElement | null>(pick);
  useEffect(() => {
    const update = () => setEl(pick());
    update();
    document.addEventListener('fullscreenchange', update);
    document.addEventListener('webkitfullscreenchange', update);
    return () => {
      document.removeEventListener('fullscreenchange', update);
      document.removeEventListener('webkitfullscreenchange', update);
    };
  }, []);
  return el;
}
