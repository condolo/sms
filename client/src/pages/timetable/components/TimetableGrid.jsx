/* ============================================================
   TimetableGrid — period grid, slot cards, break rows
   Props:
     slots         []          — timetable slot documents
     onDelete      fn(id, slot)
     onAdd         fn(day, p)
     canEdit       bool
     bell          []          — bell schedule periods (from constants or custom)
     emergencyMode bool        — when true, show teacher's meeting join button
     teacherMap    {}          — map of teacherId → { zoomPMILink, meetLink, ... }
     days          []          — the school's working days (default Mon–Fri); a day with lessons is always shown
   ============================================================ */
import { motion } from 'framer-motion';
import { Plus, Trash2, Play, Lock } from 'lucide-react';
import { DAYS, DAY_FULL, DAY_SHORT, DEFAULT_BELL, buildSlotMap, daysToShow } from '../constants.js';
import TimeBandGrid from './TimeBandGrid.jsx';
import { lessonTeachers, sharedClassNames } from '@/utils/lessonLabels.js';
import { subjectColors, colorStyle } from '@/utils/lessonColors.js';

/* ── Slot card ───────────────────────────────────────────────── */
function SlotCard({ slot, color, onDelete, onEdit, canEdit, emergencyMode, teacherMap }) {
  // Emergency mode: resolve teacher's meeting link if available
  const teacher   = slot.teacherId ? teacherMap?.[slot.teacherId] : null;
  const joinLink  = emergencyMode && teacher
    ? (teacher.zoomPMILink || teacher.meetLink || null)
    : null;
  const platform  = (emergencyMode && teacher?.zoomPMILink) ? 'Zoom'
                  : (emergencyMode && teacher?.meetLink)    ? 'Meet'
                  : null;

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}
      onClick={() => canEdit && onEdit && onEdit(slot)}
      style={colorStyle(color)}
      className={`h-full rounded-lg border px-2 py-1.5 group relative ${canEdit ? 'cursor-pointer hover:shadow-sm hover:brightness-95 transition' : ''}`}
    >
      {slot.locked && (
        <span className="absolute top-1 right-1 p-0.5" title="Locked — unlock it to change or remove it">
          <Lock size={10} />
        </span>
      )}
      {canEdit && !slot.locked && (
        <button
          onClick={e => { e.stopPropagation(); onDelete(slot.id ?? slot._id, slot); }}
          className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-white/80 hover:text-red-600 transition"
          title="Delete slot"
        >
          <Trash2 size={10} />
        </button>
      )}
      <p className="text-[12px] font-bold leading-tight truncate pr-4">
        {slot.subject || '—'}
      </p>
      {lessonTeachers(slot) && (
        <p className="text-[10px] mt-0.5 truncate">{lessonTeachers(slot)}</p>
      )}
      {sharedClassNames(slot).length > 0 && (
        <p className="text-[10px] truncate font-medium" title={`One lesson with ${sharedClassNames(slot).join(', ')}`}>with {sharedClassNames(slot).join(', ')}</p>
      )}
      {slot.scheduleStale && (
        <p className="text-[9px] font-semibold text-amber-800 bg-white/80 rounded px-1 mt-0.5">⚠ Period not in schedule — review</p>
      )}
      {slot.assistantTeacherName && (
        <p className="text-[10px] truncate">+ {slot.assistantTeacherName}</p>
      )}
      {slot.room && (
        <p className="text-[10px] truncate">{slot.room}</p>
      )}
      {/* Emergency Online Mode — Join button */}
      {joinLink && (
        <a
          href={joinLink}
          target="_blank"
          rel="noopener noreferrer"
          onClick={e => e.stopPropagation()}
          className="mt-1.5 flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-sky-600 hover:bg-sky-700 text-white text-[9px] font-semibold transition w-fit"
          title={`Join ${platform} class`}
        >
          <Play size={8} /> Join {platform}
        </a>
      )}
    </motion.div>
  );
}

/* ── Empty cell (add trigger) ────────────────────────────────── */
function EmptyCell({ onAdd, canEdit }) {
  if (!canEdit) return <div className="h-full min-h-[64px]" />;
  return (
    <button
      onClick={onAdd}
      className="w-full h-full min-h-[64px] rounded-lg border border-dashed border-slate-150 flex items-center justify-center opacity-30 hover:opacity-80 hover:border-slate-300 hover:bg-slate-50 transition"
    >
      <Plus size={12} className="text-slate-400" />
    </button>
  );
}

