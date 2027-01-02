/* ============================================================
   HR & Staff — leave management, payroll overview, staff list
   Builds on /api/teachers + /api/hr for HR-specific data.
   ============================================================ */
import { useState, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Users, UserCheck, Clock, Wallet, Plus, Check, X,
  AlertCircle, Calendar, FolderOpen, Trash2, Edit2, Save,
  Download, Upload, ExternalLink, Loader2, Copy, Search, ChevronRight,
  ShieldCheck, CreditCard, UserPlus, KeyRound, ShieldAlert, UserMinus, Settings,
  Briefcase, Sprout,
} from 'lucide-react';
import { hr as hrApi, staffGrowth as staffGrowthApi, teachers as teachersApi, departments as deptsApi, subjects as subjectsApi, settings as settingsApi } from '@/api/client.js';
import useAuthStore from '@/store/auth.js';
import { useAccess } from '@/hooks/useAccess.js';
import StaffFormModal   from './StaffFormModal.jsx';
import StaffDetailPanel from './StaffDetailPanel.jsx';
import PayrollSettingsModal from './PayrollSettingsModal.jsx';
import PaySalariesPanel from './PaySalariesPanel.jsx';
import RecruitmentTab   from './RecruitmentTab.jsx';
import LineManagersTab  from './LineManagersTab.jsx';
import { useStaffPerformance } from '@/hooks/useStaffPerformance.js';
import { MyGrowth, MyTeam } from './growth/MyTeam.jsx';
import PeopleGrowth from './growth/PeopleGrowth.jsx';
import BulkImportSlideOver from '@/components/import/BulkImportSlideOver.jsx';
import { useToast } from '@/hooks/useToast.jsx';
import { BUILTIN_STAFF_RESPONSIBILITIES } from '@/config/staffResponsibilities.js';
import { STAFF_ROLE_KEYS, SYSTEM_ROLE_LABELS } from '@/utils/roleLabels.js';
import { hasRecruitmentAccess } from '@/utils/recruitmentAccess.js';

/* ── Constants ──────────────────────────────────────────── */

// Built-in staff roles — built from the single shared STAFF_ROLE_KEYS list
// (utils/roleLabels.js) instead of an independently hand-maintained copy.
// This used to be its own hardcoded array, missing 'principal' entirely
// (a real school's own Principal had no way to be entered into HR — see
// that file's header comment for the full incident) and carrying a
// 'front_office' entry that ISN'T a real system role at all — selecting
// it in "Create Login Account" would always fail server-side. Colors
// stay local (presentation-only, not part of the shared role identity).
const ROLE_COLORS = {
  admin:                'bg-blue-100 text-blue-700',
  principal:            'bg-indigo-800 text-white',
  deputy_principal:     'bg-indigo-100 text-indigo-700',
  section_head:         'bg-violet-100 text-violet-700',
  teacher:              'bg-emerald-100 text-emerald-700',
  exams_officer:        'bg-amber-100 text-amber-700',
  timetabler:           'bg-orange-100 text-orange-700',
  admissions_officer:   'bg-pink-100 text-pink-700',
  finance:              'bg-yellow-100 text-yellow-700',
  hr:                   'bg-rose-100 text-rose-700',
  discipline_committee: 'bg-red-100 text-red-700',
};
const BUILT_IN_STAFF_ROLES = STAFF_ROLE_KEYS.map(key => ({
  key,
  label: SYSTEM_ROLE_LABELS[key] || key,
  color: ROLE_COLORS[key] || 'bg-slate-100 text-slate-700',
}));
const DEFAULT_RESPONSIBILITIES = BUILTIN_STAFF_RESPONSIBILITIES;
const DOC_TYPES   = { contract:'Contract', appraisal:'Appraisal', certificate:'Certificate', id_copy:'ID / Document', other:'Other' };
const DOC_COLORS  = { contract:'bg-blue-100 text-blue-700', appraisal:'bg-purple-100 text-purple-700', certificate:'bg-emerald-100 text-emerald-700', id_copy:'bg-amber-100 text-amber-700', other:'bg-slate-100 text-slate-600' };
const LEAVE_TYPES = { annual:'Annual Leave', sick:'Sick Leave', emergency:'Emergency', maternity:'Maternity', paternity:'Paternity', unpaid:'Unpaid Leave' };
const LEAVE_COLORS = { annual:'bg-blue-100 text-blue-700', sick:'bg-amber-100 text-amber-700', emergency:'bg-red-100 text-red-700', maternity:'bg-pink-100 text-pink-700', paternity:'bg-purple-100 text-purple-700', unpaid:'bg-slate-100 text-slate-600' };
const STATUS_COLORS   = { pending:'bg-amber-100 text-amber-700', approved:'bg-emerald-100 text-emerald-700', rejected:'bg-red-100 text-red-600' };
const PAYROLL_STATUS  = { draft:'bg-slate-100 text-slate-600', confirmed:'bg-blue-100 text-blue-700', paid:'bg-emerald-100 text-emerald-700' };

/* ── Helpers ──────────────────────────────────────────────── */
function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-GB', { day:'numeric', month:'short', year:'numeric' });
}
function fmtMoney(n, sym = 'KSh') {
  if (n == null) return '—';
  return `${sym} ${Number(n).toLocaleString()}`;
}
function initials(name = '') {
  return name.split(' ').slice(0,2).map(w => w[0]).join('').toUpperCase();
}
function getPrevPeriod(period) {
  const [y, m] = period.split('-').map(Number);
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${String(m - 1).padStart(2, '0')}`;
}
function fmtPeriodLabel(period) {
  try {
    return new Date(`${period}-01T12:00:00`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
  } catch { return period; }
}

/* ── Sub-components ─────────────────────────────────────── */
function StatCard({ label, value, sub, Icon, color }) {
  const colors = { violet:'bg-violet-50 text-violet-600', green:'bg-emerald-50 text-emerald-600', amber:'bg-amber-50 text-amber-600', red:'bg-red-50 text-red-600', blue:'bg-blue-50 text-blue-600' };
  return (
    <div className="bg-white rounded-xl border border-slate-200 p-5">
      <div className="flex items-center justify-between mb-3">
        <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">{label}</span>
        <div className={`rounded-lg p-2 ${colors[color] ?? colors.violet}`}><Icon size={16} /></div>
      </div>
      <p className="text-2xl font-bold text-slate-900">{value}</p>
      {sub && <p className="text-xs text-slate-500 mt-1">{sub}</p>}
    </div>
  );
}

function Badge({ cls, text }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${cls}`}>{text}</span>;
}

