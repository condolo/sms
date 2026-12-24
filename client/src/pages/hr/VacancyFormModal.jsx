/* ============================================================
   VacancyFormModal — create / edit a recruitment vacancy
   Props:
     vacancy      null (create) | existing vacancy doc (edit)
     departments  [{ id, name }]
     staffRoles   [{ key, label }]  (HR job-title list)
     saving       bool
     serverError  string | null    (message from the last failed save)
     onClose      fn
     onSave       fn(payload)
   ============================================================ */
import { useEffect, useRef, useState } from 'react';
import { X, Plus, Trash2, Loader2, Save, ClipboardList } from 'lucide-react';
import useFocusTrap from '@/hooks/useFocusTrap.js';

const CONTRACT_OPTIONS = [
  { value: '',          label: '— Not specified —' },
  { value: 'full_time', label: 'Full Time' },
  { value: 'part_time', label: 'Part Time' },
  { value: 'supply',    label: 'Supply / Relief' },
  { value: 'volunteer', label: 'Volunteer' },
];

const fCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm bg-white focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700';
const lbl  = 'block text-xs font-semibold text-slate-600 mb-1';
const btnFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700';

function _newRequirement() {
  return { id: null, label: '', mandatory: true };
}

function _errorId(field) { return `vac-${field}-error`; }

