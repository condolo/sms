/* ============================================================
   WrappedDeck — the story-card surface for a Wrapped recap.

   Data comes from GET /api/wrapped/student or /parent: one deck per
   child, cards already shaped { key, type, title, value, subtitle,
   shareable } by the server. This component only presents them:
     • one card at a time, tap/click or arrow key to advance,
       with a progress rail — the deck OPENS on its hero highlight
       (deck.heroKey / children[].heroKey, a card key or null),
       and that card alone gets the primary Share highlight and
       WhatsApp actions;
     • the cover and closing beats are private (shareable:false) and
       never offer a Share action;
     • a card with nothing to say is simply absent — the deck is
       never padded;
     • the family deck never ranks or compares children; each child's
       cards stay inside that child's section.

   390px-safe, fully keyboard-operable, reduced-motion respected.
   ============================================================ */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, MessageCircle, Sparkles, Users } from 'lucide-react';
import SharePreviewModal from './SharePreviewModal.jsx';
import { shares as sharesApi, wrapped as wrappedApi } from '@/api/client.js';

/* Card visual weight — the value is the headline, the subtitle the
   whisper. Kept presentational: every string is server-composed. */
function CardFace({ card, accent }) {
  return (
    <div className="flex h-full flex-col justify-center px-6 py-10 text-center">
      <p className="text-[11px] uppercase tracking-[0.16em] text-slate-400">{card.type}</p>
      <h3 className="mt-3 text-[26px] font-bold leading-snug text-slate-900">{card.title}</h3>
      {card.value ? (
        <p className="mt-4 text-[40px] font-bold leading-none" style={{ color: accent }}>{card.value}</p>
      ) : null}
      {card.subtitle ? <p className="mt-4 text-[13px] leading-relaxed text-slate-500">{card.subtitle}</p> : null}
    </div>
  );
}

/* The deck opens on its hero — the one highlight card the server named
   (deck.heroKey / children[].heroKey: a card key, or null when nothing
   qualifies). Falls back to the first card. */
function heroIndexOf(deck) {
  if (!deck?.heroKey) return 0;
  const i = (deck.cards || []).findIndex(c => c.key === deck.heroKey);
  return i >= 0 ? i : 0;
}

function Rail({ index, total }) {
  return (
    <div className="flex items-center gap-3 px-6 pt-4" aria-hidden="true">
      <div className="flex flex-1 gap-1">
        {Array.from({ length: total }, (_, i) => (
          <span key={i} className={"h-1 flex-1 rounded-full " + (i <= index ? 'bg-slate-700' : 'bg-slate-200')} />
        ))}
      </div>
      <span className="text-[11px] tabular-nums text-slate-400">{index + 1}/{total}</span>
    </div>
  );
}