/* ── Leave request form ─────────────────────────────────── */
function LeaveForm({ onClose, onSubmit }) {
  const [form, setForm] = useState({ type:'annual', startDate:'', endDate:'', reason:'' });
  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <h2 className="font-bold text-slate-900">Submit Leave Request</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={16} /></button>
        </div>
        <form onSubmit={e => { e.preventDefault(); onSubmit(form); }} className="p-5 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Leave Type *</label>
            <select required value={form.type} onChange={e => set('type', e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40">
              {Object.entries(LEAVE_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Start Date *</label>
              <input required type="date" value={form.startDate} onChange={e => set('startDate', e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">End Date *</label>
              <input required type="date" value={form.endDate} onChange={e => set('endDate', e.target.value)}
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Reason</label>
            <textarea value={form.reason} onChange={e => set('reason', e.target.value)} rows={3} placeholder="Brief reason for leave…"
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40 resize-none" />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button type="submit" className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 flex items-center gap-1.5">
              <Check size={13} /> Submit
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ── Leave approval chain builder (Governance Spec §0/§1) ──
   Steps store only stable references (a roleKey or a users.id) — never
   a display-name string, since custom_roles.label is independently
   editable and the role is deletable. The picker resolves names live
   from the same sources; the saved value is always the key/id. */
function emptyStep() { return { assigneeType: 'role', assigneeValue: '' }; }

function AssigneePicker({ value, builtInRoles, customRoles, teachers, onChange }) {
  const [kind, val] = value.assigneeValue
    ? [value.assigneeType, value.assigneeValue]
    : [value.assigneeType, ''];
  const fCls = 'rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-violet-400/40';
  return (
    <div className="flex gap-2 flex-1">
      <select value={kind} onChange={e => onChange({ ...value, assigneeType: e.target.value, assigneeValue: '' })} className={fCls}>
        <option value="role">Role</option>
        <option value="user">Specific person</option>
      </select>
      {kind === 'role' ? (
        <select value={val} onChange={e => onChange({ ...value, assigneeValue: e.target.value })} className={`${fCls} flex-1`}>
          <option value="">Select a role…</option>
          {builtInRoles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
          {customRoles.map(r => <option key={r.key} value={r.key}>{r.label} (custom)</option>)}
        </select>
      ) : (
        <select value={val} onChange={e => onChange({ ...value, assigneeValue: e.target.value })} className={`${fCls} flex-1`}>
          <option value="">Select a person…</option>
          {teachers.map(t => {
            const id = t.userId ?? t.id ?? t._id;
            return <option key={id} value={id}>{t.name ?? `${t.firstName} ${t.lastName}`}</option>;
          })}
        </select>
      )}
    </div>
  );
}

function WorkflowConfigModal({ config, builtInRoles, customRoles, teachers, onClose, onSave, saving }) {
  const [steps, setSteps] = useState(() => (config?.steps?.length ? config.steps.map(s => ({ ...s })) : [emptyStep(), emptyStep()]));
  const [notifyOnly, setNotifyOnly] = useState(() => (config?.notifyOnly ?? []).map(p => ({ ...p })));

  function updateStep(i, next) { setSteps(s => s.map((st, idx) => idx === i ? next : st)); }
  function addStep() { setSteps(s => [...s, emptyStep()]); }
  function removeStep(i) { setSteps(s => s.filter((_, idx) => idx !== i)); }

  function addNotify() { setNotifyOnly(n => [...n, { assigneeType: 'role', assigneeValue: '' }]); }
  function updateNotify(i, next) { setNotifyOnly(n => n.map((p, idx) => idx === i ? next : p)); }
  function removeNotify(i) { setNotifyOnly(n => n.filter((_, idx) => idx !== i)); }

  const incomplete = steps.some(s => !s.assigneeValue) || steps.length < 2;

  function handleSave() {
    const payload = {
      steps: steps.map((s, idx) => ({ order: idx + 1, assigneeType: s.assigneeType, assigneeValue: s.assigneeValue, fallback: s.fallback ?? null })),
      notifyOnly: notifyOnly.filter(p => p.assigneeValue),
    };
    onSave(payload);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <div>
            <h2 className="font-bold text-slate-900">Leave Approval Chain</h2>
            <p className="text-xs text-slate-500 mt-0.5">At least 2 steps required before HR's final confirmation. HR always confirms last.</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={16} /></button>
        </div>
        <div className="p-5 space-y-3">
          {steps.map((step, i) => (
            <div key={i} className="flex items-center gap-2 bg-slate-50 rounded-lg p-2.5">
              <span className="w-6 h-6 rounded-full bg-violet-100 text-violet-700 text-xs font-bold flex items-center justify-center shrink-0">{i + 1}</span>
              <AssigneePicker value={step} builtInRoles={builtInRoles} customRoles={customRoles} teachers={teachers} onChange={next => updateStep(i, next)} />
              <button onClick={() => removeStep(i)} disabled={steps.length <= 2}
                className="text-slate-400 hover:text-red-600 p-1 disabled:opacity-30 disabled:cursor-not-allowed shrink-0"><Trash2 size={14} /></button>
            </div>
          ))}
          <button onClick={addStep} className="text-xs font-semibold text-violet-600 hover:underline flex items-center gap-1">
            <Plus size={12} /> Add step
          </button>
          <div className="flex items-center gap-2 bg-slate-100 rounded-lg p-2.5 opacity-70">
            <span className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-700 text-xs font-bold flex items-center justify-center shrink-0">{steps.length + 1}</span>
            <span className="text-xs text-slate-600 font-medium">HR — final confirmation (fixed, always last)</span>
          </div>

          <div className="pt-3 border-t border-slate-100">
            <p className="text-xs font-semibold text-slate-600 mb-2">Notify only (never gates approval)</p>
            {notifyOnly.map((p, i) => (
              <div key={i} className="flex items-center gap-2 mb-2">
                <AssigneePicker value={p} builtInRoles={builtInRoles} customRoles={customRoles} teachers={teachers} onChange={next => updateNotify(i, next)} />
                <button onClick={() => removeNotify(i)} className="text-slate-400 hover:text-red-600 p-1 shrink-0"><Trash2 size={14} /></button>
              </div>
            ))}
            <button onClick={addNotify} className="text-xs font-semibold text-violet-600 hover:underline flex items-center gap-1">
              <Plus size={12} /> Add notify-only party
            </button>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button onClick={handleSave} disabled={incomplete || saving}
              className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 flex items-center gap-1.5 disabled:opacity-50">
              {saving ? <><span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" /> Saving…</> : <><Save size={13} /> Save Chain</>}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Document form ──────────────────────────────────────── */
function DocForm({ teachers, onClose, onSubmit, saving }) {
  const [form, setForm] = useState({ staffId:'', staffName:'', name:'', type:'contract', issuedDate:'', expiryDate:'', notes:'', fileUrl:'', status:'active' });
  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  function pickStaff(id) {
    const t = teachers.find(x => (x.id ?? x._id) === id);
    setForm(f => ({ ...f, staffId: id, staffName: t ? (t.name ?? `${t.firstName} ${t.lastName}`) : '' }));
  }
  const fCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <h2 className="font-bold text-slate-900">Add Staff Document</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={16} /></button>
        </div>
        <form onSubmit={e => { e.preventDefault(); onSubmit(form); }} className="p-5 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Staff Member *</label>
            <select required value={form.staffId} onChange={e => pickStaff(e.target.value)} className={fCls}>
              <option value="">Select staff…</option>
              {teachers.map(t => (
                <option key={t.id ?? t._id} value={t.id ?? t._id}>{t.name ?? `${t.firstName} ${t.lastName}`}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Document Name *</label>
            <input required value={form.name} onChange={e => set('name', e.target.value)} placeholder="e.g. Employment Contract 2025" className={fCls} />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Document Type *</label>
            <select value={form.type} onChange={e => set('type', e.target.value)} className={fCls}>
              {Object.entries(DOC_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Issue Date</label>
              <input type="date" value={form.issuedDate} onChange={e => set('issuedDate', e.target.value)} className={fCls} />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Expiry Date</label>
              <input type="date" value={form.expiryDate} onChange={e => set('expiryDate', e.target.value)} className={fCls} />
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Document Link <span className="font-normal text-slate-400">(optional)</span></label>
            <input type="url" value={form.fileUrl} onChange={e => set('fileUrl', e.target.value)}
              placeholder="https://drive.google.com/… or OneDrive / Dropbox link" className={fCls} />
            <p className="text-[11px] text-slate-400 mt-1">Paste a shareable link to the document stored in Google Drive, OneDrive, or Dropbox.</p>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Notes</label>
            <textarea rows={2} value={form.notes} onChange={e => set('notes', e.target.value)} placeholder="Any additional notes…" className={`${fCls} resize-none`} />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} disabled={saving} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button type="submit" disabled={saving} className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 flex items-center gap-1.5 disabled:opacity-50">
              {saving ? <><span className="w-3 h-3 border-2 border-white/40 border-t-white rounded-full animate-spin" /> Saving…</> : <><Save size={13} /> Save Document</>}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ── Itemized allowance/deduction row editor — sourced from Payroll
   Settings' catalogue (hrApi.payroll.config), not a hardcoded list, so
   the entry form always reflects whatever a school has actually
   configured. ── */
function ItemizedRows({ label, types, items, onChange }) {
  function updateItem(i, patch) { onChange(items.map((it, idx) => idx === i ? { ...it, ...patch } : it)); }
  function removeItem(i) { onChange(items.filter((_, idx) => idx !== i)); }
  function addItem() {
    const used = new Set(items.map(it => it.type));
    const next = types.find(t => !used.has(t.key)) ?? types[0];
    onChange([...items, { type: next?.key ?? '', amount: '' }]);
  }
  const total = items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const selCls = 'flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-violet-400/40';
  const numCls = 'w-24 rounded-lg border border-slate-200 px-2 py-1.5 text-xs text-right focus:outline-none focus:ring-2 focus:ring-violet-400/40';
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label className="text-xs font-semibold text-slate-600">{label}</label>
        <span className="text-xs font-semibold text-slate-500">{total.toLocaleString()}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-[11px] text-slate-400 italic mb-1.5">None added</p>
      ) : (
        <div className="space-y-1.5 mb-1.5">
          {items.map((it, i) => (
            <div key={i} className="flex items-center gap-1.5">
              <select value={it.type} onChange={e => updateItem(i, { type: e.target.value })} className={selCls}>
                {types.map(t => <option key={t.key} value={t.key}>{t.label}</option>)}
              </select>
              <input type="number" min="0" step="any" value={it.amount}
                onChange={e => updateItem(i, { amount: e.target.value })} className={numCls} placeholder="0" />
              <button type="button" onClick={() => removeItem(i)} className="text-slate-400 hover:text-red-600 p-1 shrink-0"><Trash2 size={12} /></button>
            </div>
          ))}
        </div>
      )}
      <button type="button" onClick={addItem} disabled={!types.length}
        className="text-xs font-semibold text-violet-600 hover:underline flex items-center gap-1 disabled:opacity-40 disabled:no-underline">
        <Plus size={11} /> Add {label.toLowerCase().replace(/s$/, '')}
      </button>
    </div>
  );
}

/* ── Payroll entry form ──────────────────────────────────── */
function PayrollForm({ teachers, defaultPeriod, record, sym, onClose, onSave, saving }) {
  const isEdit = !!record;

  // Itemized types + the school's statutory policy come from Payroll
  // Settings (hrApi.payroll.config) — the same source the Settings
  // screen edits, so a type added there is immediately usable here.
  const { data: cfgData } = useQuery({
    queryKey: ['hr', 'payroll', 'config'],
    queryFn:  () => hrApi.payroll.config.get(),
  });
  const cfg = cfgData?.data;
  const allowanceTypes = cfg?.allowanceTypes ?? [];
  const deductionTypes = cfg?.deductionTypes ?? [];

  const [form, setForm] = useState({
    staffId:     record?.staffId     ?? '',
    staffName:   record?.staffName   ?? '',
    payPeriod:   record?.payPeriod   ?? defaultPeriod,
    basicSalary: record?.basicSalary ?? '',
  });
  // Backward-compatible seed: a record saved before itemization existed
  // has a flat `allowances`/`deductions` number and no items array —
  // shown here as a single "Other" row rather than silently dropped.
  const [allowanceItems, setAllowanceItems] = useState(() =>
    record?.allowanceItems?.length ? record.allowanceItems.map(i => ({ ...i }))
      : record?.allowances ? [{ type: 'other', amount: record.allowances }] : []
  );
  const [deductionItems, setDeductionItems] = useState(() =>
    record?.deductionItems?.length ? record.deductionItems.map(i => ({ ...i }))
      : record?.deductions ? [{ type: 'other', amount: record.deductions }] : []
  );

  const [applyStatutory, setApplyStatutory] = useState(record?.applyStatutory ?? true);
  const statutoryDefaultSet = useRef(isEdit); // edit: record's own value always wins, never overwritten
  useEffect(() => {
    if (!statutoryDefaultSet.current && cfg) {
      setApplyStatutory(cfg.defaultApplyStatutory);
      statutoryDefaultSet.current = true;
    }
  }, [cfg]);

  const allowancesTotal = allowanceItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const deductionsTotal = deductionItems.reduce((s, it) => s + (Number(it.amount) || 0), 0);
  const gross = (Number(form.basicSalary) || 0) + allowancesTotal;
  const netBeforeStatutory = gross - deductionsTotal;
  const statutoryWillApply = applyStatutory && cfg?.statutory?.supported;

  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  function pickStaff(id) {
    const t = teachers.find(x => (x.userId ?? x.id ?? x._id) === id);
    set('staffId',   id);
    set('staffName', t ? (t.name ?? `${t.firstName} ${t.lastName}`) : '');
  }
  function submit(e) {
    e.preventDefault();
    onSave({
      ...form,
      basicSalary: Number(form.basicSalary),
      allowanceItems: allowanceItems.filter(it => it.type && Number(it.amount) > 0),
      deductionItems: deductionItems.filter(it => it.type && Number(it.amount) > 0),
      applyStatutory,
    });
  }

  const fCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100 sticky top-0 bg-white">
          <h2 className="font-bold text-slate-900">{isEdit ? 'Edit Payroll Entry' : 'Add Payroll Entry'}</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={16} /></button>
        </div>
        <form onSubmit={submit} className="p-5 space-y-4">

          {/* Staff */}
          {isEdit ? (
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Staff Member</label>
              <p className="text-sm font-medium text-slate-800 bg-slate-50 rounded-lg px-3 py-2">{record.staffName}</p>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Staff Member *</label>
              <select required value={form.staffId} onChange={e => pickStaff(e.target.value)} className={fCls}>
                <option value="">Select staff…</option>
                {teachers.map(t => {
                  const val = t.userId ?? t.id ?? t._id;
                  return <option key={val} value={val}>{t.name ?? `${t.firstName} ${t.lastName}`}</option>;
                })}
              </select>
            </div>
          )}

          {/* Pay period */}
          {isEdit ? (
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Pay Period</label>
              <p className="text-sm font-medium text-slate-800 bg-slate-50 rounded-lg px-3 py-2">{fmtPeriodLabel(record.payPeriod)}</p>
            </div>
          ) : (
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">Pay Period *</label>
              <input required type="month" value={form.payPeriod} onChange={e => set('payPeriod', e.target.value)} className={fCls} />
            </div>
          )}

          {/* Basic salary */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Basic Salary *</label>
            <input required type="number" min="0" step="any" value={form.basicSalary}
              onChange={e => set('basicSalary', e.target.value)} className={fCls} placeholder="0" />
          </div>

          {/* Itemized allowances/deductions — types come from Payroll Settings */}
          <ItemizedRows label="Allowances" types={allowanceTypes} items={allowanceItems} onChange={setAllowanceItems} />
          <ItemizedRows label="Deductions" types={deductionTypes} items={deductionItems} onChange={setDeductionItems} />

          {/* Statutory toggle */}
          <label className="flex items-center gap-2 text-xs text-slate-600">
            <input type="checkbox" checked={applyStatutory} onChange={e => setApplyStatutory(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-violet-600 focus:ring-violet-400" />
            Apply statutory deductions (PAYE/NSSF/SHIF/Housing Levy)
          </label>

          {/* Live summary */}
          <div className="rounded-xl bg-slate-50 border border-slate-100 px-4 py-3 grid grid-cols-3 gap-2 text-center">
            <div>
              <p className="text-[10px] text-slate-500 font-medium uppercase tracking-wide">Gross</p>
              <p className="text-sm font-bold text-slate-800 mt-0.5">{sym} {gross.toLocaleString()}</p>
            </div>
            <div className="border-x border-slate-200">
              <p className="text-[10px] text-slate-500 font-medium uppercase tracking-wide">Deductions</p>
              <p className="text-sm font-bold text-red-600 mt-0.5">− {sym} {deductionsTotal.toLocaleString()}</p>
            </div>
            <div>
              <p className="text-[10px] text-slate-500 font-medium uppercase tracking-wide">Net {statutoryWillApply ? '(before statutory)' : 'Pay'}</p>
              <p className="text-sm font-bold text-emerald-700 mt-0.5">{sym} {netBeforeStatutory.toLocaleString()}</p>
            </div>
          </div>
          {statutoryWillApply && (
            <p className="text-[11px] text-slate-400 -mt-2">
              Statutory deductions are computed on save from gross pay — final net pay will be lower than shown above.
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
            <button type="submit" disabled={saving} className="rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 flex items-center gap-1.5 disabled:opacity-50">
              {saving ? <><Loader2 size={13} className="animate-spin" /> Saving…</> : <><Save size={13} /> Save</>}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* ── Create login account modal ─────────────────────────── */
function CreateLoginModal({ staff, allStaffRoles = [], onClose, onConfirm, saving }) {
  const allRoles = allStaffRoles.map(r => ({ value: r.key, label: r.label }));

  // staffType is a free-text HR job-title field (e.g. "Front Office
  // Assistant", "Marketing"), NOT the system role key — it was previously
  // trusted directly as the pre-selected role, which silently granted the
  // wrong access whenever staffType didn't happen to match a real role's
  // key exactly (the common case). Only pre-fill when it genuinely IS a
  // valid role (a real convenience, not a guess); otherwise force an
  // explicit choice so an admin can't accidentally ship the wrong grant
  // without ever seeing a role selected at all.
  const staffTypeIsValidRole = allRoles.some(r => r.value === staff?.staffType);
  const [role, setRole] = useState(staffTypeIsValidRole ? staff.staffType : '');

  const name  = [staff?.firstName, staff?.lastName].filter(Boolean).join(' ');
  const email = staff?.email ?? '';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md">

        {/* Header */}
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-violet-50 flex items-center justify-center">
              <UserPlus size={15} className="text-violet-600" />
            </div>
            <div>
              <h2 className="font-bold text-slate-900 text-sm">Create Login Account</h2>
              <p className="text-[11px] text-slate-500">for {name}</p>
            </div>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={15} /></button>
        </div>

        <div className="p-5 space-y-4">
          {/* Summary */}
          <div className="rounded-xl bg-slate-50 border border-slate-100 px-4 py-3 space-y-1.5">
            <div className="flex gap-3 text-sm">
              <span className="text-slate-400 w-14 shrink-0 text-xs font-medium pt-0.5">Name</span>
              <span className="font-semibold text-slate-800">{name}</span>
            </div>
            <div className="flex gap-3 text-sm">
              <span className="text-slate-400 w-14 shrink-0 text-xs font-medium pt-0.5">Email</span>
              <span className="font-mono text-xs text-slate-700">{email}</span>
            </div>
          </div>

          {/* Role selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              System Role <span className="text-slate-400 font-normal">(controls what they can access)</span>
            </label>
            <select value={role} onChange={e => setRole(e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40 bg-white">
              <option value="" disabled>Select a role…</option>
              {allRoles.map(r => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </select>
            {!staffTypeIsValidRole && staff?.staffType && (
              <p className="text-[11px] text-amber-600 mt-1">
                Their staff type on file ("{staff.staffType}") isn't a system role — pick the correct one above.
              </p>
            )}
          </div>

          {/* What will happen */}
          <div className="rounded-xl bg-indigo-50 border border-indigo-100 px-4 py-3 space-y-1.5">
            <p className="text-[11px] font-semibold text-indigo-800 mb-1">What will happen</p>
            <p className="text-[11px] text-indigo-700">
              A login account will be created for <strong>{email}</strong> with a system-generated temporary password.
            </p>
            <p className="text-[11px] text-indigo-700">
              A welcome email will be sent to {name} with their credentials and a link to sign in.
              They will be prompted to set a new password on first login.
            </p>
          </div>

          {/* Actions */}
          <div className="flex gap-2.5 pt-1">
            <button onClick={onClose}
              className="flex-1 rounded-xl border border-slate-200 py-2.5 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
              Cancel
            </button>
            <button onClick={() => onConfirm({ name, email, role, staffId: staff?.staffId })}
              disabled={saving || !email || !role}
              className="flex-1 rounded-xl bg-violet-600 hover:bg-violet-700 py-2.5 text-sm font-semibold text-white transition disabled:opacity-50 flex items-center justify-center gap-2">
              {saving ? <Loader2 size={14} className="animate-spin" /> : <UserPlus size={14} />}
              {saving ? 'Creating…' : 'Create & Send Email'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Activate Existing User ────────────────────────────────────
   Real gap this closes: HR (teachers collection) and login accounts
   (users/Settings) are two independent systems with no guarantee every
   staff-type login has a matching HR profile — confirmed live for a
   school's own superadmin, who had a working login but zero HR
   presence. Picks from GET /teachers/unlinked-accounts (active,
   non-parent/student logins with no linked teacher record yet) and
   hands the pick to StaffFormModal as a `prefill` — no re-typing a name/
   email that already exists, and the email stays locked so it can't
   drift from the login it's meant to link to. */
function ActivateExistingUserModal({ onClose, onPick }) {
  const [search, setSearch] = useState('');
  const { data, isLoading, isError } = useQuery({
    queryKey: ['teachers', 'unlinked-accounts'],
    queryFn:  () => teachersApi.unlinkedAccounts(),
  });
  const accounts = data?.data ?? [];
  const filtered = accounts.filter(u => {
    if (!search) return true;
    const s = search.toLowerCase();
    return (u.name ?? '').toLowerCase().includes(s) || (u.email ?? '').toLowerCase().includes(s);
  });

  function pick(u) {
    // Best-effort split of a free-text name into firstName/lastName — the
    // form's fields are required but NOT locked (only email is), so HR
    // corrects this before saving rather than the guess being trusted as
    // final. A single-word name is left with an empty lastName rather than
    // duplicating the first name into it, so the required-field check
    // forces a real decision instead of silently guessing wrong.
    const parts = (u.name ?? '').trim().split(/\s+/).filter(Boolean);
    onPick({
      firstName: parts[0] ?? '',
      lastName:  parts.slice(1).join(' '),
      email:     u.email ?? '',
    });
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md max-h-[80vh] flex flex-col">
        <div className="flex items-center justify-between px-5 pt-5 pb-4 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-violet-50 flex items-center justify-center">
              <UserCheck size={15} className="text-violet-600" />
            </div>
            <div>
              <h2 className="font-bold text-slate-900 text-sm">Activate Existing User</h2>
              <p className="text-[11px] text-slate-500">Give a login-only account a real HR staff profile</p>
            </div>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-700 p-1"><X size={15} /></button>
        </div>

        <div className="px-5 pt-4">
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search by name or email…"
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40"
          />
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-1.5">
          {isLoading ? (
            <div className="flex justify-center py-8"><Loader2 size={20} className="animate-spin text-violet-400" /></div>
          ) : isError ? (
            <p className="text-sm text-red-600 text-center py-8">Failed to load accounts.</p>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-slate-400 text-center py-8">
              {accounts.length === 0
                ? 'Every active login at this school already has an HR staff profile.'
                : 'No match for that search.'}
            </p>
          ) : (
            filtered.map(u => (
              <button
                key={u.id}
                onClick={() => pick(u)}
                className="w-full flex items-center justify-between gap-3 rounded-xl border border-slate-100 hover:border-violet-200 hover:bg-violet-50/50 px-3 py-2.5 text-left transition"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-800 truncate">{u.name || '—'}</p>
                  <p className="text-xs text-slate-400 truncate">{u.email}</p>
                </div>
                <span className="shrink-0 text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 capitalize">
                  {(u.role ?? '').replace(/_/g, ' ')}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export default function HRPage() {
  const qc     = useQueryClient();
  const user   = useAuthStore(s => s.session?.user);
  const school = useAuthStore(s => s.session?.school);
  const can    = useAuthStore(s => s.can.bind(s));
  const sym    = school?.currencySymbol ?? 'KSh';
  const isAdminLevel = user?.role === 'admin' || user?.role === 'superadmin';
  /* isHR = true HR-class access (staff directory, aggregate stats — the
     things with no sub-permission of their own). Used to be isAdminLevel ||
     can('hr','read') (the COARSE grant) — but settings.js's _deriveApiPerms
     unions every sub-row's ticked actions into that same coarse array, so a
     role granted ONLY 'View Leave Requests' satisfied it too, and got the
     full Staff/Payroll/Documents page meant only for real HR (2026-09-29,
     found auditing why an Admissions Officer with just that one box ticked
     could see the entire staff directory + Add/Import/Activate Staff).
     Narrowed to an actual role-floor check, mirroring the server's own
     hrFloorOnly (hr.js's GET /summary) — matches every real school's 'hr'
     role today (that role's own key already satisfies this directly) with
     zero dependency on what its coarse array happens to contain. Each of
     the 6 Settings sub-permissions now ADDITIONALLY, independently unlocks
     only its own specific capability below — never the whole page. */
  // v5.279.0: or "Staff Tab & HR Overview" ticked (strict, as on the server).
  const isHR   = isAdminLevel || user?.role === 'hr' || can('hr__staff_overview', 'read');
  // Mark as paid: Admin, or "Release Payroll" ticked (hr.js _canReleasePayroll).
  const canReleasePayroll = isAdminLevel || can('hr__payroll_release', 'update');
  // v5.345.0: each of these follows its own row, as on the server. The Staff tab alone no longer shows payroll or documents.
  const access  = useAccess();
  const hrFloor = isAdminLevel || user?.role === 'hr';
  const canStaff = isHR && access.module('teachers');
  const canAddStaff    = access.row('teachers', 'create', 'create');
  const canRemoveStaff = access.row('teachers', 'delete', 'delete');
  const canInvite      = access.row('settings', 'users', 'create');
  const canApproveLeave   = isAdminLevel || can('hr', 'update', 'leave_approve');
  const canManageWorkflow = isAdminLevel || can('hr', 'manage_workflow');
  const canViewPayroll    = isAdminLevel || can('hr', 'read',   'payroll_view');
  const canManagePayroll  = hrFloor || access.strict('hr', 'payroll_view', 'create');
  const canDeletePayroll  = hrFloor || access.strict('hr', 'payroll_view', 'delete');
  const canViewDocuments  = isAdminLevel || can('hr', 'read',   'documents');
  const canCreateDocument = isAdminLevel || can('hr', 'create', 'documents');
  const canDeleteDocument = isAdminLevel || can('hr', 'delete', 'documents');
  // Recruitment (v5.318.0): its own view/manage pair, checked STRICTLY the
  // same way the server does (HR floor role, or an explicit
  // hr__recruitment_view / hr__recruitment_manage sub-grant) — a coarse
  // 'hr' grant from e.g. leave access must not reveal the tab or its
  // edit/hire controls.
  const canViewRecruitment   = hasRecruitmentAccess(user, 'read',   'recruitment_view');
  const canManageRecruitment = hasRecruitmentAccess(user, 'update', 'recruitment_manage');

  // Staff Performance & Development (v5.357.0): its own strict row, and only where the school has it on.
  const mayLineManagers  = access.strict('staff_performance', 'structure');
  const staffPerformanceOn = useStaffPerformance();
  const canLineManagers  = staffPerformanceOn && mayLineManagers;
  // My Growth is for anyone with a staff record, My Team for anyone with people reporting to them (v5.358.0).
  const { data: growthMe } = useQuery({ queryKey: ['staff-growth', 'me'], queryFn: staffGrowthApi.me, enabled: staffPerformanceOn, retry: false });
  const canPeopleGrowth  = staffPerformanceOn && ['people', 'recognition', 'frameworks'].some(row => access.strict('staff_performance', row));

  const [tab, setTab]                 = useState(() => canStaff ? 'staff' : 'leave');
  const [showLeaveForm, setLeaveForm] = useState(false);
  const [payPeriod, setPayPeriod]     = useState(() => new Date().toISOString().slice(0, 7));
  const [showDocForm, setDocForm]     = useState(false);
  const [docStaffFilter, setDocStaff] = useState('');
  const [payrollModal, setPayrollModal]     = useState(null);  // null | { mode:'add'|'edit', record:null|{...} }
  const [deletingPayroll, setDeletingPayroll] = useState(null);  // null | { id }
  const [downloadingPayslip, setDownloadingPayslip] = useState(null); // null | payroll record id
  const [staffModal, setStaffModal]           = useState(null);  // null | { mode:'add'|'edit', prefill?:{firstName,lastName,email,userId} }
  const [selectedStaff, setSelectedStaff]     = useState(null);  // null | teacher doc (for detail panel)
  const [showActivatePicker, setShowActivatePicker] = useState(false);
  const [staffSearch, setStaffSearch]         = useState('');
  const [createLoginStaff, setCreateLoginStaff] = useState(null); // null | teacher doc
  const [selectedStaffIds, setSelectedStaffIds] = useState(() => new Set());
  const { toast } = useToast();
  const [bulkInviteResult, setBulkInviteResult] = useState(null); // { created, skipped, errors }
  const [bulkInviting, setBulkInviting]         = useState(false);
  const [showWorkflowConfig, setShowWorkflowConfig] = useState(false);
  const [showPayrollSettings, setShowPayrollSettings] = useState(false);
  const [rejectPrompt, setRejectPrompt] = useState(null); // null | { id, kind: 'advance'|'resolve' }

  /* ── Queries ── */
  const { data: summaryData } = useQuery({
    queryKey: ['hr','summary'],
    queryFn:  hrApi.summary,
    enabled:  isHR,
  });

  const { data: teachersData } = useQuery({
    queryKey: ['teachers'],
    queryFn:  () => teachersApi.list({ limit: 100 }),
    enabled:  access.module('teachers'),
  });

  const { data: leaveData } = useQuery({
    queryKey: ['hr','leave'],
    queryFn:  () => hrApi.leave.list({}),
  });

  const { data: workflowConfigData } = useQuery({
    queryKey: ['hr','leave','workflow-config'],
    queryFn:  () => hrApi.leave.workflowConfig(),
    enabled:  canManageWorkflow,
  });
  const workflowConfig = workflowConfigData?.data?.steps?.length ? workflowConfigData.data : null;

  const { data: payrollData, isLoading: payLoading } = useQuery({
    queryKey: ['hr','payroll', payPeriod],
    queryFn:  () => hrApi.payroll.list({ period: payPeriod }),
    enabled:  canViewPayroll,
    staleTime: 0,
  });

  const { data: myPayrollData, isLoading: myPayLoading } = useQuery({
    queryKey: ['hr','payroll','mine', payPeriod],
    queryFn:  () => hrApi.payroll.mine({ period: payPeriod }),
    enabled:  !canViewPayroll,
    staleTime: 0,
  });

  const { data: docsData, isLoading: docsLoading } = useQuery({
    queryKey: ['hr','documents', docStaffFilter],
    queryFn:  () => hrApi.documents.list(docStaffFilter ? { staffId: docStaffFilter } : {}),
    enabled:  tab === 'documents' && canViewDocuments,
    staleTime: 60_000,
  });

  const { data: deptsData } = useQuery({
    queryKey: ['departments'],
    queryFn:  () => deptsApi.list(),
    select:   r => r?.data ?? (Array.isArray(r) ? r : []),
    staleTime: 60_000,
  });

  const { data: subjectsListData } = useQuery({
    queryKey: ['subjects-flat'],
    queryFn:  () => subjectsApi.list({ limit: 100 }),
    select:   r => r?.data ?? (Array.isArray(r) ? r : []),
    enabled:  !!staffModal,
    staleTime: 120_000,
  });

  // Fetch school users so we can detect which staff members have login accounts
  const { data: usersData } = useQuery({
    queryKey: ['settings-users'],
    queryFn:  () => settingsApi.users.list(),
    select:   r => r?.data?.users ?? r?.users ?? (Array.isArray(r?.data) ? r.data : []),
    enabled:  isHR && access.module('settings'),
    staleTime: 60_000,
  });

  // Fetch custom roles so we can offer them in the Create Login modal, and
  // so a leave/payroll workflow-chain delegate (not necessarily isHR) sees
  // custom roles as assignee options in WorkflowConfigModal.
  const { data: customRolesData } = useQuery({
    queryKey: ['settings', 'custom-roles'],
    queryFn:  () => settingsApi.customRoles.list(),
    select:   r => r?.data ?? [],
    enabled:  canManageWorkflow || (isHR && access.module('settings')),
    staleTime: 60_000,
  });

  // Fetch school settings to get configurable staff responsibilities
  const { data: schoolSettingsData } = useQuery({
    queryKey: ['school-settings-hr'],
    queryFn:  () => settingsApi.school.get(),
    select:   r => r?.data ?? {},
    staleTime: 10 * 60_000,
  });

  const teachers    = teachersData?.teachers ?? teachersData?.data ?? [];
  const leaves      = leaveData?.data        ?? leaveData?.requests   ?? [];
  const payrollRecs   = payrollData?.data    ?? payrollData?.records  ?? [];
  const myPayrollRec  = (myPayrollData?.data ?? myPayrollData?.records ?? [])[0] ?? null;
  const summary     = summaryData?.data      ?? summaryData           ?? {};
  const departments = deptsData   ?? [];
  const subjectsList= subjectsListData ?? [];
  const schoolUsers    = usersData ?? [];
  const customRolesList = customRolesData ?? [];
  const responsibilities = (Array.isArray(schoolSettingsData?.staffResponsibilities) && schoolSettingsData.staffResponsibilities.length > 0)
    ? schoolSettingsData.staffResponsibilities
    : DEFAULT_RESPONSIBILITIES;

  // School's own rename of a built-in role's display name (Settings ->
  // Roles & Permissions -> pencil icon on a system role). Never touches
  // custom-role labels, which are already the school's own text.
  const roleLabels = schoolSettingsData?.roleLabels ?? {};

  // Unified role list: built-in staff roles + school's custom roles.
  // Built-in labels go through the school's roleLabels override first, so a
  // rename made in Settings -> Roles & Permissions shows up everywhere here
  // too (staff list badges, the role filter, the login-creation dropdown).
  const allStaffRoles = [
    ...BUILT_IN_STAFF_ROLES.map(r => ({ ...r, label: roleLabels[r.key] || r.label })),
    ...customRolesList.map(cr => ({ key: cr.key, label: cr.label, color: 'bg-slate-100 text-slate-600' })),
  ];
  const roleColorMap = Object.fromEntries(allStaffRoles.map(r => [r.key, r.color]));
  const roleLabelMap = Object.fromEntries(allStaffRoles.map(r => [r.key, r.label]));
  const staffTypeName = t => roleLabelMap[t] ?? String(t).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  // A role hidden in Settings (school.hiddenSystemRoles — the eye-off icon
  // next to a role in Roles & Permissions) must stop being newly assignable
  // here too: HR's role pickers used to build their list purely from
  // STAFF_ROLE_KEYS, independent of Settings' own hide toggle, so a role an
  // admin hid there could still be handed to a new staff member, or picked
  // as a workflow-chain assignee, from HR. This only affects NEW
  // assignment — allStaffRoles (above) stays unfiltered so an existing
  // staff member who already holds a hidden role still shows the correct
  // badge label/color instead of falling back to a raw key.
  const hiddenSystemRoles  = schoolSettingsData?.hiddenSystemRoles ?? [];
  const assignableStaffRoles  = allStaffRoles.filter(r => !hiddenSystemRoles.includes(r.key));
  const assignableBuiltInRoles = allStaffRoles
    .filter(r => !hiddenSystemRoles.includes(r.key))
    .filter(r => BUILT_IN_STAFF_ROLES.some(b => b.key === r.key));

  const pendingLeaves = leaves.filter(l => l.status === 'pending');

  /* ── Mutations ── */
  const submitLeave = useMutation({
    mutationFn: hrApi.leave.submit,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','leave'] });
      setLeaveForm(false);
      toast.success('Leave request submitted.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to submit leave request.'),
  });

  const createDoc = useMutation({
    mutationFn: hrApi.documents.create,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','documents'] });
      setDocForm(false);
      toast.success('Document uploaded.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to upload document.'),
  });

  const removeDoc = useMutation({
    mutationFn: id => hrApi.documents.remove(id),
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','documents'] });
      toast.success('Document removed.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to remove document.'),
  });

  const resolveLeave = useMutation({
    mutationFn: ({ id, status, notes }) => hrApi.leave.resolve(id, { status, notes }),
    onSuccess:  (_, { status }) => {
      qc.invalidateQueries({ queryKey: ['hr','leave'] });
      toast.success(status === 'approved' ? 'Leave approved.' : 'Leave declined.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to update leave request.'),
  });

  const advanceLeave = useMutation({
    mutationFn: ({ id, status, notes }) => hrApi.leave.advance(id, { status, notes }),
    onSuccess:  (_, { status }) => {
      qc.invalidateQueries({ queryKey: ['hr','leave'] });
      toast.success(status === 'approved' ? 'Step approved.' : 'Step rejected.');
    },
    onError: err => toast.error(err?.message ?? 'You are not an approver at this step.'),
  });

  const saveWorkflowConfig = useMutation({
    mutationFn: (data) => hrApi.leave.saveWorkflowConfig(data),
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','leave','workflow-config'] });
      setShowWorkflowConfig(false);
      toast.success('Approval chain saved.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to save approval chain.'),
  });

  const savePayroll = useMutation({
    mutationFn: hrApi.payroll.save,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','payroll'] });
      qc.invalidateQueries({ queryKey: ['hr','summary'] });
      setPayrollModal(null);
      toast.success('Payroll entry saved.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to save payroll entry.'),
  });

  const deletePayroll = useMutation({
    mutationFn: hrApi.payroll.remove,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','payroll'] });
      qc.invalidateQueries({ queryKey: ['hr','summary'] });
      setDeletingPayroll(null);
      toast.success('Payroll entry deleted.');
    },
    onError:   err => toast.error(err?.message ?? 'Failed to delete payroll entry.'),
    onSettled: () => setDeletingPayroll(null),
  });

  const [payingPayroll, setPayingPayroll] = useState(null); // the confirmed records being marked as paid
  const setPayrollStatus = useMutation({
    mutationFn: ({ id, status }) => hrApi.payroll.setStatus(id, status),
    onSuccess:  (_, { status }) => {
      qc.invalidateQueries({ queryKey: ['hr','payroll'] });
      qc.invalidateQueries({ queryKey: ['hr','summary'] });
      qc.invalidateQueries({ queryKey: ['finance'] });
      toast.success(`Payroll marked as ${status}.`);
    },
    onError: err => toast.error(err?.message ?? 'Failed to update payroll status.'),
  });

  const copyPayroll = useMutation({
    mutationFn: hrApi.payroll.copy,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['hr','payroll'] });
      qc.invalidateQueries({ queryKey: ['hr','summary'] });
      toast.success('Payroll entries copied to new period.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to copy payroll entries.'),
  });

  const createTeacher = useMutation({
    mutationFn: teachersApi.create,
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['teachers'] });
      qc.invalidateQueries({ queryKey: ['hr','summary'] });
      setStaffModal(null);
      toast.success('Staff member added.');
    },
    onError: err => toast.error(err?.message ?? 'Failed to add staff member.'),
  });

  const updateTeacher = useMutation({
    mutationFn: ({ id, data }) => teachersApi.update(id, data),
    onSuccess:  updated => {
      qc.invalidateQueries({ queryKey: ['teachers'] });
      if (selectedStaff?.id === (updated?.id ?? updated?.data?.id)) {
        setSelectedStaff(updated?.data ?? updated);
      }
      setStaffModal(null);
      toast.success('Staff profile saved.');
    },
  });

  const inviteUser = useMutation({
    mutationFn: ({ name, email, role, staffId }) =>
      settingsApi.users.invite({ name, email, role, staffId }),
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ['settings-users'] });
      setCreateLoginStaff(null);
      toast.success(`Login account created. Welcome email sent to ${vars.email}.`);
    },
    onError: err => toast.error(err?.message ?? 'Failed to create login account.'),
  });

  const [bulkDeleteResult, setBulkDeleteResult] = useState(null);
  const [bulkDeleting, setBulkDeleting]         = useState(false);
  const [showStaffImport, setShowStaffImport]   = useState(false);
  const [staffTypeFilter, setStaffTypeFilter]   = useState('');

  async function bulkDeleteStaff(ids) {
    if (!window.confirm(
      `Permanently delete ${ids.length} staff member${ids.length !== 1 ? 's' : ''}? This cannot be undone.\n\n`
      + 'Their login is switched off and they are signed out (it moves to Removed users in Settings, where it can be reactivated). '
      + 'Someone who is also a parent here keeps parent access.\n\n'
      + 'Anyone who still teaches a subject, has timetable lessons or is a form teacher is skipped: hand those over first.'
      + (staffPerformanceOn ? '\n\nAnyone with role history or a line manager on record is kept as inactive instead. Someone others still report to is skipped.' : '')
    )) return;
    setBulkDeleting(true);
    setBulkDeleteResult(null);
    try {
      const res = await teachersApi.bulkRemove(ids);
      setBulkDeleteResult(res?.data ?? res);
      setSelectedStaffIds(new Set());
      qc.invalidateQueries({ queryKey: ['teachers'] });
      qc.invalidateQueries({ queryKey: ['hr', 'summary'] });
      qc.invalidateQueries({ queryKey: ['settings-users'] });
      qc.invalidateQueries({ queryKey: ['settings', 'users'] });
    } catch (err) {
      alert(err?.message ?? 'Failed to delete staff');
    } finally {
      setBulkDeleting(false);
    }
  }

  async function bulkInviteStaff(staffList) {
    setBulkInviting(true);
    setBulkInviteResult(null);
    try {
      const payload = staffList.map(t => ({
        name:  `${t.firstName ?? ''} ${t.lastName ?? ''}`.trim(),
        email: t.email,
        // staffType is a free-text HR job-title field ("Marketing",
        // "Librarian", ...), NOT the system role key — it's only a valid
        // role by coincidence when it happens to match one. This is a
        // best-effort default for the common case (bulk-selecting a batch
        // of actual teachers), not a guarantee: the server now validates
        // every row against the real role list (see settings.js's
        // _validateInviteRole) and rejects anything that doesn't match,
        // surfaced per-row in the result banner below rather than silently
        // creating a locked-out account like it used to.
        role:  t.staffType ?? 'teacher',
      }));
      const res = await settingsApi.users.bulkInvite(payload);
      setBulkInviteResult(res.data ?? res);
      setSelectedStaffIds(new Set());
      qc.invalidateQueries({ queryKey: ['settings-users'] });
    } catch (err) {
      alert(err?.message ?? 'Failed to create login accounts');
    } finally {
      setBulkInviting(false);
    }
  }

  const docs = docsData?.data ?? docsData?.documents ?? [];

  // Additive: each capability unlocks only its own tab, never the whole
  // page — see isHR's own comment above for why this replaced a single
  // all-or-nothing flag.
  const TABS = [
    ...(canStaff ? [{ id:'staff', label:'Staff', Icon: Users }] : []),
    { id:'leave', label:`${isHR ? 'Leave' : 'My Leaves'}${pendingLeaves.length ? ` (${pendingLeaves.length})` : ''}`, Icon: Calendar },
    ...(canViewPayroll
      ? [{ id:'payroll', label:'Payroll', Icon: Wallet }]
      : [{ id:'payslip', label:'My Payslip', Icon: Wallet }]),
    ...(canViewDocuments ? [{ id:'documents', label:'Documents', Icon: FolderOpen }] : []),
    ...(canViewRecruitment ? [{ id:'recruitment', label:'Recruitment', Icon: Briefcase }] : []),
    ...(staffPerformanceOn && growthMe?.data?.staffId ? [{ id:'growth', label:'My Growth', Icon: Sprout }] : []),
    ...(staffPerformanceOn && growthMe?.data?.reports ? [{ id:'team', label:'My Team', Icon: Users }] : []),
    ...(canPeopleGrowth ? [{ id:'people', label:'People & Growth', Icon: Sprout }] : []),
    ...(canLineManagers ? [{ id:'managers', label:'Line managers', Icon: Users }] : []),
  ];

  const prevPeriod = getPrevPeriod(payPeriod);

  /* Roving tabindex for the HR tablist: ArrowLeft/ArrowRight wrap,
     Home/End jump, selection follows focus (standard ARIA tabs pattern). */
  function handleTabKeyDown(e) {
    const idx = TABS.findIndex(t => t.id === tab);
    if (idx < 0) return;
    let next = null;
    if (e.key === 'ArrowRight')     next = (idx + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + TABS.length) % TABS.length;
    else if (e.key === 'Home')      next = 0;
    else if (e.key === 'End')       next = TABS.length - 1;
    if (next === null) return;
    e.preventDefault();
    const target = TABS[next];
    setTab(target.id);
    document.getElementById(`hr-tab-${target.id}`)?.focus();
  }

  /* ── CSV export helper ── */
  function exportPayrollCSV() {
    const header = ['Staff','Basic Salary','Allowances','Gross Salary','Deductions','Net Pay'];
    const rows = payrollRecs.map(p => [
      p.staffName ?? '',
      p.basicSalary ?? 0,
      p.allowances  ?? 0,
      p.grossSalary ?? 0,
      p.deductions  ?? 0,
      p.netSalary   ?? 0,
    ]);
    const totRow = [
      'TOTAL',
      payrollRecs.reduce((s,r) => s+(r.basicSalary||0), 0),
      payrollRecs.reduce((s,r) => s+(r.allowances||0), 0),
      payrollRecs.reduce((s,r) => s+(r.grossSalary||0), 0),
      payrollRecs.reduce((s,r) => s+(r.deductions||0), 0),
      payrollRecs.reduce((s,r) => s+(r.netSalary||0), 0),
    ];
    const csv = [header, ...rows, totRow].map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url  = URL.createObjectURL(blob);
    const el   = document.createElement('a');
    el.href = url; el.download = `payroll_${payPeriod}.csv`;
    el.click(); URL.revokeObjectURL(url);
  }

  /* ── Payslip PDF download (Payroll Phase 1, Step 7/8) ── */
  async function downloadPayslip(id) {
    setDownloadingPayslip(id);
    try {
      await hrApi.payroll.pdf(id);
    } catch (err) {
      toast.error(err?.message ?? 'Failed to download payslip.');
    } finally {
      setDownloadingPayslip(null);
    }
  }

  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-slate-900">{isHR ? 'HR & Staff' : 'My HR'}</h2>
          <p className="text-slate-500 text-sm mt-0.5">{isHR ? 'Leave management, payroll, staff and recruitment.' : 'Your leave requests and payslips.'}</p>
        </div>
        <div className="flex items-center gap-2">
          {tab === 'documents' && canCreateDocument && (
            <button onClick={() => setDocForm(true)} className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition">
              <Plus size={14} /> Add Document
            </button>
          )}
          <button onClick={() => setLeaveForm(true)} className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-sm font-semibold text-white hover:bg-violet-700 transition">
            <Plus size={14} /> Request Leave
          </button>
        </div>
      </div>

      {/* Stats (HR/admin only) */}
      {isHR && (
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
          <StatCard label="Total Staff"    value={summary.totalStaff ?? teachers.length} Icon={Users}      color="violet" />
          <StatCard label="Active"         value={summary.activeStaff ?? '—'}            Icon={UserCheck}  color="green"  />
          <StatCard label="On Leave"       value={summary.onLeave ?? '—'}                Icon={Clock}      color="amber"  />
          <StatCard label="Pending Leaves" value={summary.pendingLeaves ?? pendingLeaves.length} Icon={AlertCircle} color="red" />
          {canViewPayroll && <StatCard label="Net Payroll"    value={fmtMoney(summary.totalNetPayroll, sym)} sub={fmtPeriodLabel(payPeriod)} Icon={Wallet} color="blue" />}
        </div>
      )}

      {/* Tabs */}
      <div role="tablist" aria-label="HR sections" className="flex flex-wrap gap-1 bg-slate-100 rounded-lg p-1 w-fit max-w-full">
        {TABS.map(t => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} id={`hr-tab-${t.id}`} aria-controls={`hr-panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onKeyDown={handleTabKeyDown}
            onClick={() => setTab(t.id)}
            className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium whitespace-nowrap transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700 ${tab === t.id ? 'bg-white text-violet-800 shadow-sm' : 'text-slate-600 hover:text-slate-900'}`}>
            <t.Icon size={13} /> {t.label}
          </button>
        ))}
      </div>

      {/* ── STAFF TAB ── */}
      {tab === 'staff' && canStaff && (
        <div role="tabpanel" id="hr-panel-staff" aria-labelledby="hr-tab-staff">
          {/* Toolbar */}
          <div className="flex items-center gap-3 mb-4 flex-wrap">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
              <input
                value={staffSearch}
                onChange={e => setStaffSearch(e.target.value)}
                placeholder="Search staff by name…"
                className="w-full pl-9 pr-4 py-2 rounded-lg border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40"
              />
            </div>
            <select
              value={staffTypeFilter}
              onChange={e => setStaffTypeFilter(e.target.value)}
              className="text-sm px-3 py-2 border border-slate-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-violet-400/40 text-slate-700"
            >
              <option value="">All roles</option>
              {allStaffRoles.map(r => (
                <option key={r.key} value={r.key}>{r.label}</option>
              ))}
            </select>
            {access.row('teachers', 'import', 'create') && (
              <button
                onClick={() => setShowStaffImport(true)}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition">
                <Upload size={14} /> Import Staff
              </button>
            )}
            {canAddStaff && (
              <button
                onClick={() => setShowActivatePicker(true)}
                title="Give an existing login account (e.g. a superadmin added before HR existed for them) a real HR staff profile — no re-typing their name/email, and it links to their existing login instead of risking a duplicate."
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition">
                <UserCheck size={14} /> Activate Existing User
              </button>
            )}
            {canAddStaff && (
              <button
                onClick={() => setStaffModal({ mode: 'add' })}
                className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-sm font-semibold text-white hover:bg-violet-700 transition">
                <Plus size={14} /> Add Staff
              </button>
            )}
            <span className="text-xs text-slate-400 ml-auto">
              {teachers.length} staff member{teachers.length !== 1 ? 's' : ''}
            </span>
          </div>

          {/* Bulk action bar */}
          {selectedStaffIds.size > 0 && (
            <div className="flex items-center gap-3 px-4 py-2.5 mb-4 bg-slate-900 text-white rounded-xl text-sm">
              <span className="font-medium tabular-nums">{selectedStaffIds.size} selected</span>
              <button onClick={() => setSelectedStaffIds(new Set())} className="text-slate-400 hover:text-white transition ml-1">
                <X size={13} />
              </button>
              <div className="h-4 w-px bg-slate-700 mx-1" />
              {canInvite && <button
                onClick={() => {
                  const toInvite = teachers.filter(t => selectedStaffIds.has(t.id ?? t._id) && t.email);
                  bulkInviteStaff(toInvite);
                }}
                disabled={bulkInviting || bulkDeleting}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-50 transition text-xs font-medium"
              >
                {bulkInviting ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />}
                Create Login Accounts
              </button>}
              {canRemoveStaff && <button
                onClick={() => bulkDeleteStaff([...selectedStaffIds])}
                disabled={bulkDeleting || bulkInviting}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 disabled:opacity-50 transition text-xs font-medium"
              >
                {bulkDeleting ? <Loader2 size={12} className="animate-spin" /> : <UserMinus size={12} />}
                Delete Selected
              </button>}
            </div>
          )}

          {/* Bulk delete result banner */}
          {bulkDeleteResult && (
            <div className="flex items-start justify-between gap-3 px-4 py-2.5 mb-4 bg-red-50 border border-red-200 rounded-xl text-sm text-red-800">
              <div className="flex items-start gap-2 min-w-0">
                <Trash2 size={14} className="shrink-0 text-red-500 mt-0.5" />
                <div className="min-w-0">
                <span>
                  <span className="font-semibold">{bulkDeleteResult.deleted}</span> staff member{bulkDeleteResult.deleted !== 1 ? 's' : ''} deleted
                  {bulkDeleteResult.archived > 0 && <span> · <span className="font-semibold">{bulkDeleteResult.archived}</span> kept as inactive, because they have role history or a line manager on record</span>}
                  {bulkDeleteResult.usersDeleted > 0 && <span className="text-red-600"> · {bulkDeleteResult.usersDeleted} login{bulkDeleteResult.usersDeleted !== 1 ? 's' : ''} switched off</span>}
                  {bulkDeleteResult.logins?.parent_kept > 0 && <span className="text-red-600"> ({bulkDeleteResult.logins.parent_kept} kept parent access)</span>}
                </span>
                {bulkDeleteResult.skipped?.length > 0 && (
                  <div className="mt-1.5 text-xs text-amber-800">
                    <p className="font-semibold">{bulkDeleteResult.skipped.length} not deleted:</p>
                    <ul className="list-disc ml-4 space-y-0.5">
                      {bulkDeleteResult.skipped.map(s => <li key={s.id}>{s.reason}</li>)}
                    </ul>
                  </div>
                )}
                </div>
              </div>
              <button onClick={() => setBulkDeleteResult(null)} className="text-red-400 hover:text-red-700 transition">
                <X size={13} />
              </button>
            </div>
          )}

          {/* Bulk invite result banner */}
          {bulkInviteResult && (
            <div className="mb-4">
              <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-emerald-50 border border-emerald-200 rounded-xl text-sm text-emerald-800">
                <div className="flex items-center gap-2">
                  <Check size={14} className="shrink-0 text-emerald-600" />
                  <span>
                    <span className="font-semibold">{bulkInviteResult.created}</span> login account{bulkInviteResult.created !== 1 ? 's' : ''} created
                    {bulkInviteResult.skipped > 0 && <span className="text-emerald-600"> · {bulkInviteResult.skipped} already had accounts (skipped)</span>}
                    {bulkInviteResult.errors?.length > 0 && <span className="text-amber-700"> · {bulkInviteResult.errors.length} failed</span>}
                    {bulkInviteResult.created > 0 && <span className="text-emerald-600"> · Welcome emails sent</span>}
                  </span>
                </div>
                <button onClick={() => setBulkInviteResult(null)} className="text-emerald-500 hover:text-emerald-800 transition">
                  <X size={13} />
                </button>
              </div>
              {/* Each staff member's staff type (job title) rarely matches a real
                  system role — this is exactly why bulk invite now validates per
                  row server-side rather than silently granting whatever staffType
                  happened to say. Show the actual reason, not just a count, so an
                  admin can fix it (usually: use Create Login Account on that one
                  person instead, and pick the correct role explicitly). */}
              {bulkInviteResult.errors?.length > 0 && (
                <div className="mt-1.5 px-4 py-2.5 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-800 space-y-1">
                  {bulkInviteResult.errors.map((e, i) => (
                    <p key={i}><span className="font-medium">{e.email}</span> — {e.message}</p>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Grid */}
          {(() => {
            const q = staffSearch.trim().toLowerCase();
            const filtered = teachers.filter(t => {
              if (staffTypeFilter) {
                // 'teacher' is a special case, same reasoning as teachers.js's
                // GET /?teachingOnly=true (server-side fix, same investigation):
                // most schools never bother setting staffType for their
                // majority-teacher headcount, so a strict equality check here
                // undercounts real teachers to just the handful explicitly
                // labeled — reported live: this exact filter, set to
                // "Teacher", returned only 2 people at a school with over a
                // dozen real teachers. Also match anyone with a populated
                // subjects list, regardless of what staffType (if anything)
                // they were given.
                const isTeacherMatch = staffTypeFilter === 'teacher'
                  ? (t.staffType === 'teacher' || (t.subjectIds ?? t.subjects ?? []).length > 0)
                  : t.staffType === staffTypeFilter;
                if (!isTeacherMatch) return false;
              }
              if (!q) return true;
              return `${t.firstName} ${t.lastName}`.toLowerCase().includes(q) ||
                (t.email ?? '').toLowerCase().includes(q) ||
                (t.staffId ?? '').toLowerCase().includes(q);
            });

            const emailSet = new Set(schoolUsers.map(u => (u.email ?? '').toLowerCase()));
            const hasAccount = t => t.email && emailSet.has(t.email.toLowerCase());

            // roleColorMap / roleLabelMap — derived from BUILT_IN_STAFF_ROLES + custom roles above
            const EXTRA_ROLES_LABELS = Object.fromEntries(responsibilities.map(r => [r.value, r.label]));
            const STATUS_COLORS = {
              active:'bg-emerald-100 text-emerald-700', on_leave:'bg-amber-100 text-amber-700',
              inactive:'bg-slate-100 text-slate-500', terminated:'bg-red-100 text-red-600',
            };

            if (filtered.length === 0) return (
              <div className="text-center py-16">
                <Users size={32} className="mx-auto text-slate-300 mb-3" />
                <p className="text-slate-500 text-sm">{q ? `No staff match "${q}"` : 'No staff records found.'}</p>
                {!q && canAddStaff && (
                  <button onClick={() => setStaffModal({ mode:'add' })}
                    className="mt-3 text-violet-600 text-sm hover:underline">Add the first staff member</button>
                )}
              </div>
            );

            return (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {filtered.map((t, i) => {
                  const tid         = t.id ?? t._id;
                  const dept        = departments.find(d => d.id === t.departmentId);
                  const displayName = [t.title, t.firstName, t.lastName].filter(Boolean).join(' ');
                  const hasLogin    = hasAccount(t);
                  const isSelected  = selectedStaffIds.has(tid);
                  return (
                    <motion.div
                      key={tid}
                      initial={{ opacity:0, y:8 }} animate={{ opacity:1, y:0 }} transition={{ delay: i * 0.025 }}
                      onClick={() => setSelectedStaff(t)}
                      className={`bg-white rounded-xl border p-4 cursor-pointer hover:shadow-sm transition group relative ${
                        isSelected ? 'border-violet-400 ring-1 ring-violet-300' : 'border-slate-200 hover:border-violet-300'
                      }`}
                    >
                      {/* Checkbox — stops propagation so it doesn't open the detail panel */}
                      {(canInvite || canRemoveStaff) && (
                        <div
                          className="absolute top-3 right-3 z-10"
                          onClick={e => {
                            e.stopPropagation();
                            setSelectedStaffIds(prev => {
                              const next = new Set(prev);
                              next.has(tid) ? next.delete(tid) : next.add(tid);
                              return next;
                            });
                          }}
                        >
                          <input
                            type="checkbox"
                            readOnly
                            checked={isSelected}
                            className="w-3.5 h-3.5 rounded border-slate-300 text-violet-600 focus:ring-violet-400/40 cursor-pointer"
                          />
                        </div>
                      )}

                      <div className="flex items-start gap-3">
                        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-violet-100 text-violet-700 font-bold text-sm">
                          {initials(displayName)}
                        </div>
                        <div className="flex-1 min-w-0 pr-5">
                          <div className="flex items-center gap-1.5">
                            <p className="font-semibold text-slate-900 text-sm truncate">{displayName}</p>
                            {hasLogin && (
                              <KeyRound size={10} className="shrink-0 text-violet-400" title="Has login account" />
                            )}
                          </div>
                          <p className="text-xs text-slate-400 truncate mt-0.5">{t.specialization || t.email}</p>
                          {/* Type + status */}
                          <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                            {t.staffType && (
                              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${roleColorMap[t.staffType] ?? 'bg-slate-100 text-slate-500'}`}>
                                {roleLabelMap[t.staffType] ?? t.staffType}
                              </span>
                            )}
                            <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${STATUS_COLORS[t.status] ?? 'bg-slate-100 text-slate-500'}`}>
                              {t.status ?? 'active'}
                            </span>
                            {usersData && !hasLogin && t.email && (
                              <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold bg-amber-50 text-amber-700 flex items-center gap-0.5">
                                <ShieldAlert size={8} /> No login
                              </span>
                            )}
                          </div>
                        </div>
                        {!isSelected && <ChevronRight size={14} className="text-slate-300 group-hover:text-violet-400 shrink-0 mt-1 transition" />}
                      </div>

                      {/* Department + extra roles */}
                      {(dept || (t.extraRoles ?? []).length > 0) && (
                        <div className="mt-2.5 pt-2.5 border-t border-slate-50 flex items-center gap-2 flex-wrap">
                          {dept && (
                            <span className="text-[10px] text-slate-500 truncate">{dept.name}</span>
                          )}
                          {(t.extraRoles ?? []).slice(0, 2).map(r => (
                            <span key={r} className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                              {EXTRA_ROLES_LABELS[r] ?? r}
                            </span>
                          ))}
                          {(t.extraRoles ?? []).length > 2 && (
                            <span className="text-[10px] text-slate-400">+{(t.extraRoles ?? []).length - 2}</span>
                          )}
                        </div>
                      )}
                    </motion.div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

      {/* ── LEAVE TAB ── */}
      {tab === 'leave' && (
        <div role="tabpanel" id="hr-panel-leave" aria-labelledby="hr-tab-leave" className="space-y-3">
          {canManageWorkflow && (
            <div className="flex justify-end">
              <button onClick={() => setShowWorkflowConfig(true)}
                className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50">
                <Edit2 size={12} /> {workflowConfig ? 'Edit approval chain' : 'Configure approval chain'}
              </button>
            </div>
          )}
          {leaves.length === 0 ? (
            <div className="text-center py-16">
              <Calendar size={32} className="mx-auto text-slate-300 mb-3" />
              <p className="text-slate-500 text-sm">No leave requests yet.</p>
              <button onClick={() => setLeaveForm(true)} className="mt-3 text-violet-600 text-sm hover:underline">Submit your first request</button>
            </div>
          ) : (
            leaves.map((l, i) => {
              const chained    = l.currentStepOrder != null;
              const totalSteps = workflowConfig?.steps?.length ?? 0;
              const inChain    = chained && l.status === 'pending' && l.currentStepOrder <= totalSteps;
              const atHrFinal  = chained ? l.currentStepOrder > totalSteps : true;
              return (
                <motion.div key={l.id} initial={{ opacity:0, y:8 }} animate={{ opacity:1, y:0 }} transition={{ delay: i * 0.04 }}
                  className="bg-white rounded-xl border border-slate-200 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1">
                        <Badge cls={LEAVE_COLORS[l.type] ?? 'bg-slate-100 text-slate-600'} text={LEAVE_TYPES[l.type] ?? l.type} />
                        <Badge cls={STATUS_COLORS[l.status] ?? 'bg-slate-100 text-slate-600'} text={l.status} />
                        {chained && l.status === 'pending' && (
                          <span className="rounded-full px-1.5 py-0.5 text-[10px] font-semibold bg-violet-100 text-violet-700">
                            {inChain ? `Step ${l.currentStepOrder} of ${totalSteps}` : 'Awaiting HR confirmation'}
                          </span>
                        )}
                      </div>
                      <p className="font-medium text-slate-900 text-sm">{l.staffName}</p>
                      <p className="text-xs text-slate-500">{fmtDate(l.startDate)} – {fmtDate(l.endDate)} · {l.days} day{l.days !== 1 ? 's' : ''}</p>
                      {l.reason && <p className="text-xs text-slate-600 mt-1 italic">"{l.reason}"</p>}
                      {l.notes  && <p className="text-xs text-slate-500 mt-0.5">Note: {l.notes}</p>}
                    </div>
                    {l.status === 'pending' && inChain && (
                      <div className="flex gap-1.5 shrink-0">
                        <button onClick={() => advanceLeave.mutate({ id: l.id, status:'approved' })}
                          className="flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 transition">
                          <Check size={11} /> Approve
                        </button>
                        <button onClick={() => setRejectPrompt({ id: l.id, kind: 'advance' })}
                          className="flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 transition">
                          <X size={11} /> Reject
                        </button>
                      </div>
                    )}
                    {canApproveLeave && l.status === 'pending' && atHrFinal && (
                      <div className="flex gap-1.5 shrink-0">
                        <button onClick={() => resolveLeave.mutate({ id: l.id, status:'approved' })}
                          className="flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 transition">
                          <Check size={11} /> {chained ? 'Confirm' : 'Approve'}
                        </button>
                        <button onClick={() => setRejectPrompt({ id: l.id, kind: 'resolve' })}
                          className="flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700 transition">
                          <X size={11} /> Reject
                        </button>
                      </div>
                    )}
                  </div>
                </motion.div>
              );
            })
          )}
        </div>
      )}

      {rejectPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onClick={e => e.target === e.currentTarget && setRejectPrompt(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5">
            <h2 className="font-bold text-slate-900 mb-1">Reason for rejecting</h2>
            <p className="text-xs text-slate-500 mb-3">A reason is required so the requester understands why.</p>
            <form onSubmit={e => {
              e.preventDefault();
              const notes = e.target.elements.reason.value.trim();
              if (!notes) return;
              const mutation = rejectPrompt.kind === 'advance' ? advanceLeave : resolveLeave;
              mutation.mutate({ id: rejectPrompt.id, status: 'rejected', notes });
              setRejectPrompt(null);
            }}>
              <textarea name="reason" required rows={3} autoFocus placeholder="e.g. Insufficient notice given…"
                className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400/40 resize-none" />
              <div className="flex justify-end gap-2 pt-3">
                <button type="button" onClick={() => setRejectPrompt(null)} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">Cancel</button>
                <button type="submit" className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700">Reject</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showWorkflowConfig && (
        <WorkflowConfigModal
          config={workflowConfig}
          builtInRoles={assignableBuiltInRoles}
          customRoles={customRolesData ?? []}
          teachers={teachers}
          saving={saveWorkflowConfig.isPending}
          onClose={() => setShowWorkflowConfig(false)}
          onSave={data => saveWorkflowConfig.mutate(data)}
        />
      )}

      {/* ── PAYROLL TAB ── */}
      {payingPayroll && <PaySalariesPanel records={payingPayroll} fmt={n => fmtMoney(n, sym)} periodLabel={fmtPeriodLabel(payPeriod)} onClose={() => setPayingPayroll(null)} />}
      {tab === 'payroll' && canViewPayroll && (
        <div role="tabpanel" id="hr-panel-payroll" aria-labelledby="hr-tab-payroll" className="space-y-4">
          {/* Toolbar */}
          <div className="flex items-center justify-between gap-3 flex-wrap">
            {/* Left: period picker */}
            <div className="flex items-center gap-3 flex-wrap">
              <label className="text-sm font-medium text-slate-700">Pay Period:</label>
              <input type="month" value={payPeriod} onChange={e => setPayPeriod(e.target.value)}
                className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />

              {/* Copy from previous period */}
              {canManagePayroll && (
                <button
                  onClick={() => copyPayroll.mutate({ sourcePeriod: prevPeriod, targetPeriod: payPeriod })}
                  disabled={copyPayroll.isPending}
                  title={`Copy salary data from ${fmtPeriodLabel(prevPeriod)}`}
                  className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 transition"
                >
                  {copyPayroll.isPending
                    ? <Loader2 size={13} className="animate-spin" />
                    : <Copy size={13} />}
                  Copy from {fmtPeriodLabel(prevPeriod)}
                </button>
              )}

              {copyPayroll.isSuccess && (
                <span className="text-xs text-emerald-600 font-medium">
                  {copyPayroll.data?.copied === 0
                    ? `Nothing to copy from ${fmtPeriodLabel(prevPeriod)}`
                    : `${copyPayroll.data?.copied} record(s) copied`}
                </span>
              )}
            </div>

            {/* Right: settings + add + export */}
            <div className="flex items-center gap-2">
              {canManagePayroll && (
                <button onClick={() => setShowPayrollSettings(true)}
                  className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
                  <Settings size={13} /> Payroll Settings
                </button>
              )}
              {canManagePayroll && (
                <button onClick={() => setPayrollModal({ mode:'add', record: null })}
                  className="flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-700 transition">
                  <Plus size={13} /> Add Entry
                </button>
              )}
              {payrollRecs.length > 0 && (isHR || can('hr', 'read', 'payroll_export')) && (
                <button onClick={exportPayrollCSV}
                  className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
                  <Download size={13} /> Export CSV
                </button>
              )}
            </div>
          </div>

          {/* Error from copy/save */}
          {copyPayroll.isError && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-4 py-2 text-sm text-red-700">
              {copyPayroll.error?.message ?? 'Copy failed'}
            </div>
          )}

          {/* Loading */}
          {payLoading ? (
            <div className="flex items-center justify-center gap-2 text-slate-400 text-sm py-12">
              <Loader2 size={16} className="animate-spin" /> Loading payroll…
            </div>
          ) : payrollRecs.length === 0 ? (
            <div className="text-center py-16">
              <Wallet size={32} className="mx-auto text-slate-300 mb-3" />
              <p className="text-slate-500 text-sm font-medium">No payroll records for {fmtPeriodLabel(payPeriod)}</p>
              <p className="text-xs text-slate-400 mt-1 mb-4">
                Add entries manually or copy from a previous month.
              </p>
              {canManagePayroll && (
                <button onClick={() => setPayrollModal({ mode:'add', record: null })}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-4 py-2 text-sm font-semibold text-white hover:bg-violet-700 transition">
                  <Plus size={13} /> Add Entry
                </button>
              )}
            </div>
          ) : (
            <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
              {/* Period status summary */}
              {(() => {
                const draftCount     = payrollRecs.filter(p => (p.status ?? 'draft') === 'draft').length;
                const confirmedCount = payrollRecs.filter(p => p.status === 'confirmed').length;
                const paidCount      = payrollRecs.filter(p => p.status === 'paid').length;
                return (
                  <div className="flex items-center gap-3 px-4 py-2.5 bg-slate-50 border-b border-slate-100 text-xs text-slate-500">
                    <span>{payrollRecs.length} record{payrollRecs.length !== 1 ? 's' : ''}</span>
                    <span className="text-slate-200">|</span>
                    {draftCount     > 0 && <span className="bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded-full font-medium">{draftCount} draft</span>}
                    {confirmedCount > 0 && <span className="bg-blue-50 text-blue-700 px-1.5 py-0.5 rounded-full font-medium">{confirmedCount} confirmed</span>}
                    {paidCount      > 0 && <span className="bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded-full font-medium">{paidCount} paid</span>}
                    {confirmedCount > 1 && canReleasePayroll && (
                      <button type="button" onClick={() => setPayingPayroll(payrollRecs.filter(p => p.status === 'confirmed'))} className="ml-auto flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"><CreditCard size={12} /> Mark all {confirmedCount} confirmed as paid</button>
                    )}
                  </div>
                );
              })()}
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50 text-xs font-semibold text-slate-500 uppercase tracking-wider">
                      <th className="px-4 py-3 text-left">Staff</th>
                      <th className="px-4 py-3 text-right">Basic</th>
                      <th className="px-4 py-3 text-right">Allowances</th>
                      <th className="px-4 py-3 text-right">Gross</th>
                      <th className="px-4 py-3 text-right">Deductions</th>
                      <th className="px-4 py-3 text-right">Net Pay</th>
                      <th className="px-4 py-3 text-center">Status</th>
                      <th className="px-4 py-3 text-center w-24">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {payrollRecs.map(p => {
                      const isDeleting   = deletingPayroll?.id === p.id;
                      const isSettingStatus = setPayrollStatus.isPending && setPayrollStatus.variables?.id === p.id;
                      const status       = p.status ?? 'draft';
                      const isDraft      = status === 'draft';
                      const isConfirmed  = status === 'confirmed';
                      const isPaid       = status === 'paid';
                      const canEdit      = isDraft;    // only draft records can be edited

                      return (
                        <tr key={p.id ?? p.staffId} className="hover:bg-slate-50/70 transition group">
                          <td className="px-4 py-3 font-medium text-slate-900">{p.staffName}</td>
                          <td className="px-4 py-3 text-right text-slate-600">{fmtMoney(p.basicSalary, sym)}</td>
                          <td className="px-4 py-3 text-right text-slate-600">{fmtMoney(p.allowances, sym)}</td>
                          <td className="px-4 py-3 text-right text-slate-600">{fmtMoney(p.grossSalary, sym)}</td>
                          <td className="px-4 py-3 text-right text-red-600">− {fmtMoney(p.deductions, sym)}</td>
                          <td className="px-4 py-3 text-right font-bold text-emerald-700">{fmtMoney(p.netSalary, sym)}</td>
                          <td className="px-4 py-3 text-center">
                            <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${PAYROLL_STATUS[status] ?? PAYROLL_STATUS.draft}`}>
                              {status}
                            </span>
                            {isPaid && p.paidAt && <span className="block text-[10px] text-slate-500 mt-0.5">{new Date(p.paidAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center justify-center gap-1">
                              {/* Edit — only on draft records */}
                              {canEdit && canManagePayroll && (
                                <button
                                  onClick={() => setPayrollModal({ mode:'edit', record: p })}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-violet-600 hover:bg-violet-50 transition opacity-0 group-hover:opacity-100"
                                  title="Edit">
                                  <Edit2 size={13} />
                                </button>
                              )}
                              {/* Confirm — draft → confirmed (HR) */}
                              {isDraft && canManagePayroll && (
                                <button
                                  disabled={isSettingStatus}
                                  onClick={() => setPayrollStatus.mutate({ id: p.id, status: 'confirmed' })}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition opacity-0 group-hover:opacity-100 disabled:opacity-40"
                                  title="Confirm payroll">
                                  {isSettingStatus ? <Loader2 size={13} className="animate-spin" /> : <ShieldCheck size={13} />}
                                </button>
                              )}
                              {/* Mark as Paid — confirmed → paid (admin only) */}
                              {isConfirmed && canReleasePayroll && (
                                <button
                                  disabled={isSettingStatus}
                                  onClick={() => setPayingPayroll([p])}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 transition opacity-0 group-hover:opacity-100 disabled:opacity-40"
                                  title="Mark as paid">
                                  {isSettingStatus ? <Loader2 size={13} className="animate-spin" /> : <CreditCard size={13} />}
                                </button>
                              )}
                              {/* Paid by mistake: back to confirmed. The server keeps a copy of what it said. */}
                              {isPaid && canReleasePayroll && (
                                <button
                                  disabled={isSettingStatus}
                                  onClick={() => { if (confirm(`Mark ${p.staffName}'s salary as not paid? It will no longer count as money out.`)) setPayrollStatus.mutate({ id: p.id, status: 'confirmed' }); }}
                                  className="p-1.5 rounded-lg text-slate-400 hover:text-amber-600 hover:bg-amber-50 transition opacity-0 group-hover:opacity-100 disabled:opacity-40"
                                  title="Mark as not paid">
                                  {isSettingStatus ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
                                </button>
                              )}
                              {/* Download payslip PDF */}
                              <button
                                disabled={downloadingPayslip === p.id}
                                onClick={() => downloadPayslip(p.id)}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-violet-600 hover:bg-violet-50 disabled:opacity-40 transition opacity-0 group-hover:opacity-100"
                                title="Download payslip">
                                {downloadingPayslip === p.id ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                              </button>
                              {/* Delete — not once paid: mark it as not paid first */}
                              {canDeletePayroll && !isPaid && (
                              <button
                                disabled={isDeleting || deletePayroll.isPending}
                                onClick={() => {
                                  if (confirm(`Remove ${p.staffName}'s payroll for ${fmtPeriodLabel(p.payPeriod)}?`)) {
                                    setDeletingPayroll({ id: p.id });
                                    deletePayroll.mutate(p.id);
                                  }
                                }}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-red-500 hover:bg-red-50 disabled:opacity-40 transition opacity-0 group-hover:opacity-100"
                                title="Delete">
                                {isDeleting ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                              </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                    {/* Totals row */}
                    <tr className="bg-slate-50 font-semibold border-t border-slate-200">
                      <td className="px-4 py-3 text-slate-700">Total</td>
                      <td className="px-4 py-3 text-right">{fmtMoney(payrollRecs.reduce((s,r) => s+(r.basicSalary||0), 0), sym)}</td>
                      <td className="px-4 py-3 text-right">{fmtMoney(payrollRecs.reduce((s,r) => s+(r.allowances||0), 0), sym)}</td>
                      <td className="px-4 py-3 text-right">{fmtMoney(payrollRecs.reduce((s,r) => s+(r.grossSalary||0), 0), sym)}</td>
                      <td className="px-4 py-3 text-right text-red-600">− {fmtMoney(payrollRecs.reduce((s,r) => s+(r.deductions||0), 0), sym)}</td>
                      <td className="px-4 py-3 text-right text-emerald-700">{fmtMoney(payrollRecs.reduce((s,r) => s+(r.netSalary||0), 0), sym)}</td>
                      <td colSpan={2} />
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── DOCUMENTS TAB ── */}
      {tab === 'documents' && canViewDocuments && (
        <div role="tabpanel" id="hr-panel-documents" aria-labelledby="hr-tab-documents" className="space-y-4">
          {/* Filter by staff */}
          <div className="flex items-center gap-3">
            <label className="text-sm font-medium text-slate-700">Filter by staff:</label>
            <select value={docStaffFilter} onChange={e => setDocStaff(e.target.value)}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40">
              <option value="">All staff</option>
              {teachers.map(t => (
                <option key={t._id ?? t.id} value={t._id ?? t.id}>
                  {t.name ?? `${t.firstName} ${t.lastName}`}
                </option>
              ))}
            </select>
          </div>

          {docsLoading ? (
            <div className="grid md:grid-cols-2 gap-3">
              {[...Array(4)].map((_, i) => <div key={i} className="h-24 bg-white rounded-xl border border-slate-200 animate-pulse" />)}
            </div>
          ) : docs.length === 0 ? (
            <div className="text-center py-16">
              <FolderOpen size={32} className="mx-auto text-slate-300 mb-3" />
              <p className="text-slate-500 text-sm">No documents recorded yet.</p>
              {canCreateDocument && (
                <button onClick={() => setDocForm(true)} className="mt-3 text-violet-600 text-sm hover:underline">Add first document</button>
              )}
            </div>
          ) : (
            <div className="grid md:grid-cols-2 gap-3">
              {docs.map((d, i) => {
                const isExpired = d.expiryDate && new Date(d.expiryDate) < new Date();
                return (
                  <motion.div key={d.id ?? d._id} initial={{ opacity:0, y:8 }} animate={{ opacity:1, y:0 }} transition={{ delay: i * 0.04 }}
                    className="bg-white rounded-xl border border-slate-200 p-4 group">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <Badge cls={DOC_COLORS[d.type] ?? DOC_COLORS.other} text={DOC_TYPES[d.type] ?? d.type} />
                          {isExpired && <Badge cls="bg-red-100 text-red-600" text="Expired" />}
                        </div>
                        <p className="font-semibold text-slate-900 text-sm truncate">{d.name}</p>
                        <p className="text-xs text-slate-500 mt-0.5">{d.staffName || 'Unknown staff'}</p>
                        <div className="flex gap-3 mt-2 text-xs text-slate-400">
                          {d.issuedDate && <span>Issued: {fmtDate(d.issuedDate)}</span>}
                          {d.expiryDate && <span className={isExpired ? 'text-red-500 font-medium' : ''}>Expires: {fmtDate(d.expiryDate)}</span>}
                        </div>
                        {d.notes && <p className="text-xs text-slate-500 mt-1.5 italic truncate">"{d.notes}"</p>}
                        {d.fileUrl && (
                          <a href={d.fileUrl} target="_blank" rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 mt-2 text-xs font-medium text-violet-600 hover:text-violet-700 hover:underline">
                            <ExternalLink size={11} /> View Document
                          </a>
                        )}
                      </div>
                      {canDeleteDocument && (
                        <button
                          onClick={() => { if (confirm(`Remove "${d.name}"?`)) removeDoc.mutate(d.id ?? d._id); }}
                          className="shrink-0 p-1.5 text-slate-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition opacity-0 group-hover:opacity-100"
                          title="Remove document">
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </motion.div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── RECRUITMENT TAB ── */}
      {tab === 'recruitment' && canViewRecruitment && (
        <div role="tabpanel" id="hr-panel-recruitment" aria-labelledby="hr-tab-recruitment">
          <RecruitmentTab
            canManage={canManageRecruitment}
            departments={departments}
            staffRoles={assignableStaffRoles}
          />
        </div>
      )}

      {/* ── MY PAYSLIP TAB (non-HR staff only) ── */}
      {tab === 'growth' && staffPerformanceOn && <div role="tabpanel" id="hr-panel-growth" aria-labelledby="hr-tab-growth"><MyGrowth staffTypeName={staffTypeName} /></div>}
      {tab === 'team' && staffPerformanceOn && <div role="tabpanel" id="hr-panel-team" aria-labelledby="hr-tab-team"><MyTeam staffTypeName={staffTypeName} /></div>}
      {tab === 'people' && canPeopleGrowth && (
        <div role="tabpanel" id="hr-panel-people" aria-labelledby="hr-tab-people">
          <PeopleGrowth access={access} staffTypeName={staffTypeName} staffTypes={allStaffRoles.map(r => [r.key, r.label])} responsibilities={responsibilities.map(r => [r.value, r.label])} />
        </div>
      )}

      {tab === 'managers' && canLineManagers && (
        <div role="tabpanel" id="hr-panel-managers" aria-labelledby="hr-tab-managers">
          <LineManagersTab
            canEdit={access.strict('staff_performance', 'structure', 'update')}
            roleNames={roleLabelMap}
            responsibilityNames={Object.fromEntries(responsibilities.map(r => [r.value, r.label]))}
          />
        </div>
      )}

      {tab === 'payslip' && !canViewPayroll && (
        <div role="tabpanel" id="hr-panel-payslip" aria-labelledby="hr-tab-payslip" className="space-y-4">
          <div className="flex items-center gap-3">
            <label className="text-sm font-medium text-slate-700">Pay Period:</label>
            <input type="month" value={payPeriod} onChange={e => setPayPeriod(e.target.value)}
              className="rounded-lg border border-slate-200 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40" />
          </div>

          {myPayLoading ? (
            <div className="flex items-center justify-center gap-2 text-slate-400 text-sm py-12">
              <Loader2 size={16} className="animate-spin" /> Loading payslip…
            </div>
          ) : !myPayrollRec ? (
            <div className="text-center py-16">
              <Wallet size={32} className="mx-auto text-slate-300 mb-3" />
              <p className="text-slate-500 text-sm font-medium">No payslip for {fmtPeriodLabel(payPeriod)}</p>
              <p className="text-xs text-slate-400 mt-1">Contact HR if you have questions about your pay.</p>
            </div>
          ) : (
            <div className="bg-white rounded-xl border border-slate-200 p-5 max-w-sm">
              <div className="flex items-center justify-between mb-4">
                <h3 className="font-semibold text-slate-900">Payslip — {fmtPeriodLabel(myPayrollRec.payPeriod)}</h3>
                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-semibold capitalize ${PAYROLL_STATUS[myPayrollRec.status ?? 'draft'] ?? PAYROLL_STATUS.draft}`}>
                  {myPayrollRec.status ?? 'draft'}
                </span>
              </div>
              <div className="space-y-2.5 text-sm">
                <div className="flex justify-between">
                  <span className="text-slate-500">Basic Salary</span>
                  <span className="font-medium text-slate-900">{fmtMoney(myPayrollRec.basicSalary, sym)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Allowances</span>
                  <span className="font-medium text-emerald-700">+ {fmtMoney(myPayrollRec.allowances, sym)}</span>
                </div>
                <div className="flex justify-between border-t border-slate-100 pt-2">
                  <span className="text-slate-500">Gross Salary</span>
                  <span className="font-medium text-slate-900">{fmtMoney(myPayrollRec.grossSalary, sym)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Deductions</span>
                  <span className="font-medium text-red-600">− {fmtMoney(myPayrollRec.deductions, sym)}</span>
                </div>
                <div className="flex justify-between border-t border-slate-100 pt-2.5">
                  <span className="font-semibold text-slate-900">Net Pay</span>
                  <span className="font-bold text-violet-700 text-base">{fmtMoney(myPayrollRec.netSalary, sym)}</span>
                </div>
              </div>
              {myPayrollRec.notes && (
                <p className="mt-3 text-xs text-slate-500 italic border-t border-slate-100 pt-2">{myPayrollRec.notes}</p>
              )}
              <button onClick={() => downloadPayslip(myPayrollRec.id)}
                      disabled={downloadingPayslip === myPayrollRec.id}
                      className="mt-4 w-full flex items-center justify-center gap-1.5 text-sm font-medium text-violet-700 border border-violet-200 bg-violet-50 hover:bg-violet-100 rounded-lg py-2 disabled:opacity-50">
                {downloadingPayslip === myPayrollRec.id
                  ? <Loader2 size={14} className="animate-spin" />
                  : <Download size={14} />}
                Download Payslip (PDF)
              </button>
            </div>
          )}
        </div>
      )}

      {/* ── Modals ── */}
      {showLeaveForm && (
        <LeaveForm
          onClose={() => setLeaveForm(false)}
          onSubmit={form => submitLeave.mutate(form)}
        />
      )}

      {showDocForm && (
        <DocForm
          teachers={teachers}
          onClose={() => setDocForm(false)}
          onSubmit={data => createDoc.mutate(data)}
          saving={createDoc.isPending}
        />
      )}

      {payrollModal && (
        <PayrollForm
          teachers={teachers}
          defaultPeriod={payPeriod}
          record={payrollModal.record}
          sym={sym}
          onClose={() => setPayrollModal(null)}
          onSave={data => savePayroll.mutate(data)}
          saving={savePayroll.isPending}
        />
      )}

      {showPayrollSettings && (
        <PayrollSettingsModal
          teachers={teachers}
          builtInRoles={assignableBuiltInRoles}
          customRoles={customRolesList}
          onClose={() => setShowPayrollSettings(false)}
        />
      )}

      {/* ── Activate Existing User picker ── */}
      {showActivatePicker && (
        <ActivateExistingUserModal
          onClose={() => setShowActivatePicker(false)}
          onPick={prefill => {
            setShowActivatePicker(false);
            setStaffModal({ mode: 'add', prefill });
          }}
        />
      )}

      {/* ── Add / Edit Staff modal ── */}
      {staffModal && (
        <StaffFormModal
          mode={staffModal.mode}
          teacher={staffModal.mode === 'edit' ? selectedStaff : null}
          prefill={staffModal.mode === 'add' ? staffModal.prefill : null}
          departments={departments}
          subjects={subjectsList}
          responsibilities={responsibilities}
          staffRoles={assignableStaffRoles}
          isHR={isHR}
          onClose={() => setStaffModal(null)}
          saving={createTeacher.isPending || updateTeacher.isPending}
          onSave={(data, options) => {
            if (staffModal.mode === 'edit' && selectedStaff?.id) {
              updateTeacher.mutate({ id: selectedStaff.id, data }, options);
            } else {
              createTeacher.mutate(data);
            }
          }}
        />
      )}

      {/* ── Staff detail slide-over ── */}
      {selectedStaff && (
        <div className="fixed inset-0 z-40 flex" onClick={e => e.target === e.currentTarget && setSelectedStaff(null)}>
          {/* Backdrop */}
          <div className="flex-1 bg-black/20" onClick={() => setSelectedStaff(null)} />
          {/* Panel */}
          <motion.div
            initial={{ x: '100%' }} animate={{ x: 0 }} exit={{ x: '100%' }}
            transition={{ type:'tween', duration: 0.22 }}
            className="w-full max-w-md bg-white shadow-2xl border-l border-slate-200 overflow-hidden flex flex-col"
          >
            <StaffDetailPanel
              teacher={selectedStaff}
              departments={departments}
              subjects={subjectsList}
              responsibilities={responsibilities}
              isHR={isHR}
              canEdit={access.row('teachers', 'edit', 'update')}
              canInvite={canInvite}
              users={schoolUsers}
              onClose={() => setSelectedStaff(null)}
              onEdit={() => setStaffModal({ mode: 'edit' })}
              onCreateLogin={t => setCreateLoginStaff(t)}
            />
          </motion.div>
        </div>
      )}

      {/* ── Create login account modal ── */}
      {createLoginStaff && (
        <CreateLoginModal
          staff={createLoginStaff}
          allStaffRoles={allStaffRoles}
          saving={inviteUser.isPending}
          onClose={() => setCreateLoginStaff(null)}
          onConfirm={vars => inviteUser.mutate(vars)}
        />
      )}

      {/* ── Import Staff Slide-Over ── */}
      <AnimatePresence>
        {showStaffImport && (
          <BulkImportSlideOver
            type="teachers"
            label="Staff"
            showExport={access.row('teachers', 'export')}
            onClose={() => setShowStaffImport(false)}
            onImported={() => {
              // Deliberately does NOT close the panel — every other
              // BulkImportSlideOver caller (Students, Classes, Finance,
              // Inventory, Library, Timetable) leaves it open too, so the
              // admin can actually read the result summary and the
              // per-row error list before dismissing it themselves. This
              // one used to close immediately on any partial success
              // (created > 0), so a batch like "52 created, 4 rejected"
              // vanished before anyone could see which 4 or why.
              qc.invalidateQueries({ queryKey: ['teachers'] });
              qc.invalidateQueries({ queryKey: ['hr', 'summary'] });
              qc.invalidateQueries({ queryKey: ['settings-users'] });
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
