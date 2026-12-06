// OWNER: pages agent. Cast & crew row; names link to a search for that person.
import { onImgError } from '@/store/imageErrors';
import { Link } from 'react-router-dom';
import type { BaseItemPerson } from '@/api/types';
import { api } from '@/api/jellyfin';
import { Row } from './Row';

export function CastRow({ people, title = 'Cast & Crew' }: { people: BaseItemPerson[]; title?: string }) {
  const list = people.filter((p) => p.Name).slice(0, 30);
  if (!list.length) return null;
  return (
    <Row title={title} className="cast-row">
      {list.map((p, i) => {
        const src = api.personImageUrl(p.Id, p.PrimaryImageTag, { maxWidth: 240 });
        return (
          <Link
            key={`${p.Id}-${i}`}
            to={`/search?q=${encodeURIComponent(p.Name)}`}
            className="cast"
            aria-label={`${p.Name}${p.Role ? ` as ${p.Role}` : p.Type ? `, ${p.Type}` : ''}`}
          >
            <span className="cast__avatar">
              <span className="cast__initial" aria-hidden="true">
                {p.Name.slice(0, 1)}
              </span>
              {src ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={onImgError} /> : null}
            </span>
            <span className="cast__name">{p.Name}</span>
            <span className="cast__role">{p.Role || p.Type || ''}</span>
          </Link>
        );
      })}
    </Row>
  );
}
