import { useSearchParams } from 'react-router-dom';
import { VoiceArchive } from '../../components/VoiceArchive';
import { useParent } from './ParentDashboard';
import { ChatTab } from './ChatTab';
import { Records } from './Records';
import { TrendsTab } from './TrendsTab';

/** Detail for those who want it: charts, every record, the WhatsApp messages and every voice note. */
export function HistoryPage() {
  const { id, today } = useParent();
  // ?view=messages lets other pages link straight to a view.
  const [params, setParams] = useSearchParams();
  const view = (['charts', 'records', 'messages', 'voices'] as const).find((v) => v === params.get('view')) ?? 'charts';
  const setView = (v: string) => setParams(v === 'charts' ? {} : { view: v }, { replace: true });
  return (
    <div className="stack">
      <div className="segmented" role="tablist" aria-label="History view">
        {([['charts', 'Charts'], ['records', 'All records'], ['messages', 'Messages'], ['voices', 'Voices']] as const).map(([v, label]) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{label}</button>
        ))}
      </div>
      {view === 'charts' && <TrendsTab />}
      {view === 'records' && <Records />}
      {view === 'messages' && <ChatTab />}
      {view === 'voices' && <VoiceArchive parentId={id} parentName={today.parent.name} timeZone={today.parent.timezone} />}
    </div>
  );
}
