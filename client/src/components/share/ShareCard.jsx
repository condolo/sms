/* ============================================================
   ShareCard — the image a share link carries.

   This is a POSTER, not a printout. Three identities:
     report      — school colour, ring gauge, top subjects
     achievement — gold medal, ribbon, confetti
     wrapped     — house colour, oversized number, day dots

   Formats: story (360x640 -> 1080x1920 at 3x) and square
   (540x540 -> 1080x1080 at 2x). Deterministic, no live DOM scrape.

   The school's LOGO is used — never a single-letter badge. If the
   school has no logo, the wordmark carries the band alone.
   ============================================================ */
import { forwardRef } from 'react';

const STORY = { w: 360, h: 640 };
const SQUARE = { w: 540, h: 540 };

function fmtPct(v) {
  if (v == null || v === '') return null;
  /* Strip everything but digits and dots, then require something left: an
     em dash or a hyphen used as "no value" must stay null, not become 0
     (Number('') is 0, which used to print "0%" and a zero-width bar). */
  const cleaned = String(v).replace(/[^0-9.]/g, '');
  if (!cleaned || cleaned === '.') return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

/* ── school identity ─────────────────────────────────────────── */
function Logo({ school, size = 38 }) {
  if (!school?.logoUrl) return null;
  return (
    <span
      className="flex shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white shadow-sm"
      style={{ width: size, height: size }}
    >
      <img
        src={school.logoUrl}
        alt=""
        className="h-full w-full object-contain p-1"
        onError={(e) => { e.currentTarget.parentElement.style.display = 'none'; }}
      />
    </span>
  );
}

function Band({ school, right = null, dark = false }) {
  return (
    <div className="relative z-10 flex items-center gap-2.5 px-5 pt-5">
      <Logo school={school} />
      <div className="min-w-0 flex-1">
        <p className={`line-clamp-2 text-[10px] font-bold leading-[1.15] ${dark ? 'text-slate-800' : 'text-white'}`}>
          {school?.name || 'School'}
        </p>
        <p className={`mt-0.5 truncate text-[8px] leading-tight ${dark ? 'text-slate-500' : 'text-white/65'}`}>
          {school?.tagline || 'Learning, together'}
        </p>
      </div>
      {right}
    </div>
  );
}

function Sticker({ children, tone = 'light' }) {
  if (!children) return null;
  return (
    <span
      className={`shrink-0 rounded-md px-2 py-1 text-[8px] font-extrabold uppercase tracking-[0.12em] shadow-sm ${
        tone === 'gold'
          ? 'bg-amber-100 text-amber-900'
          : 'bg-white/15 text-white ring-1 ring-white/25'
      }`}
      style={{ transform: 'rotate(-3deg)' }}
    >
      {children}
    </span>
  );
}

function Footer() {
  return (
    <p className="absolute bottom-3 left-0 right-0 z-10 text-center text-[9px] font-semibold tracking-[0.08em] text-white/60">
      Made with Msingi
    </p>
  );
}

/* ── decorative fields ───────────────────────────────────────── */
function Rings({ color = '#ffffff', opacity = 0.10, className = '' }) {
  return (
    <svg className={`pointer-events-none absolute ${className}`} width="260" height="260" viewBox="0 0 260 260" aria-hidden="true">
      <g fill="none" stroke={color} strokeOpacity={opacity} strokeWidth="1.5">
        <circle cx="130" cy="130" r="40" />
        <circle cx="130" cy="130" r="72" />
        <circle cx="130" cy="130" r="104" />
        <circle cx="130" cy="130" r="126" />
      </g>
    </svg>
  );
}

const CONFETTI = [
  [10, 18, 5, 9, '#fde68a', 18], [30, 8, 4, 7, '#fef3c7', -12], [52, 22, 3, 6, '#fbbf24', 32],
  [72, 10, 5, 8, '#fde68a', -24], [88, 26, 4, 7, '#fff7ed', 12], [16, 44, 3, 6, '#fbbf24', 42],
  [84, 50, 4, 8, '#fef3c7', -18], [64, 40, 3, 5, '#fde68a', 24], [40, 32, 2.5, 5, '#fff7ed', -32],
];
function Confetti() {
  return (
    <svg className="pointer-events-none absolute inset-0" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {CONFETTI.map(([x, y, w, h, fill, rot], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx={1} fill={fill} opacity="0.85"
          transform={`rotate(${rot} ${x + w / 2} ${y + h / 2})`} />
      ))}
      <circle cx="24" cy="30" r="1.4" fill="#fff7ed" opacity="0.9" />
      <circle cx="76" cy="18" r="1.2" fill="#fef3c7" opacity="0.9" />
    </svg>
  );
}

/* ── report ─────────────────────────────────────────────────── */
function Ring({ pct, color, size = 126, stroke = 9 }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const p = pct == null ? 0 : pct;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
      <circle cx={size / 2} cy={size / 2} r={r} fill="#ffffff" stroke="#e2e8f0" strokeWidth={stroke} />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke}
        strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c - (c * p) / 100}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text x="50%" y="49%" textAnchor="middle" dominantBaseline="central"
        fontSize={pct == null ? size * 0.18 : size * 0.25} fontWeight="800" fill="#0f172a">
        {pct == null ? '—' : `${pct}%`}
      </text>
      <text x="50%" y="66%" textAnchor="middle" fontSize={size * 0.07} fontWeight="700"
        fill="#64748b" letterSpacing="1">AVERAGE</text>
    </svg>
  );
}