/* ── Break row ───────────────────────────────────────────────── */
function BreakRow({ bell }) {
  return (
    <div className="flex border-b border-slate-100 bg-slate-50/40" style={{ minHeight: '28px' }}>
      <div className="flex items-center px-2 border-r border-slate-100" style={{ width: '88px', minWidth: '88px' }}>
        <span className="text-[9px] text-slate-400">{bell.start}</span>
      </div>
      <div className="flex-1 flex items-center px-3 gap-2">
        <div className="h-px flex-1 bg-slate-200" />
        <span className="text-[10px] text-slate-400 font-medium whitespace-nowrap">{bell.label}</span>
        <div className="h-px flex-1 bg-slate-200" />
      </div>
    </div>
  );
}

/* ── Period row ──────────────────────────────────────────────── */
function PeriodRow({ bell, colorOf, days, slotMap, onDelete, onEdit, onAdd, canEdit, emergencyMode, teacherMap }) {
  return (
    <div className="flex border-b border-slate-100" style={{ minHeight: '72px' }}>
      <div
        className="flex flex-col justify-center px-2 border-r border-slate-100 shrink-0"
        style={{ width: '88px', minWidth: '88px' }}
      >
        <span className="text-[10px] font-bold text-slate-500">P{bell.p}</span>
        <span className="text-[9px] text-slate-400">{bell.start}</span>
        <span className="text-[9px] text-slate-400">–{bell.end}</span>
      </div>
      {days.map((day, i) => {
        const slot   = slotMap[day]?.[bell.p];
        const isLast = i === days.length - 1;
        return (
          <div
            key={day}
            className={`flex-1 p-1.5 ${isLast ? '' : 'border-r border-slate-100'}`}
            style={{ minWidth: 0 }}
          >
            {slot
              ? <SlotCard slot={slot} color={colorOf(slot)} onDelete={onDelete} onEdit={onEdit} canEdit={canEdit}
                  emergencyMode={emergencyMode} teacherMap={teacherMap} />
              : <EmptyCell onAdd={() => onAdd(day, bell.p)} canEdit={canEdit} />
            }
          </div>
        );
      })}
    </div>
  );
}

/* ── Timetable grid (public export) ─────────────────────────── */
export default function TimetableGrid({ slots, onDelete, onEdit, onAdd, canEdit, bell = DEFAULT_BELL, emergencyMode = false, teacherMap = {}, days: workingDays = DAYS }) {
  const slotMap = buildSlotMap(slots);
  const colorOf = subjectColors(slots);
  const days    = daysToShow(workingDays, slots);
  // Lessons whose period is not a row of this class's schedule (its period was removed, or it
  // was moved to another schedule). They are shown for review, not dropped.
  const lessonKeys = new Set(bell.filter(b => !b.isBreak).map(b => String(b.p)));
  const outside    = slots.filter(s => !lessonKeys.has(String(s.period)));

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      {/* The header scrolls with its columns, so a day is never above another day's lessons */}
      <div className="overflow-x-auto">
        <div style={{ minWidth: '600px' }}>
      {/* Day header */}
      <div className="flex bg-slate-50 border-b border-slate-200">
        <div className="shrink-0 border-r border-slate-200" style={{ width: '88px', minWidth: '88px' }} />
        {days.map((day, i) => (
          <div
            key={day}
            className={`flex-1 py-2.5 text-center text-xs font-semibold text-slate-700 ${
              i < days.length - 1 ? 'border-r border-slate-200' : ''
            }`}
          >
            <span className="hidden sm:inline">{DAY_FULL[day]}</span>
            <span className="sm:hidden">{DAY_SHORT[day]}</span>
          </div>
        ))}
      </div>

          {bell.map(b =>
            b.isBreak
              ? <BreakRow key={b.p} bell={b} />
              : (
                <PeriodRow
                  key={b.p}
                  bell={b}
                  colorOf={colorOf}
                  days={days}
                  slotMap={slotMap}
                  onDelete={onDelete}
                  onEdit={onEdit}
                  onAdd={onAdd}
                  canEdit={canEdit}
                  emergencyMode={emergencyMode}
                  teacherMap={teacherMap}
                />
              )
          )}
        </div>
      </div>
      {outside.length > 0 && (
        <div className="border-t border-amber-200">
          <p className="px-4 py-2 text-[11px] font-semibold text-amber-700 bg-amber-50">
            Lessons outside this class's bell schedule — review them
          </p>
          <TimeBandGrid
            slots={outside}
            days={workingDays}
            renderEntry={slot => (
              <SlotCard slot={slot} color={colorOf(slot)} onDelete={onDelete} onEdit={onEdit} canEdit={canEdit}
                emergencyMode={emergencyMode} teacherMap={teacherMap} />
            )}
          />
        </div>
      )}
    </div>
  );
}
