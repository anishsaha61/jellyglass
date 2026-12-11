// OWNER: pages agent. Debounced search with grouped results and recent searches (localStorage).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import type { BaseItemDto } from '@/api/types';
import { useApi } from '@/store/auth';
import { qk } from '@/lib/queryClient';
import { GlassInput } from '@/components/glass';
import { MediaCard, Row, StateMessage, type CardShape } from '@/components/media';
import { useDebounced } from '@/hooks/useDebounced';
import { useLocalStorageState } from '@/hooks/useLocalStorageState';
import { RequestSection } from '@/arr/RequestSection';
import { useTabActive } from '@/components/tabActivity';
import './Search.css';

const RECENT_KEY = 'jellyglass.recentSearches';
const MAX_RECENT = 8;

const GROUPS: Array<{ type: string; label: string; shape: CardShape }> = [
  { type: 'Movie', label: 'Movies', shape: 'poster' },
  { type: 'Series', label: 'Shows', shape: 'poster' },
  { type: 'Episode', label: 'Episodes', shape: 'thumb' },
  { type: 'MusicAlbum', label: 'Albums', shape: 'square' },
  { type: 'MusicArtist', label: 'Artists', shape: 'square' },
  { type: 'Audio', label: 'Songs', shape: 'square' },
];

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

export default function Search() {
  const api = useApi();
  const [sp, setSp] = useSearchParams();
  const [term, setTerm] = useState(sp.get('q') ?? '');
  const debounced = useDebounced(term.trim(), 300);
  const [recent, setRecent] = useLocalStorageState<string[]>(RECENT_KEY, [], isStringArray);
  // Focus the field when Search opens as the current tab (tap, deep link), not when it is mounted to peek in during a
  // swipe from a neighbour (that would pop the keyboard mid-gesture).
  const tabActive = useTabActive();
  const [focusOnMount] = useState(tabActive);

  // Keep the URL in sync (replace) so back/forward and shared links work.
  useEffect(() => {
    if ((new URLSearchParams(window.location.search).get('q') ?? '') === debounced) return;
    setSp(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (debounced) next.set('q', debounced);
        else next.delete('q');
        return next;
      },
      { replace: true },
    );
  }, [debounced, setSp]);

  const results = useQuery({
    queryKey: qk.search(debounced),
    queryFn: ({ signal }) => api.search(debounced, { limit: 150 }, signal),
    enabled: debounced.length >= 2,
  });

  const remember = useCallback(
    (q: string) => {
      const t = q.trim();
      if (t.length < 2) return;
      setRecent((prev) => [t, ...prev.filter((r) => r.toLowerCase() !== t.toLowerCase())].slice(0, MAX_RECENT));
    },
    [setRecent],
  );

  const grouped = useMemo(() => {
    const items = results.data?.Items ?? [];
    return GROUPS.map((g) => ({ ...g, items: items.filter((i: BaseItemDto) => i.Type === g.type) })).filter((g) => g.items.length);
  }, [results.data]);

  const searching = debounced.length >= 2;
  const pending = term.trim() !== debounced || results.isFetching;

  return (
    <div className="jg-page search">
      <h1 className="search__title">Search</h1>
      <form
        className="search__form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          remember(term);
        }}
      >
        <GlassInput
          type="search"
          aria-label="Search movies, shows, music"
          placeholder="Movies, shows, music..."
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          autoFocus={focusOnMount}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="search"
        />
      </form>

      {!searching && recent.length ? (
        <section className="search__recent" aria-label="Recent searches">
          <div className="search__recent-head">
            <h2>Recent</h2>
            <button type="button" className="link-button" onClick={() => setRecent([])}>
              Clear
            </button>
          </div>
          <ul className="search__recent-list">
            {recent.map((r) => (
              <li key={r}>
                <button type="button" className="chip glass glass--control" onClick={() => setTerm(r)}>
                  {r}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {!searching && !recent.length ? (
        <StateMessage title="Find something to watch or play" message="Type at least two characters to search your libraries." />
      ) : null}

      {searching && results.isError ? (
        <StateMessage
          tone="error"
          title="Search failed"
          message={results.error instanceof Error ? results.error.message : undefined}
          onRetry={() => void results.refetch()}
        />
      ) : null}

      {searching && results.isLoading ? (
        <>
          <Row title="Searching..." loading />
        </>
      ) : null}

      <div aria-live="polite" className="search__status jg-visually-hidden">
        {searching && !pending ? `${results.data?.Items.length ?? 0} results` : ''}
      </div>

      {searching && !results.isLoading && !results.isError && !grouped.length && !pending ? (
        <StateMessage title="No results" message={`Nothing matched "${debounced}".`} />
      ) : null}

      {grouped.map((g) => (
        <Row key={g.type} title={g.label} className="search__group">
          {g.items.map((item) => (
            <MediaCard key={item.Id} item={item} shape={g.shape} onNavigate={() => remember(debounced)} />
          ))}
        </Row>
      ))}

      {searching ? <RequestSection term={debounced} /> : null}
    </div>
  );
}
