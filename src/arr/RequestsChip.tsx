// OWNER: arr integration. "Requests" chip for the Home library chips row, with the download-queue count as a badge.
// Hidden offline and when neither Radarr nor Sonarr is configured.
import { Link } from 'react-router-dom';
import { useArrAvailable, useQueueCount } from './hooks';
import './arr.css';

export function RequestsChip() {
  const { any } = useArrAvailable();
  if (!any) return null;
  return <ChipInner />;
}

function ChipInner() {
  const count = useQueueCount();
  return (
    <Link to="/requests" className="chip glass glass--control arr-chip" aria-label={count > 0 ? `Requests, ${count} downloading` : 'Requests'}>
      Requests
      {count > 0 ? (
        <span className="arr-badge" aria-hidden="true">
          {count > 99 ? '99+' : count}
        </span>
      ) : null}
    </Link>
  );
}
