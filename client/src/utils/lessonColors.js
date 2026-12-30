/* ============================================================
   Timetable colours (v5.328.0).

   A class's timetable is coloured by subject and a teacher's by class.
   Colours are given out per timetable, so two subjects (or classes) on one
   timetable share a colour only when there are more of them than colours.
   Common subjects have a fixed colour, the same in every class.

   Before this the colour came from the subject's first letter, so Physics,
   PE and Psychology always looked alike.

   Colours are hex, not Tailwind classes, so the printed page (its own
   window, without the app's CSS) uses the same ones.
   ============================================================ */

// 11 hues, first in a light shade then in a stronger one. Text is dark on all of them.
const LIGHT = [
  { bg: '#fecaca', border: '#f87171', text: '#7f1d1d' },  // 0 red
  { bg: '#fed7aa', border: '#fb923c', text: '#7c2d12' },  // 1 orange
  { bg: '#fde68a', border: '#fbbf24', text: '#78350f' },  // 2 amber
  { bg: '#d9f99d', border: '#a3e635', text: '#365314' },  // 3 lime
  { bg: '#bbf7d0', border: '#4ade80', text: '#14532d' },  // 4 green
  { bg: '#99f6e4', border: '#2dd4bf', text: '#134e4a' },  // 5 teal
  { bg: '#bae6fd', border: '#38bdf8', text: '#0c4a6e' },  // 6 sky
  { bg: '#bfdbfe', border: '#60a5fa', text: '#1e3a8a' },  // 7 blue
  { bg: '#ddd6fe', border: '#a78bfa', text: '#4c1d95' },  // 8 violet
  { bg: '#f5d0fe', border: '#e879f9', text: '#701a75' },  // 9 fuchsia
  { bg: '#fbcfe8', border: '#f472b6', text: '#831843' },  // 10 pink
];
const STRONG_BG = ['#fca5a5', '#fdba74', '#fcd34d', '#bef264', '#86efac', '#5eead4', '#7dd3fc', '#93c5fd', '#c4b5fd', '#f0abfc', '#f9a8d4'];
const HUES = LIGHT.length;
export const LESSON_COLORS = [...LIGHT, ...LIGHT.map((c, i) => ({ ...c, bg: STRONG_BG[i], border: c.text }))];

/** For a lesson with no subject or class to colour by. */
export const PLAIN_COLOR = { bg: '#f8fafc', border: '#cbd5e1', text: '#334155' };

// First match wins, so "Computer Science" comes before "Science".
const FIXED = [
  [/literature/, 18], [/computer|\bict\b|coding|digital/, 17], [/psycholog|sociolog/, 11], [/social/, 16],
  [/physical ed|^p\.?e\.?$|sport|swim|games/, 12], [/religio|\b[cih]re\b/, 10], [/life skill|pshe/, 21],
  [/math|numeracy/, 7], [/english/, 0], [/swahili/, 4], [/biolog/, 3], [/chemist/, 1], [/physics/, 8],
  [/econom/, 13], [/business/, 15], [/agricultur/, 14], [/histor/, 2], [/geograph/, 6], [/french/, 9],
  [/music/, 19], [/\barts?\b/, 20], [/science/, 5],
];

const clean = v => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function hash(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

/** names → fn(name) giving its colour. The order of the names makes no difference. */
export function colorsFor(names, { subjects = false } = {}) {
  const keys = [...new Set(names.map(clean).filter(Boolean))].sort();
  const seat = new Map();
  const taken = new Set();
  const give = (k, i) => { seat.set(k, i); taken.add(i); };

  if (subjects) {
    for (const k of keys) {
      const fixed = FIXED.find(([re]) => re.test(k))?.[1];
      if (fixed !== undefined && !taken.has(fixed)) give(k, fixed);
    }
  }
  for (const k of keys) {
    if (seat.has(k)) continue;
    const h = hash(k);
    // A free light shade first (each is a different hue), then a free strong one.
    let found = -1;
    for (let shade = 0; shade < 2 && found < 0; shade++) {
      for (let n = 0; n < HUES && found < 0; n++) {
        const i = shade * HUES + ((h + n) % HUES);
        if (!taken.has(i)) found = i;
      }
    }
    give(k, found < 0 ? h % LESSON_COLORS.length : found);
  }
  return name => LESSON_COLORS[seat.get(clean(name))] ?? PLAIN_COLOR;
}

/** fn(slot) → colour by subject: for a class's, a student's or a room's timetable. */
export function subjectColors(slots = []) {
  const of = colorsFor(slots.map(s => s.subject), { subjects: true });
  return slot => of(slot?.subject);
}

/** fn(slot) → colour by class: for a teacher's timetable. classNameOf gives the class as shown. */
export function classColors(slots = [], classNameOf) {
  const of = colorsFor(slots.map(classNameOf));
  return slot => of(classNameOf(slot));
}

/** The style of a lesson box. */
export const colorStyle = c => ({ backgroundColor: c.bg, borderColor: c.border, color: c.text });
