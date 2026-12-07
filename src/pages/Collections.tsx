// OWNER: pages agent. All of the user's collections (BoxSets). Cards open /collection/:id.
import { PosterGrid, SkeletonGrid, StateMessage } from '@/components/media';
import { useBoxSets } from '@/hooks/useCollections';
import { GlassHeaderSurface } from '@/components/glass/GlassHeaderSurface';
import { useAmbientFromItem } from '@/hooks/useAmbientFromItem';
import './Library.css';

export default function Collections() {
  const q = useBoxSets();
  const items = q.data?.Items ?? [];
  useAmbientFromItem(q.isLoading ? undefined : (items[0] ?? null));
  return (
    <div className="jg-page library">
      <div className="library__bar">
        <GlassHeaderSurface />
        <div className="library__heading">
          <h1 className="library__title">Collections</h1>
          {q.data ? (
            <span className="jg-muted library__count">
              {items.length} {items.length === 1 ? 'collection' : 'collections'}
            </span>
          ) : null}
        </div>
      </div>
      <div className="library__body">
        {q.isError ? (
          <StateMessage
            tone="error"
            title="Couldn't load collections"
            message={q.error instanceof Error ? q.error.message : undefined}
            onRetry={() => void q.refetch()}
          />
        ) : q.isLoading ? (
          <SkeletonGrid shape="poster" />
        ) : (
          <PosterGrid items={items} shape="poster" empty={<StateMessage title="No collections yet" message="Collections you create in Jellyfin show up here." />} />
        )}
      </div>
    </div>
  );
}
