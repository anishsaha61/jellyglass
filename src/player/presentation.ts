// OWNER: video player agent.
// Fullscreen (incl. iOS webkitEnterFullscreen), Picture-in-Picture and AirPlay helpers.
import { useCallback, useEffect, useState, type RefObject } from 'react';

type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsFullscreen?: boolean;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: 'inline' | 'picture-in-picture' | 'fullscreen') => void;
  webkitPresentationMode?: string;
  webkitShowPlaybackTargetPicker?: () => void;
};
type WebkitElement = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void };
type WebkitDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
  webkitFullscreenEnabled?: boolean;
};

function fullscreenElement(): Element | null {
  const d = document as WebkitDocument;
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
}

export function usePresentation(containerRef: RefObject<HTMLElement>, videoRef: RefObject<HTMLVideoElement>) {
  const [isFullscreen, setFullscreen] = useState(false);
  const [isPip, setPip] = useState(false);
  const [airplayAvailable, setAirplayAvailable] = useState(false);

  const pipSupported =
    typeof document !== 'undefined' &&
    ((document.pictureInPictureEnabled ?? false) ||
      (typeof HTMLVideoElement !== 'undefined' && 'webkitSupportsPresentationMode' in HTMLVideoElement.prototype));

  useEffect(() => {
    const v = videoRef.current as WebkitVideo | null;
    const onFs = () => setFullscreen(Boolean(fullscreenElement()) || Boolean(v?.webkitDisplayingFullscreen));
    const onEnterPip = () => setPip(true);
    const onLeavePip = () => setPip(false);
    const onPresentation = () => setPip(v?.webkitPresentationMode === 'picture-in-picture');
    const onAirplay = (e: Event) => setAirplayAvailable((e as Event & { availability?: string }).availability === 'available');
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    v?.addEventListener('webkitbeginfullscreen', onFs);
    v?.addEventListener('webkitendfullscreen', onFs);
    v?.addEventListener('enterpictureinpicture', onEnterPip);
    v?.addEventListener('leavepictureinpicture', onLeavePip);
    v?.addEventListener('webkitpresentationmodechanged', onPresentation);
    const hasAirplay = typeof window !== 'undefined' && 'WebKitPlaybackTargetAvailabilityEvent' in window;
    if (hasAirplay) v?.addEventListener('webkitplaybacktargetavailabilitychanged', onAirplay);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
      v?.removeEventListener('webkitbeginfullscreen', onFs);
      v?.removeEventListener('webkitendfullscreen', onFs);
      v?.removeEventListener('enterpictureinpicture', onEnterPip);
      v?.removeEventListener('leavepictureinpicture', onLeavePip);
      v?.removeEventListener('webkitpresentationmodechanged', onPresentation);
      if (hasAirplay) v?.removeEventListener('webkitplaybacktargetavailabilitychanged', onAirplay);
    };
  }, [videoRef]);

  const toggleFullscreen = useCallback(async () => {
    const d = document as WebkitDocument;
    const el = containerRef.current as WebkitElement | null;
    const v = videoRef.current as WebkitVideo | null;
    try {
      if (fullscreenElement()) {
        if (d.exitFullscreen) await d.exitFullscreen();
        else await d.webkitExitFullscreen?.();
        try {
          screen.orientation?.unlock?.();
        } catch {
          /* ignore */
        }
        return;
      }
      if (el?.requestFullscreen && (d.fullscreenEnabled ?? true)) {
        await el.requestFullscreen({ navigationUI: 'hide' });
      } else if (el?.webkitRequestFullscreen && d.webkitFullscreenEnabled) {
        await el.webkitRequestFullscreen();
      } else if (v?.webkitEnterFullscreen) {
        // iPhone: only the <video> element itself can go fullscreen (native controls take over).
        if (v.webkitDisplayingFullscreen) v.webkitExitFullscreen?.();
        else v.webkitEnterFullscreen();
        return;
      }
      // Best effort: landscape on phones.
      try {
        const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
        await o.lock?.('landscape');
      } catch {
        /* not supported / not allowed */
      }
    } catch {
      // Fullscreen API refused (e.g. iOS Safari with element fullscreen disabled): try the video.
      v?.webkitEnterFullscreen?.();
    }
  }, [containerRef, videoRef]);

  const togglePip = useCallback(async () => {
    const v = videoRef.current as WebkitVideo | null;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled && typeof v.requestPictureInPicture === 'function') {
        await v.requestPictureInPicture();
      } else if (v.webkitSupportsPresentationMode?.('picture-in-picture') && v.webkitSetPresentationMode) {
        v.webkitSetPresentationMode(v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
      }
    } catch {
      /* user gesture / not allowed */
    }
  }, [videoRef]);

  const showAirplay = useCallback(() => {
    (videoRef.current as WebkitVideo | null)?.webkitShowPlaybackTargetPicker?.();
  }, [videoRef]);

  return { isFullscreen, isPip, pipSupported, airplayAvailable, toggleFullscreen, togglePip, showAirplay };
}