export default function WrappedDeck({
  audience = 'student',
  school = null,
  consent = null,
  className = '',
}) {
  const [decks, setDecks] = useState(null);        // [{ studentId, childFirstName, cards, periodLabel }]
  const [periodLabel, setPeriodLabel] = useState('');
  const [childIdx, setChildIdx] = useState(0);
  const [cardIdx, setCardIdx] = useState(0);
  const [error, setError] = useState('');
  const [shareCard, setShareCard] = useState(null);   // the card being shared
  const [waBusy, setWaBusy] = useState(false);
  const waUrlCacheRef = useRef(new Map());   // one minted link per card per deck visit
  const [waError, setWaError] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = audience === 'parent'
          ? await wrappedApi.parent({ period: 'term' })
          : await wrappedApi.student({ period: 'term' });
        if (!alive) return;
        const payload = res.data;
        let built;
        if (audience === 'parent') {
          built = (payload.children || []).map(c => ({
            snapshotId: payload.id,
            studentId: c.studentId,
            childFirstName: c.childFirstName,
            childSurnameInitial: c.childSurnameInitial,
            cards: (c.cards || []).filter(Boolean),
            heroKey: c.heroKey ?? null,
          }));
          setPeriodLabel(payload.periodLabel || '');
        } else {
          const list = Array.isArray(payload.decks) ? payload.decks : [payload];
          built = list.map(d => ({
            snapshotId: d.id,
            studentId: d.subjectId,
            childFirstName: d.cards?.find(c => c.childFirstName)?.childFirstName || '',
            childSurnameInitial: d.cards?.find(c => c.childSurnameInitial)?.childSurnameInitial || '',
            cards: (d.cards || []).filter(Boolean),
            heroKey: d.heroKey ?? null,
          }));
          setPeriodLabel(payload.periodLabel || list[0]?.periodLabel || '');
        }
        setDecks(built);
        // The recap OPENS on its highlight card, not on the cover.
        setCardIdx(heroIndexOf(built[0]));
        setChildIdx(0);
      } catch (e) {
        if (alive) setError(e.message || 'Your recap could not be loaded.');
      }
    })();
    return () => { alive = false; };
  }, [audience]);

  const deck = decks?.[childIdx] || null;
  const cards = deck?.cards || [];
  const card = cards[cardIdx] || null;
  const accent = school?.primaryColor || '#0f766e';

  const advance = useCallback((step) => {
    setCardIdx(i => Math.max(0, Math.min(cards.length - 1, i + step)));
  }, [cards.length]);

  /* Keyboard: ←/→ move between cards, Tab still reaches every control. */
  const onKeyDown = useCallback((e) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); advance(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); advance(-1); }
  }, [advance]);

  const who = useMemo(() => {
    if (!deck) return '';
    const first = deck.childFirstName || '';
    const initial = deck.childSurnameInitial || '';
    return [first, initial].filter(Boolean).join(' ') || 'Your';
  }, [deck]);

  /* The hero is the one card the server named as the highlight — the deck
     opens on it. Only that card gets the primary share actions. */
  const isHero = !!(card && deck?.heroKey && card.key === deck.heroKey);

  /* WhatsApp deep link: the URL has to be minted first (a share is a real,
     expiring link, never a guess), so the anchor carries the fallback
     message and the click mints, then opens wa.me with the real url. */
  const waFallbackHref = 'https://wa.me/?text=' + encodeURIComponent('My Wrapped from Msingi');

  const shareHeroOnWhatsApp = async (e) => {
    e.preventDefault();
    if (waBusy || !deck?.snapshotId || !card) return;
    setWaBusy(true);
    setWaError('');
    try {
      const cacheKey = `${deck.snapshotId}:${card.key}:${card.studentId || deck?.studentId || ''}`;
      const cachedUrl = waUrlCacheRef.current.get(cacheKey);
      if (cachedUrl) {
        window.open('https://wa.me/?text=' + encodeURIComponent(cachedUrl), '_blank', 'noopener');
        return;
      }
      const res = await sharesApi.create({
        entityType: audience === 'parent' ? 'wrapped_parent' : 'wrapped_student',
        entityId: deck.snapshotId,
        audience: 'external_link',
        expiresIn: '7d',
        include: { name: true, photo: false },
        cardKey: card.key,
        meta: { cardKey: card.key, source: 'wrapped-deck', audience, studentId: card.studentId || deck?.studentId || null },
      });
      const url = res?.data?.url;
      if (!url) throw new Error('The link could not be created.');
      waUrlCacheRef.current.set(cacheKey, url);
      window.open('https://wa.me/?text=' + encodeURIComponent(url), '_blank', 'noopener');
    } catch (err) {
      setWaError(err.message || 'The link could not be created.');
    } finally {
      setWaBusy(false);
    }
  };

  if (error) {
    return (
      <div className={"rounded-2xl border border-slate-200 bg-white px-5 py-8 text-center " + className} role="alert">
        <p className="text-[13px] text-slate-600">{error}</p>
        <button type="button" onClick={() => setError('')}
          className="mt-3 rounded-lg border border-slate-200 px-3 py-1.5 text-[12px] font-semibold text-slate-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500">
          Try again
        </button>
      </div>
    );
  }

  if (decks === null) {
    return (
      <div className={"rounded-2xl border border-slate-200 bg-white px-5 py-16 text-center " + className}>
        <Sparkles size={18} className="mx-auto text-slate-300" />
        <p className="mt-2 text-[13px] text-slate-400">Loading your recap…</p>
      </div>
    );
  }

  if (!decks.length || !cards.length) {
    return (
      <div className={"rounded-2xl border border-slate-200 bg-white px-5 py-12 text-center " + className}>
        <Sparkles size={20} className="mx-auto text-slate-300" />
        <p className="mt-3 text-[14px] font-semibold text-slate-600">Nothing to recap yet</p>
        <p className="mt-1 text-[12px] text-slate-400">
          Once there is attendance, published marks or merits for this period, your cards will appear here.
        </p>
      </div>
    );
  }

  return (
    <div className={className}>
      {/* ── child switch (family decks only; never a comparison) ── */}
      {audience === 'parent' && decks.length > 1 && (
        <div className="mb-3 flex items-center gap-2 overflow-x-auto pb-1">
          <Users size={13} className="shrink-0 text-slate-400" />
          {decks.map((d, i) => (
            <button
              key={d.studentId || i}
              type="button"
              onClick={() => { setChildIdx(i); setCardIdx(heroIndexOf(d)); }}
              aria-current={i === childIdx ? 'true' : undefined}
              className={"shrink-0 rounded-full px-3 py-1.5 text-[12px] font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 " + (
                i === childIdx ? 'bg-slate-800 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              )}
            >
              {d.childFirstName || 'Child'}
            </button>
          ))}
        </div>
      )}

      <div
        className="relative overflow-hidden rounded-2xl border border-slate-200 bg-white"
        style={{ minHeight: 320 }}
        onKeyDown={onKeyDown}
        tabIndex={0}
        role="group"
        aria-label={(isHero ? 'Highlight card ' : 'Recap card ') + (cardIdx + 1) + ' of ' + cards.length}
      >
        <Rail index={cardIdx} total={cards.length} />

        {/* the card face */}
        <button
          type="button"
          onClick={() => advance(1)}
          className="block w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500"
          aria-label={(cardIdx < cards.length - 1 ? 'Next card' : 'Restart from the first card') + ' — ' + (card?.title || 'recap')}
        >
          {card ? <CardFace card={card} accent={accent} /> : null}
        </button>

        {/* the hero's primary actions: a full Share highlight button plus the
            WhatsApp deep link. Quiet elsewhere — every other card keeps only
            the small per-card Share. */}
        {isHero && (
          <div className="border-t border-slate-100 px-6 pt-3 pb-1">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-center">
              <button
                type="button"
                onClick={() => setShareCard(card)}
                className="flex items-center justify-center gap-1.5 rounded-xl bg-teal-600 px-4 py-2.5 text-[13px] font-semibold text-white hover:bg-teal-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                <Sparkles size={14} />
                Share highlight
              </button>
              <a
                href={waFallbackHref}
                onClick={shareHeroOnWhatsApp}
                aria-disabled={waBusy || undefined}
                className="flex items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                <MessageCircle size={14} className={waBusy ? 'opacity-50' : undefined} />
                {waBusy ? 'Opening WhatsApp…' : 'Share on WhatsApp'}
              </a>
            </div>
            {waError && (
              <p role="alert" className="mt-2 text-center text-[11px] text-red-600">{waError}</p>
            )}
          </div>
        )}

        {/* per-card footer: whose card it is, and Share when the server
            marked it shareable */}
        <div className="flex items-center justify-between gap-2 border-t border-slate-100 px-6 py-3">
          <p className="text-[11px] text-slate-400 truncate">
            {who ? who + ' · ' : ''}{periodLabel}
          </p>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => advance(-1)}
              disabled={cardIdx === 0}
              aria-label="Previous card"
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-30 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              onClick={() => advance(1)}
              disabled={cardIdx >= cards.length - 1}
              aria-label="Next card"
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 disabled:opacity-30 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              <ChevronRight size={15} />
            </button>
            {card?.shareable && deck?.studentId && (
              <button
                type="button"
                onClick={() => setShareCard(card)}
                aria-label={"Share the " + (card.title || 'recap') + " card"}
                className="ml-1 flex items-center gap-1 rounded-full border border-teal-200 bg-teal-50 px-3 py-1.5 text-[11px] font-semibold text-teal-700 hover:bg-teal-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                <Sparkles size={11} />
                Share
              </button>
            )}
          </div>
        </div>
      </div>

      {shareCard && (
        <SharePreviewModal
          open={!!shareCard}
          onClose={() => setShareCard(null)}
          entityType={audience === 'parent' ? 'wrapped_parent' : 'wrapped_student'}
          entityId={deck.snapshotId}
          cardKey={shareCard.key}
          variant="wrapped"
          card={{
            title: shareCard.title,
            value: shareCard.value,
            subtitle: shareCard.subtitle,
            visual: shareCard.visual,
            who,
            periodLabel,
          }}
          school={school}
          consent={consent}
          meta={{ cardKey: shareCard.key, source: 'wrapped-deck', audience, studentId: shareCard.studentId || deck?.studentId || null }}
        />
      )}
    </div>
  );
}