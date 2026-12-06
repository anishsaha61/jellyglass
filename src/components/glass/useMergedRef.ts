// OWNER: glass design system agent. Merge a forwarded ref with a local one.
import { useCallback, type ForwardedRef, type MutableRefObject } from 'react';

export function useMergedRef<T>(forwarded: ForwardedRef<T>, local: MutableRefObject<T | null>): (node: T | null) => void {
  return useCallback(
    (node: T | null) => {
      local.current = node;
      if (typeof forwarded === 'function') forwarded(node);
      else if (forwarded) forwarded.current = node;
    },
    [forwarded, local],
  );
}

/** `lens` prop helper: true -> default preset, string -> preset or "bezel/scale/blur", false -> none. */
export function lensAttr(lens: boolean | string | undefined, fallback: string): string | undefined {
  if (lens === false || lens === undefined) return undefined;
  return lens === true ? fallback : lens;
}
