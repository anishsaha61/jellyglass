// OWNER: video player agent. Round control styled like the tab bar (navglass.css).
//  - default: a plain tab-like button inside a `.glass-float` group (ink + press gel). `bubble` adds the selection-bubble
//    material (rim + translucent fill + bead), `accent` the accent-tinted primary variant. These are NOT lenses (a lens
//    inside a backdrop-filtered parent has nothing to bend).
//  - `float`: the button IS a floating group (own lens, same engine): used for the stand-alone top-left Back control.
import { forwardRef, useRef, type ButtonHTMLAttributes } from 'react';
import { cx } from '@/lib/cx';
import { useGlassFloat } from '@/lib/glass/useGlassFloat';
import { useMergedRef } from '@/components/glass/useMergedRef';

export interface PlayerButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  bubble?: boolean;
  accent?: boolean;
  float?: boolean;
  /** Only for `float`: lens while true. */
  active?: boolean;
}

export const PlayerButton = forwardRef<HTMLButtonElement, PlayerButtonProps>(function PlayerButton(
  { className, bubble, accent, float, active = true, type = 'button', ...rest },
  ref,
) {
  const local = useRef<HTMLButtonElement | null>(null);
  const setRef = useMergedRef(ref, local);
  const lensRef = float ? local : { current: null };
  useGlassFloat(lensRef, active);
  return (
    <button
      ref={setRef}
      type={type}
      className={cx(
        'glass-orb',
        'glass-press',
        float && 'glass-float glass-float--dark',
        (bubble || accent) && 'glass-bubble',
        accent && 'glass-bubble--accent',
        className,
      )}
      {...rest}
    />
  );
});
