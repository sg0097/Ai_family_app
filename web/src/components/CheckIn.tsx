import { fmtAgo } from '../format';
import { useApi } from '../hooks';
import type { CheckIns } from '../types';
import { Icon } from './Icon';

const ANSWER: Record<string, { word: string; icon: 'smile' | 'meh' | 'frown' }> = {
  good: { word: 'Good', icon: 'smile' },
  okay: { word: 'Okay', icon: 'meh' },
  low: { word: 'Not so good', icon: 'frown' },
};

/** The last few check-ins and how they were answered. */
export function RecentCheckIns({ parentId, parentName, version }: { parentId: string; parentName: string; version: number }) {
  const { data } = useApi<CheckIns>(`/parents/${parentId}/check-ins?v=${version}`, 15000);
  const recent = data?.recent.slice(0, 3) ?? [];
  if (!recent.length) return null;
  return (
    <ul className="checkins">
      {recent.map((c) => (
        <li key={c.id}>
          <span className="small">“{c.text}”{c.voice && <span className="tiny"> · with voice</span>}</span>
          {c.answer ? (
            <span className={`ci-answer ${c.answer}`}><Icon name={ANSWER[c.answer].icon} size={14} /> {ANSWER[c.answer].word}</span>
          ) : (
            <span className="tiny">Sent {fmtAgo(c.createdAt)} · waiting for {parentName}</span>
          )}
        </li>
      ))}
    </ul>
  );
}