function SubjectBars({ subjects, color, max = 3 }) {
  const rows = Object.entries(subjects || {}).slice(0, max);
  if (!rows.length) return null;
  return (
    <div className="mt-4 space-y-2.5">
      {rows.map(([name, raw]) => {
        const pct = fmtPct(raw);
        return (
          <div key={name}>
            <div className="mb-1 flex items-baseline justify-between gap-2">
              <span className="truncate text-[10px] font-semibold text-slate-600">{name}</span>
              <span className="shrink-0 text-[10px] font-bold text-slate-800">{pct == null ? raw : `${pct}%`}</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div className="h-full rounded-full" style={{ width: `${pct ?? 0}%`, background: color }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ReportBody({ card, color, format }) {
  const avg = fmtPct(card.averageScore);
  const count = card.subjectCount ?? Object.keys(card.subjects || {}).length;
  /* The server may already have ranked the top subject (parent portal);
     otherwise derive it from the same map the bars use. A server value with
     no usable score falls through rather than printing "Name null%". */
  const serverTop = card.topSubject ? [card.topSubject.name, fmtPct(card.topSubject.score)] : null;
  const top = (serverTop && serverTop[1] != null)
    ? serverTop
    : Object.entries(card.subjects || {})
        .map(([n, v]) => [n, fmtPct(v)])
        .filter(([, v]) => v != null)
        .sort((a, b) => b[1] - a[1])[0];

  return (
    <>
      <Rings className="-right-16 -top-20" opacity={0.12} />
      <Rings className="-bottom-24 -left-20" opacity={0.07} />
      <Band school={card.school} right={<Sticker>{card.periodLabel || card.title}</Sticker>} />
      <div className="relative z-10 px-5 pt-4">
        <p className="text-[9px] font-extrabold uppercase tracking-[0.22em] text-white/60">Term report</p>
        <h1 className={`${format === 'square' ? 'text-[30px]' : 'text-[28px]'} mt-1 font-extrabold leading-none text-white`}>
          {card.who || 'Student'}
        </h1>
        <p className="mt-1 text-[10px] font-medium text-white/75">{card.className || card.title}</p>
      </div>

      <div className={`relative z-10 mx-3 ${format === 'square' ? 'mt-4' : 'mt-5'} flex flex-1 flex-col rounded-[24px] bg-white px-5 pb-4 pt-3 shadow-xl`}>
        <div className="-mt-12 flex justify-center">{avg == null ? null : <Ring pct={avg} color={color} size={format === 'square' ? 104 : 126} />}</div>
        {avg == null && <p className="text-center text-[12px] font-semibold text-slate-500">Report card shared</p>}

        <div className="flex flex-1 flex-col justify-center gap-3">
          <SubjectBars subjects={card.subjects} color={color} max={format === 'square' ? 3 : 4} />

          <div className="flex items-center gap-2 rounded-xl px-3 py-2" style={{ background: `${color}10` }}>
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[9px] font-black text-white" style={{ background: color }}>✓</span>
            <p className="text-[8px] font-bold uppercase tracking-[0.1em]" style={{ color }}>Full report in the app</p>
          </div>

          {/* A poster never shows a placeholder dash: a tile with no value is
              simply not drawn, so a card missing subject data still reads as
              finished instead of broken. */}
          {(count > 0 || top) && (
            <div className={`grid gap-2 ${count > 0 && top ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {count > 0 && (
                <div className="rounded-xl bg-slate-50 px-3 py-2">
                  <p className="text-[15px] font-extrabold leading-none text-slate-800">{count}</p>
                  <p className="mt-1 text-[8px] font-bold uppercase tracking-[0.12em] text-slate-500">Subjects</p>
                </div>
              )}
              {top && (
                <div className="rounded-xl bg-slate-50 px-3 py-2">
                  <p className="truncate text-[11px] font-extrabold leading-tight text-slate-800">{`${top[0]} ${top[1]}%`}</p>
                  <p className="mt-1 text-[8px] font-bold uppercase tracking-[0.12em] text-slate-500">Top subject</p>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <Footer />
    </>
  );
}

/* ── achievement ────────────────────────────────────────────── */
function Medal() {
  return (
    <svg width="116" height="142" viewBox="0 0 120 148" className="drop-shadow-xl" aria-hidden="true">
      <polygon points="40,4 58,74 40,86 22,74" fill="#fef3c7" />
      <polygon points="80,4 62,74 80,86 98,74" fill="#fde68a" />
      <polygon points="40,4 58,74 49,80 31,10" fill="#fbbf24" opacity=".55" />
      <circle cx="60" cy="104" r="36" fill="#fffbeb" stroke="#f59e0b" strokeWidth="7" />
      <circle cx="60" cy="104" r="27" fill="#fef3c7" />
      <path d="M60 84l6.2 12.6 13.9 2-10 9.8 2.4 13.8L60 115.7 47.5 122.2 50 108.4l-10.1-9.8 14-2z" fill="#d97706" />
    </svg>
  );
}

function AchievementBody({ card, format }) {
  const pts = Number(card.points) || 0;
  return (
    <>
      <Confetti />
      <Rings className="-right-20 top-10" color="#fff7ed" opacity={0.25} />
      <Band school={card.school} right={<Sticker tone="gold">{card.date || card.periodLabel || 'Merit'}</Sticker>} />
      <div className="relative z-10 flex flex-1 flex-col items-center px-5 pt-2 text-center">
        <div className={format === 'square' ? 'mt-0 scale-90' : 'mt-1'}><Medal /></div>
        <p className={`${format === 'square' ? 'text-[64px]' : 'text-[76px]'} -mt-1 font-black leading-none text-white drop-shadow-sm`}>
          +{pts}
        </p>
        <p className="text-[9px] font-extrabold uppercase tracking-[0.28em] text-white/75">Merit points</p>
        <h2 className={`${format === 'square' ? 'mt-3 text-[18px]' : 'mt-4 text-[20px]'} line-clamp-3 px-1 font-extrabold leading-snug text-white`}>
          {card.title}
        </h2>
        <p className="mt-2 inline-block rounded-full bg-white/15 px-3 py-1 text-[9px] font-bold uppercase tracking-[0.1em] text-white/90 ring-1 ring-white/20">
          {card.subtitle || 'Behaviour achievement'}
        </p>
        <p className="mt-auto pb-8 pt-3 text-[11px] font-bold text-white">{card.who || ''}</p>
      </div>
      <Footer />
    </>
  );
}

/* ── wrapped ────────────────────────────────────────────────── */
function Dots({ pct, format }) {
  if (pct == null) return null;
  const total = 20;
  const filled = Math.round((pct / 100) * total);
  return (
    <div className={`mx-auto mt-5 flex max-w-[240px] flex-wrap justify-center gap-1.5`} aria-hidden="true">
      {Array.from({ length: total }).map((_, i) => (
        <span key={i}
          className="rounded-full"
          style={{
            width: format === 'square' ? 7 : 6,
            height: format === 'square' ? 7 : 6,
            background: i < filled ? '#ffffff' : 'rgba(255,255,255,.25)',
          }}
        />
      ))}
    </div>
  );
}

function WrappedBody({ card, color, format }) {
  const pct = fmtPct(card.value);
  return (
    <>
      <Rings className="-right-24 -top-24" opacity={0.14} />
      <Rings className="-bottom-28 -left-24" opacity={0.08} />
      <Band school={card.school} right={<Sticker>{card.periodLabel || card.title}</Sticker>} />
      <div className={`relative z-10 flex flex-1 flex-col items-center justify-center px-6 text-center ${format === 'square' ? 'py-2' : 'py-4'}`}>
        <p className="text-[9px] font-extrabold uppercase tracking-[0.24em] text-white/60">{card.who || 'Wrapped'}</p>
        <h2 className={`${format === 'square' ? 'mt-1 text-[24px]' : 'mt-2 text-[26px]'} font-extrabold leading-tight text-white`}>
          {card.title}
        </h2>
        {card.value ? (
          <p className={`${format === 'square' ? 'mt-3 text-[92px]' : 'mt-4 text-[112px]'} font-black leading-none tracking-tight text-white`}>
            {card.value}
          </p>
        ) : null}
        <Dots pct={pct} format={format} />
        {card.subtitle ? (
          <p className={`${format === 'square' ? 'mt-3 text-[10px]' : 'mt-4 text-[11px]'} max-w-[250px] leading-relaxed text-white/80`}>
            {card.subtitle}
          </p>
        ) : null}
      </div>
      <Footer />
    </>
  );
}

/* ── root ───────────────────────────────────────────────────── */
const ShareCard = forwardRef(function ShareCard({ variant = 'report', card = {}, school = null, format = 'story' }, ref) {
  const size = format === 'square' ? SQUARE : STORY;
  const accent = school?.primaryColor || card.accent || '#0f766e';
  const bg = variant === 'achievement'
    ? 'linear-gradient(145deg,#f59e0b 0%,#d97706 55%,#b45309 100%)'
    : `linear-gradient(160deg,${accent} 0%,#0b2f2b 115%)`;

  const withSchool = { ...card, school: school || card.school || null, className: card.className || card.className };

  return (
    <div
      ref={ref}
      data-testid="share-card"
      className="relative mx-auto flex flex-col overflow-hidden text-white"
      style={{
        width: size.w,
        height: size.h,
        background: bg,
        fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif',
      }}
    >
      {variant === 'achievement'
        ? <AchievementBody card={withSchool} format={format} />
        : variant === 'wrapped'
          ? <WrappedBody card={withSchool} color={accent} format={format} />
          : <ReportBody card={withSchool} color={accent} format={format} />}
    </div>
  );
});

export default ShareCard;
export { STORY as SHARE_CARD_STORY, SQUARE as SHARE_CARD_SQUARE };