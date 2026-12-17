/* ============================================================
   Teacher Wrapped — private story deck (plan Phase 3)

   Route: /wrapped/teacher — one card at a time, tap to advance.
   Private framing throughout: this is "your teaching year", never a
   ranking, never another teacher's numbers. Empty and denied states
   are first-class: a teacher with no wrapped data yet gets a calm
   empty state, not a broken deck.
   ============================================================ */
import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Lock, ChevronLeft, ChevronRight, Sparkles } from 'lucide-react';
import { _get } from '@/api/client.js';

const CARD_VISUALS = {
  classes: '🎓', register: '📋', marks: '✏️', reports: '📄', merit: '🏅',
  messages: '💬', trend: '📈', attendance: '✅', house: '🏠',
};

function DeckProgress({ index, total }) {
  return (
    <div
      className="flex gap-1.5"
      role="progressbar"
      aria-valuenow={index + 1}
      aria-valuemin={1}
      aria-valuemax={total}
      aria-label={`Card ${index + 1} of ${total}`}
    >
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={`h-1.5 flex-1 rounded-full transition-colors duration-200 ${
            i <= index ? 'bg-slate-900' : 'bg-slate-200'
          }`}
        />
      ))}
    </div>
  );
}

function DeckCard({ card }) {
  const visual = CARD_VISUALS[card.visual] || '✨';
  return (
    <div className="flex flex-col items-center justify-center gap-5 px-8 py-14 text-center">
      <span className="text-5xl select-none" aria-hidden="true">{visual}</span>
      <p className="text-sm font-medium uppercase tracking-widest text-slate-400">{card.title}</p>
      <p className="text-6xl font-semibold tracking-tight text-slate-900">
        {card.value}
        {card.unit === '%' ? <span className="text-3xl align-top">%</span> : null}
        {card.unit === 'points' ? <span className="ml-2 text-2xl text-slate-400">pts</span> : null}
      </p>
      {card.subtitle ? <p className="max-w-sm text-sm text-slate-500">{card.subtitle}</p> : null}
    </div>
  );
}

function DeckCover({ cover, period }) {
  return (
    <div className="flex flex-col items-center justify-center gap-4 px-8 py-14 text-center">
      <Sparkles size={32} className="text-amber-400" aria-hidden="true" />
      <h2 className="text-3xl font-semibold tracking-tight text-slate-900">{cover?.title || 'Your teaching year'}</h2>
      <p className="text-sm text-slate-500">{cover?.subtitle || period?.termName || 'This academic year'}</p>
      {cover?.private ? (
        <p className="flex items-center gap-1.5 rounded-full bg-slate-100 px-3 py-1 text-xs text-slate-500">
          <Lock size={12} aria-hidden="true" /> Private — only you can see this
        </p>
      ) : null}
    </div>
  );
}

export default function TeacherWrappedPage() {
  const [periodType, setPeriodType] = useState('term');
  const [index, setIndex] = useState(0);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['wrapped', 'teacher', periodType],
    queryFn: () => _get('/wrapped/teacher/me', { periodType }),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const deck = data?.data;
  const cards = deck?.cards ?? [];
  const maxIndex = cards.length;                       // + 1 for the cover
  const clamped = Math.min(index, maxIndex);

  const next = useCallback(() => setIndex(i => Math.min(i + 1, maxIndex)), [maxIndex]);
  const prev = useCallback(() => setIndex(i => Math.max(i - 1, 0)), [maxIndex]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); next(); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); prev(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, prev]);

  useEffect(() => { setIndex(0); }, [periodType]);

  const denied = isError && (error?.status === 403);
  const busy = isLoading;

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="mx-auto max-w-xl px-4 py-8">
        <header className="mb-5 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-slate-900">Wrapped</h1>
            <p className="text-xs text-slate-500">Your teaching year, in cards</p>
          </div>
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs">
            {['term', 'year'].map(p => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriodType(p)}
                aria-pressed={periodType === p}
                className={`rounded-md px-3 py-1.5 capitalize transition-colors ${
                  periodType === p ? 'bg-slate-900 text-white' : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                {p}
              </button>
            ))}
          </div>
        </header>

        {busy ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-16 text-center text-sm text-slate-400">
            Building your deck…
          </div>
        ) : denied ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center">
            <Lock size={20} className="mx-auto mb-3 text-slate-300" aria-hidden="true" />
            <h2 className="text-base font-medium text-slate-900">Teacher recaps are switched off</h2>
            <p className="mt-1 text-sm text-slate-500">
              Your school has turned teacher recaps off. Ask an administrator if you think that is a mistake.
            </p>
          </div>
        ) : isError ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center text-sm text-slate-500">
            Something went wrong loading your deck. Please try again in a moment.
          </div>
        ) : cards.length === 0 ? (
          <div className="rounded-2xl border border-slate-200 bg-white p-10 text-center">
            <Sparkles size={20} className="mx-auto mb-3 text-slate-300" aria-hidden="true" />
            <h2 className="text-base font-medium text-slate-900">Nothing to wrap yet</h2>
            <p className="mt-1 text-sm text-slate-500">
              Once you have taken registers, entered marks or answered parents this year,
              your cards will appear here.
            </p>
          </div>
        ) : (
          <section
            className="overflow-hidden rounded-2xl border border-slate-200 bg-white"
            aria-live="polite"
          >
            <div className="px-5 pt-5">
              <DeckProgress index={clamped} total={maxIndex + 1} />
            </div>
            <div
              className="cursor-pointer select-none"
              role="button"
              tabIndex={0}
              onClick={next}
              onKeyDown={(e) => { if (e.key === 'Enter') next(); }}
              aria-label="Next card"
            >
              {clamped === 0
                ? <DeckCover cover={deck.cover} period={deck.period} />
                : <DeckCard card={cards[clamped - 1]} />}
            </div>
            <footer className="flex items-center justify-between border-t border-slate-100 px-5 py-3">
              <button
                type="button"
                onClick={prev}
                disabled={clamped === 0}
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-slate-500 transition-colors hover:text-slate-900 disabled:opacity-30 disabled:hover:text-slate-500"
              >
                <ChevronLeft size={14} aria-hidden="true" /> Back
              </button>
              <span className="text-xs text-slate-400">
                {clamped + 1} / {maxIndex + 1}
              </span>
              <button
                type="button"
                onClick={next}
                disabled={clamped === maxIndex}
                className="flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-slate-500 transition-colors hover:text-slate-900 disabled:opacity-30 disabled:hover:text-slate-500"
              >
                Next <ChevronRight size={14} aria-hidden="true" />
              </button>
            </footer>
          </section>
        )}

        {deck?.cached ? (
          <p className="mt-3 text-center text-[11px] text-slate-400">Saved recap — refreshes when new data arrives</p>
        ) : null}
      </div>
    </div>
  );
}