export default function VacancyFormModal({
  vacancy = null, departments = [], staffRoles = [], saving = false, serverError = null, onClose, onSave,
}) {
  const isEdit = !!vacancy;
  const dialogRef = useFocusTrap(true);
  const downOnBackdrop = useRef(false);
  const [form, setForm] = useState({
    title:            vacancy?.title            ?? '',
    departmentId:     vacancy?.departmentId     ?? '',
    staffType:        vacancy?.staffType        ?? '',
    contractType:     vacancy?.contractType     ?? '',
    location:         vacancy?.location         ?? '',
    positions:        vacancy?.positions        ?? 1,
    closingDate:      vacancy?.closingDate      ?? '',
    description:      vacancy?.description      ?? '',
    responsibilities: vacancy?.responsibilities ?? '',
    status:           vacancy?.status           ?? 'open',
    requirements:     Array.isArray(vacancy?.requirements) && vacancy.requirements.length
      ? vacancy.requirements.map(r => ({ id: r.id ?? null, label: r.label ?? '', mandatory: r.mandatory !== false }))
      : [_newRequirement()],
  });
  const [errors, setErrors] = useState({});

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  function setReq(i, patch) {
    setForm(f => ({ ...f, requirements: f.requirements.map((r, idx) => idx === i ? { ...r, ...patch } : r) }));
  }
  function addReq() {
    setForm(f => f.requirements.length >= 20
      ? f
      : { ...f, requirements: [...f.requirements, _newRequirement()] });
  }
  function removeReq(i) {
    setForm(f => ({ ...f, requirements: f.requirements.filter((_, idx) => idx !== i) }));
  }

  function submit(e) {
    e.preventDefault();
    const next = {};
    const title = form.title.trim();
    if (!title) next.title = 'Give the vacancy a title.';

    const requirements = form.requirements
      .map(r => ({ ...r, label: r.label.trim() }))
      .filter(r => r.label)
      .map(r => {
        // Only send an id we actually have. New rows have none, and the
        // server mints one; sending `id: null` used to fail validation.
        const out = { label: r.label, mandatory: !!r.mandatory };
        if (typeof r.id === 'string' && r.id.trim()) out.id = r.id.trim();
        return out;
      });
    if (!requirements.length) next.requirements = 'Add at least one requirement with a label.';
    else if (requirements.length > 20) next.requirements = 'At most 20 requirements.';

    setErrors(next);
    if (Object.keys(next).length) return;

    onSave({
      title,
      departmentId:     form.departmentId || null,
      staffType:        form.staffType || null,
      contractType:     form.contractType || null,
      location:         form.location.trim() || null,
      positions:        Math.max(1, Math.min(100, Number(form.positions) || 1)),
      closingDate:      form.closingDate || null,
      description:      form.description,
      responsibilities: form.responsibilities,
      status:           form.status,
      requirements,
    });
  }

  const alertMessage = serverError || (Object.values(errors)[0] ?? '');

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center p-4 bg-black/40 overflow-y-auto"
      onMouseDown={e => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={e => {
        // Only a press that both started and ended on the backdrop closes:
        // dragging a text selection out of the form must not dismiss it.
        if (downOnBackdrop.current && e.target === e.currentTarget) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <form
        ref={dialogRef}
        onSubmit={submit}
        role="dialog"
        aria-modal="true"
        aria-labelledby="vacancy-modal-heading"
        tabIndex={-1}
        className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl my-8"
      >
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-violet-50 flex items-center justify-center">
              <ClipboardList size={15} className="text-violet-700" />
            </div>
            <div>
              <h2 id="vacancy-modal-heading" className="font-bold text-slate-900 text-sm">{isEdit ? 'Edit vacancy' : 'New vacancy'}</h2>
              <p className="text-[11px] text-slate-500">Saving publishes a public application link.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close vacancy form"
            className={`text-slate-500 hover:text-slate-800 p-1 rounded ${btnFocus}`}>
            <X size={15} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div>
            <label className={lbl} htmlFor="vac-title">Job title *</label>
            <input id="vac-title" required maxLength={120} value={form.title}
              data-autofocus
              aria-invalid={!!errors.title}
              aria-describedby={errors.title ? _errorId('title') : undefined}
              onChange={e => set('title', e.target.value)} className={fCls}
              placeholder="e.g. Mathematics Teacher (Form 1–4)" />
            {errors.title && <p id={_errorId('title')} className="mt-1 text-xs text-red-700">{errors.title}</p>}
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label className={lbl} htmlFor="vac-dept">Department</label>
              <select id="vac-dept" value={form.departmentId} onChange={e => set('departmentId', e.target.value)} className={fCls}>
                <option value="">— No department —</option>
                {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>
            <div>
              <label className={lbl} htmlFor="vac-stafftype">Staff type / job family</label>
              <select id="vac-stafftype" value={form.staffType} onChange={e => set('staffType', e.target.value)} className={fCls}>
                <option value="">— Not specified —</option>
                {staffRoles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
              </select>
            </div>
          </div>

          <div className="grid sm:grid-cols-2 gap-3">
            <div>
              <label className={lbl} htmlFor="vac-contract">Contract type</label>
              <select id="vac-contract" value={form.contractType} onChange={e => set('contractType', e.target.value)} className={fCls}>
                {CONTRACT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </div>
            <div>
              <label className={lbl} htmlFor="vac-location">Location</label>
              <input id="vac-location" maxLength={120} value={form.location}
                onChange={e => set('location', e.target.value)} className={fCls}
                placeholder="e.g. Main campus, Nairobi" />
            </div>
          </div>

          <div className="grid sm:grid-cols-3 gap-3">
            <div>
              <label className={lbl} htmlFor="vac-positions">Positions</label>
              <input id="vac-positions" type="number" min={1} max={100} value={form.positions}
                onChange={e => set('positions', e.target.value)} className={fCls} />
            </div>
            <div>
              <label className={lbl} htmlFor="vac-closing">Closing date</label>
              <input id="vac-closing" type="date" value={form.closingDate}
                onChange={e => set('closingDate', e.target.value)} className={fCls} />
            </div>
            <div>
              <label className={lbl} htmlFor="vac-status">Status</label>
              <select id="vac-status" value={form.status} onChange={e => set('status', e.target.value)} className={fCls}>
                <option value="open">Open</option>
                <option value="closed">Closed</option>
              </select>
            </div>
          </div>

          <div>
            <label className={lbl} htmlFor="vac-description">Description</label>
            <textarea id="vac-description" rows={4} maxLength={5000} value={form.description}
              onChange={e => set('description', e.target.value)} className={`${fCls} resize-y`}
              placeholder="What the role is, who it reports to, what a typical week looks like…" />
          </div>

          <div>
            <label className={lbl} htmlFor="vac-responsibilities">Responsibilities</label>
            <textarea id="vac-responsibilities" rows={4} maxLength={5000} value={form.responsibilities}
              onChange={e => set('responsibilities', e.target.value)} className={`${fCls} resize-y`}
              placeholder="One per line works well." />
          </div>

          {/* Requirements builder */}
          <div className="rounded-xl border border-slate-200 p-3.5">
            <div className="flex items-center justify-between mb-2">
              <div>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Requirements</p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Every <strong>mandatory</strong> requirement answered “Yes” shortlists the applicant automatically.
                </p>
              </div>
              <span className="text-[11px] text-slate-500 tabular-nums">{form.requirements.length}/20</span>
            </div>
            <div className="space-y-2">
              {form.requirements.map((r, i) => (
                <div key={i} className="flex items-start gap-2">
                  <input
                    aria-label={`Requirement ${i + 1}`}
                    maxLength={300}
                    value={r.label}
                    onChange={e => setReq(i, { label: e.target.value })}
                    className={fCls}
                    placeholder="e.g. Bachelor's degree in Education"
                  />
                  <label className="flex min-h-7 items-center gap-2 shrink-0 rounded px-1 py-1 text-xs text-slate-700 mt-1.5">
                    <input type="checkbox" checked={r.mandatory} onChange={e => setReq(i, { mandatory: e.target.checked })}
                      className="h-4 w-4 accent-violet-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700" />
                    Mandatory
                  </label>
                  <button type="button" onClick={() => removeReq(i)} disabled={form.requirements.length === 1}
                    className={`mt-1.5 p-1.5 rounded-lg text-slate-500 hover:text-red-700 hover:bg-red-50 disabled:opacity-30 disabled:hover:bg-transparent ${btnFocus}`}
                    aria-label={`Remove requirement ${i + 1}`}>
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
            <button type="button" onClick={addReq} disabled={form.requirements.length >= 20}
              className={`mt-2.5 inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-40 ${btnFocus}`}>
              <Plus size={12} /> Add requirement
            </button>
            {errors.requirements && (
              <p id={_errorId('requirements')} className="mt-2 text-xs text-red-700">{errors.requirements}</p>
            )}
          </div>

          {/* Live region: announces local AND server-side validation failures */}
          <div role="alert" aria-live="assertive" aria-atomic="true" className={alertMessage ? 'rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-800' : ''}>
            {alertMessage}
          </div>
        </div>

        <div className="flex gap-2.5 px-5 pb-5 pt-1">
          <button type="button" onClick={onClose}
            className={`flex-1 rounded-xl border border-slate-200 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-50 transition ${btnFocus}`}>
            Cancel
          </button>
          <button type="submit" disabled={saving}
            className={`flex-1 rounded-xl bg-violet-700 hover:bg-violet-800 py-2.5 text-sm font-semibold text-white transition disabled:opacity-50 inline-flex items-center justify-center gap-2 ${btnFocus}`}>
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Publish vacancy'}
          </button>
        </div>
      </form>
    </div>
  );
}
