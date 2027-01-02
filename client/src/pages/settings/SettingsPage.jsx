/* ============================================================
   Settings — Premium Enterprise Rebuild
   /platform-audit: lucide icons, invite slide-over, currency +
   timezone fields, houses config, no old components, no alert()
   ============================================================ */
import { useState, useRef, useMemo, useId, isValidElement, cloneElement } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import { useEffect } from 'react';
import {
  Building2, Users, User, Plus, X, Save, Loader2,
  CheckCircle2, AlertTriangle, Trash2, Mail, Phone,
  Globe, Shield, Home, Palette,
  Eye, EyeOff, Lock, ShieldCheck, Database, Download,
  RefreshCcw, Info, Server, Check, ChevronDown, ChevronUp,
  CreditCard, Smartphone, Zap, ArrowRight, Layers, Pencil,
  Bell, MessageSquare, BookOpen, Calendar, CalendarDays, Clock,
  BellRing,
  Upload, ImageIcon, KeyRound, RefreshCw,
  PlusCircle, ChevronRight, AlertCircle, Archive,
  MonitorPlay, WifiOff, ClipboardList,
  Megaphone, Copy, ExternalLink, GraduationCap, Search,
  Minus,
} from 'lucide-react';
import { sections as sectionsApi, teachers as teachersApi } from '@/api/client.js';
import { settings as settingsApi } from '@/api/client.js';
import { academicConfig as academicConfigApi } from '@/api/client.js';
import { billing as billingApi, mpesa as mpesaApi } from '@/api/client.js';
import { students as studentsApi } from '@/api/client.js';
import { permissionCards, fillExamRows } from '@/config/permissionCards.js';
import useAuthStore from '@/store/auth.js';
import { deriveNavModules, buildModuleConfigMap } from '@/config/moduleNav.js';
import { SYSTEM_ROLE_LABELS, roleLabel } from '@/utils/roleLabels.js';
import { useCurrentAcademicPeriod } from '@/hooks/useCurrentAcademicPeriod.js';
import { BUILTIN_STAFF_RESPONSIBILITIES } from '@/config/staffResponsibilities.js';
import { resizeImageToDataUrl } from '@/utils/imageResize.js';
import { detectSchool } from '@/utils/schoolDetect.js';
import { isPublicProfileEnabled, publicProfileObject } from '@/utils/publicProfile.js';
import {
  BANNER_GRADIENTS, normalisePublicBanner, bannerConfigEqual, bannerGradientCss,
} from '@/utils/publicBanner.js';
import { SchoolBannerBackground } from '@/components/school/SchoolPageBanner.jsx';

/* ── Extracted tab components + shared primitives ────────────────
   The Users and Audit Log tabs were split into ./components/ (2026-10)
   so each file stays focused; the shared bits (toast, form field,
   role pill, role lists) live in SettingsPrimitives.jsx so nothing
   keeps a private copy that drifts. */
import { FField, Toast, iCls, RolePill, SYSTEM_ROLE_COLORS, SYSTEM_ROLES, PROTECTED_ROLES } from './components/SettingsPrimitives.jsx';
import UsersTab from './components/UsersTab.jsx';
import AuditLogTab from './components/AuditLogTab.jsx';
import MessageTemplatesTab from './components/MessageTemplatesTab.jsx';
import AppLockPinCard from './components/AppLockPinCard.jsx';
import SmartRemindersTab from './components/SmartRemindersTab.jsx';
import StaffPerformanceSwitch from './components/StaffPerformanceSwitch.jsx';

/* ── Tab config ─────────────────────────────────────────────── */
// `sub`: the Settings → Roles & Permissions row that opens the tab (v5.275.0).
// `strict`: only an explicit grant opens it (no fallback to the coarse settings grant),
// matching the server. `adminOnly` with no sub: admins only (Subscription = the contract).
const TABS = [
  { id: 'school',         label: 'School',              Icon: Building2,      sub: 'school' },
  { id: 'subscription',   label: 'Subscription',        Icon: CreditCard,     adminOnly: true },
  { id: 'users',          label: 'Users',               Icon: Users,          sub: 'users' },
  { id: 'roles',          label: 'Roles & Permissions', Icon: ShieldCheck,    sub: 'permissions', strict: true },
  { id: 'modules',        label: 'Modules',             Icon: Layers,         sub: 'modules' },
  { id: 'notifications',  label: 'Notifications',       Icon: Bell,           sub: 'notifications' },
  { id: 'reminders',      label: 'Smart Reminders',     Icon: BellRing,       sub: 'reminders' },
  { id: 'message_templates', label: 'Message Templates', Icon: MessageSquare, sub: 'message_templates' },
  { id: 'system',         label: 'System',              Icon: Database,       sub: 'system' },
  { id: 'audit_log',      label: 'Audit Log',           Icon: ClipboardList,  sub: 'audit_log', strict: true },
  { id: 'account',        label: 'Account',             Icon: User },
];

/* ── Currency + Timezone options ────────────────────────────── */
const CURRENCIES = [
  { value: 'KES', label: 'KES — Kenyan Shilling' },
  { value: 'USD', label: 'USD — US Dollar' },
  { value: 'GBP', label: 'GBP — British Pound' },
  { value: 'EUR', label: 'EUR — Euro' },
  { value: 'NGN', label: 'NGN — Nigerian Naira' },
  { value: 'GHS', label: 'GHS — Ghanaian Cedi' },
  { value: 'UGX', label: 'UGX — Ugandan Shilling' },
  { value: 'TZS', label: 'TZS — Tanzanian Shilling' },
  { value: 'ZAR', label: 'ZAR — South African Rand' },
  { value: 'RWF', label: 'RWF — Rwandan Franc' },
];
const TIMEZONES = [
  { value: 'Africa/Nairobi',      label: 'Africa/Nairobi (EAT +3)' },
  { value: 'Africa/Lagos',        label: 'Africa/Lagos (WAT +1)' },
  { value: 'Africa/Accra',        label: 'Africa/Accra (GMT +0)' },
  { value: 'Africa/Johannesburg', label: 'Africa/Johannesburg (SAST +2)' },
  { value: 'Africa/Kampala',      label: 'Africa/Kampala (EAT +3)' },
  { value: 'Africa/Dar_es_Salaam', label: 'Africa/Dar es Salaam (EAT +3)' },
  { value: 'Africa/Kigali',       label: 'Africa/Kigali (CAT +2)' },
  { value: 'Europe/London',       label: 'Europe/London (GMT/BST)' },
  { value: 'America/New_York',    label: 'America/New_York (EST/EDT)' },
  { value: 'Asia/Dubai',          label: 'Asia/Dubai (GST +4)' },
];

/* ── House colors ────────────────────────────────────────────── */
const HOUSE_PALETTE    = ['#3b82f6','#ef4444','#22c55e','#f59e0b','#8b5cf6','#ec4899','#14b8a6','#f97316'];
const SECTION_PALETTE  = ['#10b981','#3b82f6','#8b5cf6','#f59e0b','#ef4444','#ec4899','#14b8a6','#f97316'];

/* ══════════════════════════════════════════════════════════════
   SECTIONS PANEL — standalone component (own React Query state)
   Placed inside SchoolTab between Houses and M-Pesa sections.
   ══════════════════════════════════════════════════════════════ */
function SectionsPanel() {
  const qc = useQueryClient();
  const [toast,    setToast]    = useState(null);
  const [editId,   setEditId]   = useState(null);   // which row is being edited
  const [editForm, setEditForm] = useState({});      // { name, color, sectionHeadId }
  const [addForm,  setAddForm]  = useState({ key: '', name: '', color: SECTION_PALETTE[0] });
  const [adding,   setAdding]   = useState(false);

  const showT = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3500); };

  const { data, isLoading, refetch } = useQuery({
    queryKey: ['sections'],
    queryFn:  () => sectionsApi.list(),
    staleTime: 10 * 60_000,
  });
  const rows = data?.data ?? [];

  const { data: teachersData } = useQuery({
    queryKey: ['teachers-list-for-sections'],
    queryFn:  () => teachersApi.list({ limit: 500 }),
    staleTime: 5 * 60_000,
  });
  const allTeachers = teachersData?.data ?? [];
  const teacherOptions = allTeachers.map(t => ({
    value: t.id,
    label: [t.title, t.firstName, t.lastName].filter(Boolean).join(' '),
  }));

  /* Create */
  const { mutate: createSec, isPending: creating } = useMutation({
    mutationFn: (d) => sectionsApi.create(d),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sections'] });
      setAddForm({ key: '', name: '', color: SECTION_PALETTE[0] });
      setAdding(false);
      showT('Section added.');
    },
    onError: err => showT(err?.message ?? 'Failed to add section.', 'error'),
  });

  /* Update */
  const { mutate: updateSec, isPending: updating } = useMutation({
    mutationFn: ({ id, data }) => sectionsApi.update(id, data),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['sections'] });
      setEditId(null);
      // headWarning: the Section Head's sectionAssigned was updated, but
      // their system role isn't (or can't be resolved to) section_head, or
      // they have no login account yet — assignment is only half-done
      // until that's addressed in Settings -> Users.
      const warning = res?.data?.headWarning;
      showT(warning ?? 'Section updated.', warning ? 'warning' : 'success');
    },
    onError: err => showT(err?.message ?? 'Failed to update section.', 'error'),
  });

  /* Delete */
  const { mutate: deleteSec } = useMutation({
    mutationFn: (id) => sectionsApi.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['sections'] });
      showT('Section deleted.');
    },
    onError: err => showT(err?.message ?? 'Cannot delete — classes may be using this section.', 'error'),
  });

  /* Auto-derive key from name when adding */
  function handleAddName(name) {
    const key = name.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/__+/g, '_').replace(/^_|_$/g, '').slice(0, 30);
    setAddForm(p => ({ ...p, name, key }));
  }

  if (isLoading) return (
    <div className="space-y-2">
      {[1,2,3].map(i => <div key={i} className="h-10 bg-slate-100 rounded-lg animate-pulse" />)}
    </div>
  );

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <Layers size={14} className="text-indigo-500" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Curriculum Sections</h3>
        <button
          type="button"
          onClick={() => setAdding(p => !p)}
          className="ml-auto flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-2.5 py-1 rounded-lg transition"
        >
          <Plus size={11} /> Add Section
        </button>
      </div>

      <p className="text-xs text-slate-400 leading-relaxed -mt-2">
        Sections (e.g. Primary, Secondary) are used across Classes, Timetable, Bell Schedule and Reports.
        The <strong>key</strong> is permanent — rename the <strong>label</strong> freely.
      </p>

      {/* Toast */}
      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      {/* Section rows */}
      <div className="space-y-1.5">
        {rows.map(sec => (
          <div key={sec.id} className="flex items-center gap-3 px-3 py-2 rounded-lg bg-slate-50 border border-slate-100">
            {/* Colour dot */}
            <div className="w-4 h-4 rounded-full shrink-0 ring-2 ring-offset-1" style={{ backgroundColor: sec.color, ringColor: sec.color }} />

            {editId === sec.id ? (
              /* Inline edit row — wraps to multi-line */
              <div className="flex-1 flex flex-col gap-2 py-1">
                <div className="flex items-center gap-2">
                  <input
                    value={editForm.name ?? ''}
                    onChange={e => setEditForm(p => ({ ...p, name: e.target.value }))}
                    className="flex-1 text-sm px-2 py-1 rounded border border-slate-200 focus:outline-none focus:border-indigo-400 bg-white"
                    placeholder="Section name"
                    autoFocus
                  />
                  <div className="flex gap-1 items-center">
                    {SECTION_PALETTE.map(c => (
                      <button key={c} type="button" onClick={() => setEditForm(p => ({ ...p, color: c }))}
                        className={`w-4 h-4 rounded-full transition ${editForm.color === c ? 'ring-2 ring-offset-1 ring-slate-700' : ''}`}
                        style={{ backgroundColor: c }} />
                    ))}
                    <input type="color" value={editForm.color ?? '#6366f1'}
                      onChange={e => setEditForm(p => ({ ...p, color: e.target.value }))}
                      className="w-5 h-5 rounded cursor-pointer border-0 p-0" title="Custom colour" />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <select
                    value={editForm.sectionHeadId ?? ''}
                    onChange={e => setEditForm(p => ({ ...p, sectionHeadId: e.target.value || null }))}
                    className="flex-1 text-sm px-2 py-1 rounded border border-slate-200 focus:outline-none focus:border-indigo-400 bg-white"
                  >
                    <option value="">— No Section Head —</option>
                    {teacherOptions.map(t => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>
                  <button type="button" onClick={() => updateSec({ id: sec.id, data: editForm })} disabled={updating}
                    className="text-xs font-medium text-white bg-slate-800 hover:bg-slate-700 px-2.5 py-1 rounded-lg transition disabled:opacity-50">
                    {updating ? <Loader2 size={11} className="animate-spin" /> : 'Save'}
                  </button>
                  <button type="button" onClick={() => setEditId(null)}
                    className="text-xs text-slate-500 hover:text-slate-700 px-2 py-1 rounded-lg transition">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              /* Display row */
              <>
                <div className="flex-1 min-w-0">
                  <span className="text-sm font-medium text-slate-800">{sec.name}</span>
                  {sec.sectionHeadName && (
                    <span className="block text-[11px] text-slate-400 truncate">Head: {sec.sectionHeadName}</span>
                  )}
                </div>
                <span className="text-[10px] font-mono text-slate-400 bg-slate-100 px-1.5 py-0.5 rounded">{sec.key}</span>
                <button type="button"
                  onClick={() => { setEditId(sec.id); setEditForm({ name: sec.name, color: sec.color, sectionHeadId: sec.sectionHeadId ?? null }); }}
                  className="text-slate-400 hover:text-slate-700 p-1 rounded transition" title="Edit">
                  <Pencil size={13} />
                </button>
                <button type="button" onClick={() => { if (window.confirm(`Delete section "${sec.name}"?`)) deleteSec(sec.id); }}
                  className="text-slate-400 hover:text-red-500 p-1 rounded transition" title="Delete">
                  <Trash2 size={13} />
                </button>
              </>
            )}
          </div>
        ))}
        {rows.length === 0 && (
          <p className="text-sm text-slate-400 italic py-2">No sections configured yet.</p>
        )}
      </div>

      {/* Add new section form */}
      <AnimatePresence>
        {adding && (
          <motion.div initial={{ opacity:0, height:0 }} animate={{ opacity:1, height:'auto' }} exit={{ opacity:0, height:0 }}
            className="overflow-hidden border-t border-slate-100 pt-4 space-y-3">
            <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">New Section</p>
            <div className="grid grid-cols-2 gap-3">
              <FField label="Display Name">
                <input value={addForm.name} onChange={e => handleAddName(e.target.value)}
                  placeholder="e.g. Junior Secondary"
                  className={iCls()} />
              </FField>
              <FField label="Key (auto-generated, permanent)">
                <input value={addForm.key}
                  onChange={e => setAddForm(p => ({ ...p, key: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g,'').slice(0,30) }))}
                  placeholder="e.g. junior_secondary"
                  className={iCls()} />
              </FField>
            </div>
            <FField label="Colour">
              <div className="flex gap-1.5 items-center">
                {SECTION_PALETTE.map(c => (
                  <button key={c} type="button" onClick={() => setAddForm(p => ({ ...p, color: c }))}
                    className={`w-5 h-5 rounded-full transition ${addForm.color === c ? 'ring-2 ring-offset-1 ring-slate-900' : ''}`}
                    style={{ backgroundColor: c }} />
                ))}
                <input type="color" value={addForm.color} onChange={e => setAddForm(p => ({ ...p, color: e.target.value }))}
                  className="w-6 h-6 rounded cursor-pointer border-0 p-0" title="Custom colour" />
                <span className="ml-1 text-xs text-slate-500">Preview:</span>
                <span className="text-xs font-medium px-2 py-0.5 rounded-full" style={{ backgroundColor: addForm.color + '20', color: addForm.color }}>
                  {addForm.name || 'Section Name'}
                </span>
              </div>
            </FField>
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={() => createSec({ key: addForm.key, name: addForm.name, color: addForm.color })}
                disabled={creating || !addForm.key || !addForm.name}
                className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-xs font-medium px-4 py-2 rounded-lg transition">
                {creating ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
                {creating ? 'Adding…' : 'Add Section'}
              </button>
              <button type="button" onClick={() => setAdding(false)}
                className="text-xs text-slate-500 hover:text-slate-700 px-3 py-2 rounded-lg transition">
                Cancel
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ── Asset uploader — logo or favicon ───────────────────────── */
// resize: passed straight to resizeImageToDataUrl (maxW/maxH/quality/
// format) — downscales before it ever leaves the browser, instead of
// uploading a multi-MB original just to have the server reject it (or,
// worse, accept it — see DEVELOPER_GUIDE §80: an unprojected branding
// document carrying a multi-MB image caused real production incidents
// on every page load that read it). Omit `resize` to upload as-is
// (used nowhere currently, kept as an escape hatch).
export function AssetUploader({ label, hint, currentUrl, maxKB, accept, onUpload, onDelete, uploading, square, resize, previewClassName, imgClassName }) {
  const inputRef  = useRef(null);
  const [preview, setPreview]   = useState(null);
  const [fileError, setFileError] = useState(null);

  function pickFile() { inputRef.current?.click(); }

  async function handleFile(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setFileError(null);
    try {
      const b64 = resize ? await resizeImageToDataUrl(file, resize) : await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.onload = ev => resolve(ev.target.result);
        reader.readAsDataURL(file);
      });
      setPreview(b64);
      onUpload(b64);
    } catch (err) {
      console.error('[AssetUploader] resize failed:', err);
      setFileError('Couldn’t read that image. Try a different file.');
    }
  }

  const src = preview || currentUrl;

  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
      {/* Preview box */}
      <button
        type="button"
        onClick={pickFile}
        aria-label={`${src ? 'Replace' : 'Upload'} ${label}`}
        className={`flex-shrink-0 flex items-center justify-center bg-slate-100 border-2 border-dashed border-slate-200 rounded-xl overflow-hidden cursor-pointer transition-colors hover:border-slate-300 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600 ${previewClassName || (square ? 'w-16 h-16' : 'w-24 h-16')}`}
      >
        {src
          ? <img src={src} alt="" className={`w-full h-full ${imgClassName || 'object-contain p-1'}`} />
          : <ImageIcon size={20} className="text-slate-300" />
        }
      </button>

      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-slate-700 mb-0.5">{label}</p>
        <p className="text-xs text-slate-500 mb-2 leading-relaxed">{hint}</p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={pickFile}
            disabled={uploading}
            className="flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-50 transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            {uploading
              ? <Loader2 size={12} className="animate-spin" />
              : <Upload size={12} />
            }
            {src ? 'Replace' : 'Upload'}
          </button>
          {src && (
            <button
              type="button"
              onClick={() => { setPreview(null); onDelete(); }}
              disabled={uploading}
              className="flex items-center gap-1.5 px-3 py-1.5 min-h-[36px] text-xs font-medium rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 disabled:opacity-50 transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-red-700"
            >
              <Trash2 size={12} /> Remove
            </button>
          )}
        </div>
        {fileError && (
          <p role="alert" className="mt-1.5 text-[11px] font-medium text-red-600">{fileError}</p>
        )}
      </div>

      <input
        ref={inputRef}
        type="file"
        accept={accept}
        className="hidden"
        onChange={handleFile}
      />
    </div>
  );
}

/* ── Branding card — logo + favicon + login background ──────── */
function BrandingCard({ schoolId, logoUrl, faviconUrl, loginBgUrl, onSaved, onOpenPublicPage }) {
  const [logoUploading,    setLogoUploading]    = useState(false);
  const [faviconUploading, setFaviconUploading] = useState(false);
  const [loginBgUploading, setLoginBgUploading] = useState(false);
  const [toast,            setToast]            = useState(null);

  async function handleLogoUpload(b64) {
    setLogoUploading(true);
    try {
      await settingsApi.school.uploadLogo(b64);
      setToast({ msg: 'Logo saved.', type: 'success' });
      onSaved?.();
    } catch (err) {
      setToast({ msg: err?.message || 'Failed to upload logo.', type: 'error' });
    } finally {
      setLogoUploading(false);
    }
  }

  async function handleLogoDelete() {
    setLogoUploading(true);
    try {
      await settingsApi.school.deleteLogo();
      setToast({ msg: 'Logo removed.', type: 'success' });
      onSaved?.();
    } finally {
      setLogoUploading(false);
    }
  }

  async function handleFaviconUpload(b64) {
    setFaviconUploading(true);
    try {
      await settingsApi.school.uploadFavicon(b64);
      setToast({ msg: 'Favicon saved.', type: 'success' });
      onSaved?.();
    } catch (err) {
      setToast({ msg: err?.message || 'Failed to upload favicon.', type: 'error' });
    } finally {
      setFaviconUploading(false);
    }
  }

  async function handleFaviconDelete() {
    setFaviconUploading(true);
    try {
      await settingsApi.school.deleteFavicon();
      setToast({ msg: 'Favicon removed.', type: 'success' });
      onSaved?.();
    } finally {
      setFaviconUploading(false);
    }
  }

  async function handleLoginBgUpload(b64) {
    setLoginBgUploading(true);
    try {
      await settingsApi.school.uploadLoginBg(b64);
      setToast({ msg: 'Login background saved.', type: 'success' });
      onSaved?.();
    } catch (err) {
      setToast({ msg: err?.message || 'Failed to upload login background.', type: 'error' });
    } finally {
      setLoginBgUploading(false);
    }
  }

  async function handleLoginBgDelete() {
    setLoginBgUploading(true);
    try {
      await settingsApi.school.deleteLoginBg();
      setToast({ msg: 'Login background removed.', type: 'success' });
      onSaved?.();
    } finally {
      setLoginBgUploading(false);
    }
  }

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <ImageIcon size={14} className="text-slate-400" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Branding</h3>
      </div>

      <div className="h-6 flex items-center">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>

      <AssetUploader
        label="School Logo"
        hint="Displayed in the sidebar and login page. Automatically resized on upload. PNG, WebP or SVG recommended. Max 500 KB."
        currentUrl={logoUrl}
        maxKB={500}
        accept="image/png,image/jpeg,image/webp,image/svg+xml"
        onUpload={handleLogoUpload}
        onDelete={handleLogoDelete}
        uploading={logoUploading}
        square={false}
        resize={{ maxW: 800, maxH: 800, format: 'png' }}
      />

      <div className="border-t border-slate-100 pt-4">
        <AssetUploader
          label="Favicon"
          hint="Browser tab icon. Must be square (e.g. 32×32 or 64×64). Automatically resized on upload. PNG or ICO. Max 150 KB."
          currentUrl={faviconUrl}
          maxKB={150}
          accept="image/png,image/x-icon,image/vnd.microsoft.icon"
          onUpload={handleFaviconUpload}
          onDelete={handleFaviconDelete}
          uploading={faviconUploading}
          square={true}
          resize={{ maxW: 256, maxH: 256, format: 'png' }}
        />
      </div>

      <div className="border-t border-slate-100 pt-4">
        <AssetUploader
          label="Login Page Background"
          hint="Full-screen photo shown behind the login card. Automatically resized and compressed on upload, however large the original. Landscape photo recommended. JPEG or WebP."
          currentUrl={loginBgUrl}
          maxKB={2048}
          accept="image/jpeg,image/webp,image/png"
          onUpload={handleLoginBgUpload}
          onDelete={handleLoginBgDelete}
          uploading={loginBgUploading}
          square={false}
          resize={{ maxW: 1920, maxH: 1080, format: 'jpeg', quality: 0.8 }}
        />
      </div>

      {/* The public page banner is a public-page setting (it saves with that
          form's mode/palette), but admins look for banner images under
          Branding — give them a direct jump to where it lives. */}
      {onOpenPublicPage && (
        <div className="border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onOpenPublicPage}
            className="group flex w-full items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3 text-left transition hover:border-indigo-200 hover:bg-indigo-50/50 focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-indigo-600 shadow-sm">
              <Globe size={15} />
            </span>
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-slate-700">Public school page banner</span>
              <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">
                Choose a gradient or photo for the top of your public page. Set it up in Admissions &amp; Payments → Public School Page.
              </span>
              <span className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-700 group-hover:text-indigo-900">
                Open Public School Page <ArrowRight size={11} aria-hidden="true" />
              </span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ADMISSION NUMBERS SECTION
   Lives inside SchoolTab; has its own counter API call.
   ══════════════════════════════════════════════════════════════ */
function AdmissionNumbersSection({ form: f, set }) {
  const qc = useQueryClient();
  const [counterInput, setCounterInput] = useState('');
  const [counterMsg,   setCounterMsg]   = useState(null); // {ok, text}

  const ac  = f.admissionConfig ?? {};
  const prefix      = ac.prefix      ?? '';
  const padding     = ac.padding      ?? 5;
  const yearInPrefix = ac.yearInPrefix !== false; // default true

  function setAC(k, v) { set('admissionConfig', { ...ac, [k]: v }); }

  // Build a live preview of what the next number will look like
  function preview(offset = 1) {
    const num = String(offset).padStart(padding, '0');
    if (prefix !== undefined) {
      return yearInPrefix
        ? `${prefix}${new Date().getFullYear()}-${num}`
        : `${prefix}${num}`;
    }
    return `ADM-${new Date().getFullYear()}-${num}`;
  }

  // Fetch current counter from server (read-only display)
  const { data: counterData, refetch: refetchCounter } = useQuery({
    queryKey: ['settings', 'admission-counter'],
    queryFn:  () => settingsApi.school.admissionCounter.get(),
    staleTime: 0,
  });
  const currentSeq        = counterData?.data?.seq ?? 0;
  const nextFormatted     = counterData?.data?.nextFormatted ?? preview(currentSeq + 1);

  const { mutate: saveCounter, isPending: savingCounter } = useMutation({
    mutationFn: () => settingsApi.school.admissionCounter.set(parseInt(counterInput, 10)),
    onSuccess: () => {
      setCounterMsg({ ok: true, text: 'Counter updated.' });
      setCounterInput('');
      refetchCounter();
    },
    onError: err => setCounterMsg({ ok: false, text: err?.message ?? 'Failed to set counter.' }),
  });

  const PADDING_OPTIONS = [3, 4, 5, 6, 7, 8];

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <KeyRound size={14} className="text-indigo-500" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Admission Numbers</h3>
      </div>

      {/* Live preview banner */}
      <div className="flex items-center gap-3 bg-indigo-50 border border-indigo-200 rounded-xl px-4 py-3">
        <span className="text-[11px] text-indigo-500 font-semibold uppercase tracking-wide">Next generated</span>
        <span className="font-mono text-base font-bold text-indigo-700">{preview(currentSeq + 1)}</span>
        <span className="ml-auto text-[10px] text-indigo-400">counter at {currentSeq}</span>
      </div>

      <div className="grid sm:grid-cols-2 gap-4">
        {/* Prefix */}
        <div>
          <label className="text-xs font-medium text-slate-600 block mb-1.5">
            Prefix <span className="font-normal text-slate-400">(leave blank for number-only)</span>
          </label>
          <input
            value={prefix}
            onChange={e => setAC('prefix', e.target.value)}
            placeholder="e.g. MLA-33  or  KPS/  or leave blank"
            className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />
          <p className="text-[10px] text-slate-400 mt-1">
            {prefix
              ? yearInPrefix
                ? `Format: ${prefix}{year}-{number}`
                : `Format: ${prefix}{number}`
              : yearInPrefix
                ? 'Format: ADM-{year}-{number}  (legacy default)'
                : 'Format: {number only}'
            }
          </p>
        </div>

        {/* Number length */}
        <div>
          <label className="text-xs font-medium text-slate-600 block mb-1.5">Number length (digits)</label>
          <div className="flex gap-2 flex-wrap">
            {PADDING_OPTIONS.map(n => (
              <button key={n} type="button"
                onClick={() => setAC('padding', n)}
                className={`w-10 h-10 rounded-lg text-sm font-bold border transition-colors
                  ${padding === n
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-white text-slate-600 border-slate-200 hover:border-indigo-300'}`}>
                {n}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-slate-400 mt-1.5">
            {`${padding} digits → ${'0'.repeat(padding - 1)}1`}
          </p>
        </div>
      </div>

      {/* Year in prefix toggle */}
      <div className="flex items-center justify-between gap-4 bg-slate-50 rounded-xl px-4 py-3 border border-slate-200">
        <div>
          <p className="text-sm font-semibold text-slate-700">Include year in admission number</p>
          <p className="text-[11px] text-slate-400 mt-0.5">
            {yearInPrefix
              ? `Counter resets each year — students from different years are easy to identify (e.g. MLA-33${new Date().getFullYear()}-0001)`
              : 'Counter never resets — sequential for the life of the school (e.g. MLA-330298)'}
          </p>
        </div>
        <button type="button"
          onClick={() => setAC('yearInPrefix', !yearInPrefix)}
          className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none
            ${yearInPrefix ? 'bg-indigo-600' : 'bg-slate-200'}`}>
          <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm transition duration-200
            ${yearInPrefix ? 'translate-x-5' : 'translate-x-0'}`} />
        </button>
      </div>

      {/* Counter management */}
      <div className="border-t border-slate-100 pt-4 space-y-2">
        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Counter (for migrations &amp; imports)</p>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Set this to the <strong>last used</strong> number from your previous system.
          The next admission will be one higher.
          Example: your last student was <strong>MLA-330297</strong> → enter <strong>297</strong>.
        </p>
        <div className="flex gap-2 items-center">
          <input
            type="number" min={0}
            value={counterInput}
            onChange={e => { setCounterInput(e.target.value); setCounterMsg(null); }}
            placeholder={`Current: ${currentSeq} — next is ${currentSeq + 1}`}
            className="flex-1 text-sm border border-slate-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-300"
          />
          <button
            type="button"
            disabled={savingCounter || counterInput === ''}
            onClick={() => saveCounter()}
            className="px-4 py-2 text-xs font-semibold bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-40 transition-colors whitespace-nowrap">
            {savingCounter ? 'Saving…' : 'Set counter'}
          </button>
        </div>
        {counterMsg && (
          <p className={`text-[11px] font-medium ${counterMsg.ok ? 'text-emerald-600' : 'text-red-600'}`}>
            {counterMsg.text}
            {counterMsg.ok && ` Next number will be: ${nextFormatted}`}
          </p>
        )}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ADMISSION REQUIREMENTS SECTION (2026-09)
   Lives inside SchoolTab, beside Admission Numbers. Each toggle maps
   directly to server/utils/admission-requirements.js's
   resolveRequiredFields() — every key defaults to required (ON) when
   never touched, matching this feature's behaviour before it existed,
   so no existing school sees any change until they open this panel.
   Applies identically to the Admissions application form, the student
   bulk-import CSV, and the enroll step — one config, one place.
   ══════════════════════════════════════════════════════════════ */
function AdmissionRequirementsSection({ form: f, set }) {
  const ac = f.admissionConfig ?? {};
  const rf = ac.requiredFields ?? {};

  // Absent/undefined means required (true) — mirrors the server's own
  // resolveRequiredFields() default exactly, so the toggle a school sees
  // here always matches what's actually enforced.
  const dateOfBirth           = rf.dateOfBirth           !== false;
  const gender                = rf.gender                !== false;
  const guardianRequired      = rf.guardianRequired      !== false;
  const guardianEmailRequired = rf.guardianEmailRequired !== false;

  function setField(key, value) {
    set('admissionConfig', { ...ac, requiredFields: { ...rf, [key]: value } });
  }

  const ROWS = [
    {
      key: 'dateOfBirth', value: dateOfBirth,
      label: 'Date of Birth',
      desc: 'Require a date of birth on every application and import row.',
    },
    {
      key: 'gender', value: gender,
      label: 'Gender',
      desc: 'Require gender on every application and import row.',
    },
    {
      key: 'guardianRequired', value: guardianRequired,
      label: 'At least one parent',
      desc: 'Require a Mother or Father (or legacy parent contact) to be named at all.',
    },
    {
      key: 'guardianEmailRequired', value: guardianEmailRequired,
      label: "Named parent's email",
      desc: 'Whenever a parent IS named — even if naming one isn’t required above — require an email for them. Turning this off means that parent may never be able to get their own portal login later.',
    },
  ];

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <ClipboardList size={14} className="text-indigo-500" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Admission Requirements</h3>
      </div>
      <p className="text-[11px] text-slate-400 leading-relaxed">
        Choose which fields your school requires when a student applies, is imported in bulk, or is enrolled. Applies everywhere the same way — nothing here is hardcoded per module.
      </p>

      <div className="divide-y divide-slate-100">
        {ROWS.map(r => (
          <div key={r.key} className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0">
              <p className="text-sm font-medium text-slate-700">{r.label}</p>
              <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{r.desc}</p>
            </div>
            <Toggle checked={r.value} disabled={r.disabled} onChange={v => setField(r.key, v)} />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   REGULAR AND PART-TIME LEARNERS (v5.322.0)
   Off by default, for schools such as tuition centres. While off, no
   screen shows or saves any of it. Turning it off later hides it again
   and keeps what was recorded.
   ══════════════════════════════════════════════════════════════ */
function LearnerTypesSection({ form: f, set }) {
  const ac = f.admissionConfig ?? {};
  const enabled = ac.learnerTypes?.enabled === true;
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-700">Regular and part-time learners</p>
          <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
            For schools where some learners come only on certain days or hours. Adds Regular / Part-time, where they learn
            (centre, virtual or homeschooling), and each part-timer's days, hours and rate to Students, Admissions, Attendance and Finance.
          </p>
        </div>
        <Toggle checked={enabled} onChange={v => set('admissionConfig', { ...ac, learnerTypes: { ...(ac.learnerTypes ?? {}), enabled: v } })} />
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   PUBLIC ENQUIRY FORM (2026-11)
   Opt-in switch for the school-branded /enquire/:slug page. Off by
   default: an unauthenticated form that writes into Admissions must
   never appear for a school that did not ask for it. The link is
   derived from the school's own slug, so there is nothing to type.
   ══════════════════════════════════════════════════════════════ */
const PUBLIC_ENQUIRY_HEADING_MAX = 120;
const PUBLIC_ENQUIRY_INTRO_MAX = 1200;
const DEFAULT_PUBLIC_ENQUIRY_HEADING = 'Enquire about a place';
const DEFAULT_PUBLIC_ENQUIRY_INTRO =
  'Tell us a little about your child and we will get back to you. Nothing here is required — share only what you are comfortable with, but leave a phone number or email so we can reach you.';

/* Match server/utils/admission-requirements.js: headings are trimmed and
   single-lined; intros keep line breaks with CRLF normalised to LF. */
function _cleanEnquiryHeading(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').trim().replace(/\s+/g, ' ').trim()
    .slice(0, PUBLIC_ENQUIRY_HEADING_MAX);
}
function _cleanEnquiryIntro(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').trim().slice(0, PUBLIC_ENQUIRY_INTRO_MAX);
}

function PublicEnquirySection({ form: f, set, saved }) {
  /* The session does not carry the slug; the portal URL does. Same detector
     the login/API client use, so the link always points at this school. */
  const detected = detectSchool();
  const schoolSlug = f.slug || detected.slug || '';
  const ac = f.admissionConfig ?? {};
  const enquiryRaw = ac.publicEnquiry;
  const enquiryCfg = enquiryRaw && typeof enquiryRaw === 'object' && !Array.isArray(enquiryRaw) ? enquiryRaw : {};
  const savedRaw = saved?.admissionConfig?.publicEnquiry;
  const savedCfg = savedRaw && typeof savedRaw === 'object' && !Array.isArray(savedRaw) ? savedRaw : {};
  const enabled = enquiryCfg.enabled === true;
  const savedEnabled = savedCfg.enabled === true;
  const useSchoolDescription = enquiryCfg.useSchoolDescription === true;
  const savedUseSchoolDescription = savedCfg.useSchoolDescription === true;
  const profileRaw = ac.publicProfile;
  const profileCfg = profileRaw && typeof profileRaw === 'object' && !Array.isArray(profileRaw) ? profileRaw : {};
  const aboutDescription = typeof profileCfg.about === 'string'
    ? profileCfg.about.replace(/\r\n?/g, '\n').trim().slice(0, PUBLIC_ENQUIRY_INTRO_MAX).trim()
    : '';
  const taglineDescription = typeof f.tagline === 'string'
    ? f.tagline.replace(/\s+/g, ' ').trim().slice(0, PUBLIC_ENQUIRY_INTRO_MAX)
    : '';
  const schoolDescription = aboutDescription || taglineDescription;
  const descriptionSource = aboutDescription ? 'about' : taglineDescription ? 'tagline' : null;
  // Existing schools have no stored heading/intro, so show the defaults in the
  // editable fields. Once a string exists (even "") it is shown verbatim:
  // clearing a field must leave it empty so the admin can type a new value,
  // not snap back to the default text mid-edit.
  const headingInputValue = typeof enquiryCfg.heading === 'string'
    ? enquiryCfg.heading
    : DEFAULT_PUBLIC_ENQUIRY_HEADING;
  const introInputValue = typeof enquiryCfg.intro === 'string'
    ? enquiryCfg.intro
    : DEFAULT_PUBLIC_ENQUIRY_INTRO;
  const headingCleaned = _cleanEnquiryHeading(enquiryCfg.heading);
  const introCleaned = _cleanEnquiryIntro(enquiryCfg.intro);
  const effectiveHeading = headingCleaned || DEFAULT_PUBLIC_ENQUIRY_HEADING;
  const effectiveIntro = introCleaned || DEFAULT_PUBLIC_ENQUIRY_INTRO;
  const savedEffectiveHeading = _cleanEnquiryHeading(savedCfg.heading) || DEFAULT_PUBLIC_ENQUIRY_HEADING;
  const savedEffectiveIntro = _cleanEnquiryIntro(savedCfg.intro) || DEFAULT_PUBLIC_ENQUIRY_INTRO;
  const wordingDirty = effectiveHeading !== savedEffectiveHeading
    || effectiveIntro !== savedEffectiveIntro
    || useSchoolDescription !== savedUseSchoolDescription;
  const usingDefaultWording = !useSchoolDescription
    && effectiveHeading === DEFAULT_PUBLIC_ENQUIRY_HEADING
    && effectiveIntro === DEFAULT_PUBLIC_ENQUIRY_INTRO;
  const headingIsBlank = typeof enquiryCfg.heading === 'string' && !headingCleaned;
  const introIsBlank = typeof enquiryCfg.intro === 'string' && !introCleaned;
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const link = schoolSlug ? `${window.location.origin}/enquire/${schoolSlug}` : '';

  function toggle(value) {
    set('admissionConfig', {
      ...ac,
      publicEnquiry: { ...enquiryCfg, enabled: value },
    });
  }

  function setCopy(key, value) {
    const next = { ...enquiryCfg, [key]: value };
    // An unchecked school-description flag is the default state: omit it
    // instead of writing `false`, so toggling on then off compares equal to
    // an untouched saved record.
    if (key === 'useSchoolDescription' && value !== true) delete next.useSchoolDescription;
    set('admissionConfig', { ...ac, publicEnquiry: next });
  }

  function resetWording() {
    // Delete the override keys instead of writing empty strings/false, so a
    // reset from an already-default saved record compares equal (clean bar)
    // and the server falls back to its default wording.
    const next = { ...enquiryCfg };
    delete next.heading;
    delete next.intro;
    delete next.useSchoolDescription;
    set('admissionConfig', { ...ac, publicEnquiry: next });
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be blocked; say so instead of failing silently.
      setCopyFailed(true);
      setTimeout(() => setCopyFailed(false), 4000);
    }
  }

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <Megaphone size={14} className="text-indigo-500" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Public Enquiry Form</h3>
      </div>
      <p className="text-[11px] text-slate-500 leading-relaxed">
        A short, school-branded form parents can open from your website, WhatsApp or a QR code. Every field is optional;
        submissions land in Admissions at the Enquiry stage with their source and follow-up flags. Nothing is public until
        you switch it on.
      </p>

      <div className="flex items-start justify-between gap-4 py-1">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-700">Enquiry form is {enabled ? 'on' : 'off'}</p>
          <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
            {enabled
              ? 'Anyone with the link can send an enquiry. Unknown or disabled schools get a plain 404.'
              : 'Turn this on to publish the form at the link below.'}
          </p>
        </div>
        <Toggle checked={enabled} onChange={toggle} label="Public enquiry form" />
      </div>

      {enabled && link && (
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">Share this link</p>
          <div className="flex items-stretch gap-2">
            <input
              readOnly
              value={link}
              aria-label="Public enquiry form link"
              onFocus={(e) => e.target.select()}
              className="flex-1 min-w-0 text-xs border border-slate-200 rounded-lg px-3 py-2 bg-slate-50 text-slate-600 font-mono"
            />
            <button
              type="button"
              onClick={copyLink}
              className="inline-flex min-h-[36px] items-center gap-1.5 border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium px-3 rounded-lg transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
            >
              <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
            </button>
            <a
              href={link}
              target="_blank"
              rel="noreferrer"
              className="inline-flex min-h-[36px] items-center gap-1.5 border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium px-3 rounded-lg transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
            >
              <ExternalLink size={12} /> Open
            </a>
          </div>
          {copyFailed && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Couldn’t copy automatically — select the link and copy it.
            </p>
          )}
          {enabled && !savedEnabled && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Not live yet — click Save settings below to publish.
            </p>
          )}
          {!enabled && savedEnabled && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Still live until you save this change.
            </p>
          )}
          <p className="text-[11px] text-slate-500 mt-1.5">
            Enquiries appear in Admissions → Enquiry. Reporter details are visible only to your staff.
          </p>
        </div>
      )}

      {enabled && (
        <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Form wording</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                Shown at the top of your public enquiry form. Leave a field blank to use the default wording, or use your school description.
              </p>
            </div>
            {!usingDefaultWording && (
              <button
                type="button"
                onClick={resetWording}
                className="shrink-0 rounded-lg px-2 py-1 text-[11px] font-semibold text-indigo-700 underline-offset-2 transition hover:bg-white hover:underline focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
              >
                Use default texts
              </button>
            )}
          </div>
          <div>
            <label htmlFor="public-enquiry-heading" className="block">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Heading</span>
              <input
                id="public-enquiry-heading"
                name="publicEnquiryHeading"
                type="text"
                autoComplete="off"
                value={headingInputValue}
                maxLength={PUBLIC_ENQUIRY_HEADING_MAX}
                placeholder={DEFAULT_PUBLIC_ENQUIRY_HEADING}
                aria-describedby="public-enquiry-heading-help public-enquiry-heading-count"
                onChange={(e) => setCopy('heading', e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600"
              />
            </label>
            <div className="mt-1 flex items-center justify-between gap-3">
              <p id="public-enquiry-heading-help" className="text-[11px] text-slate-500">
                {headingIsBlank
                  ? `Blank uses the default wording: “${DEFAULT_PUBLIC_ENQUIRY_HEADING}”.`
                  : effectiveHeading === DEFAULT_PUBLIC_ENQUIRY_HEADING
                    ? 'Using the default text — edit it to customise.'
                    : 'Custom heading for your public enquiry form.'}
              </p>
              <span id="public-enquiry-heading-count" className="shrink-0 text-[11px] text-slate-500">{headingInputValue.length}/{PUBLIC_ENQUIRY_HEADING_MAX}</span>
            </div>
          </div>
          <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-slate-200 bg-white p-3">
            <input
              id="public-enquiry-use-description"
              type="checkbox"
              checked={useSchoolDescription}
              onChange={(e) => setCopy('useSchoolDescription', e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 text-indigo-600 focus:ring-2 focus:ring-indigo-600 focus:ring-offset-1"
            />
            <span className="min-w-0">
              <span className="block text-xs font-semibold text-slate-700">Use our school description</span>
              <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-500">
                Show your school’s description as the intro instead of custom text. Uses the Public School Page
                “About your school” text first, then Profile &amp; Branding “Tagline / Description”.
              </span>
            </span>
          </label>
          {useSchoolDescription ? (
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Intro text</p>
              <div
                aria-live="polite"
                className="mt-1.5 min-h-[76px] whitespace-pre-line break-words rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700 [overflow-wrap:anywhere]"
              >
                {schoolDescription || DEFAULT_PUBLIC_ENQUIRY_INTRO}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                {descriptionSource === 'about'
                  ? 'Using “About your school” from the Public School Page settings.'
                  : descriptionSource === 'tagline'
                    ? 'Using “Tagline / Description” from Profile & Branding.'
                    : 'No school description is set yet — the default wording is shown. Add one in Profile & Branding or Public School Page to change it.'}
              </p>
            </div>
          ) : (
            <div>
              <label htmlFor="public-enquiry-intro" className="block">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Intro text</span>
                <textarea
                  id="public-enquiry-intro"
                  name="publicEnquiryIntro"
                  autoComplete="off"
                  value={introInputValue}
                  maxLength={PUBLIC_ENQUIRY_INTRO_MAX}
                  rows={6}
                  placeholder={DEFAULT_PUBLIC_ENQUIRY_INTRO}
                  aria-describedby="public-enquiry-intro-help public-enquiry-intro-count"
                  onChange={(e) => setCopy('intro', e.target.value.replace(/\r\n?/g, '\n'))}
                  className="mt-1.5 min-h-[136px] w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 resize-y"
                />
              </label>
              <div className="mt-1 flex items-center justify-between gap-3">
                <p id="public-enquiry-intro-help" className="text-[11px] text-slate-500">
                  {introIsBlank
                    ? 'Line breaks are kept. Blank uses the default wording.'
                    : effectiveIntro === DEFAULT_PUBLIC_ENQUIRY_INTRO
                      ? 'Line breaks are kept. Using the default text — edit it to customise.'
                      : 'Line breaks are kept.'}
                </p>
                <span id="public-enquiry-intro-count" className="shrink-0 text-[11px] text-slate-500">{introInputValue.length}/{PUBLIC_ENQUIRY_INTRO_MAX}</span>
              </div>
            </div>
          )}
          {wordingDirty && (
            <p role="status" aria-live="polite" className="text-[11px] font-medium text-amber-700">
              Unsaved wording changes — click Save settings below to apply.
            </p>
          )}
        </div>
      )}

      <div className="flex items-start gap-2 bg-slate-50 rounded-lg p-3 border border-slate-100">
        <Info size={13} className="text-slate-500 mt-0.5 shrink-0" />
        <p className="text-[11px] text-slate-500 leading-relaxed">
          New enquiries notify staff who hold Admissions permissions. The form refuses a submission with no name, phone or
          email — there must be someone to call back.
        </p>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   PUBLIC SCHOOL PAGE (2026-12)
   On/off switch for the school-branded /schools/:slug landing page and
   its listing in the public /schools directory. ON by default for
   active schools: a page that publishes the school's name, contact
   details and description is part of being listed, and a school that
   wants privacy opts out here. Same slug detection and copy-link
   pattern as PublicEnquirySection above.
   ══════════════════════════════════════════════════════════════ */
function PublicSchoolPageSection({ form: f, set, saved }) {
  const detected = detectSchool();
  const schoolSlug = f.slug || detected.slug || '';
  const ac = f.admissionConfig ?? {};
  const profile = publicProfileObject(ac.publicProfile);
  const enabled = isPublicProfileEnabled(ac.publicProfile);
  const savedEnabled = isPublicProfileEnabled(saved?.admissionConfig?.publicProfile);
  const about = typeof profile.about === 'string' ? profile.about : '';
  const savedAbout = typeof saved?.admissionConfig?.publicProfile?.about === 'string'
    ? saved.admissionConfig.publicProfile.about
    : '';
  const aboutDirty = about !== savedAbout;
  const banner = normalisePublicBanner(profile.banner);
  const savedBannerMode = normalisePublicBanner(saved?.admissionConfig?.publicProfile?.banner).mode;
  const bannerDirty = !bannerConfigEqual(profile.banner, saved?.admissionConfig?.publicProfile?.banner);
  const enquiryOn = ac.publicEnquiry?.enabled === true;
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  // Banner photo uploads apply immediately via their own endpoint; null means
  // "follow the saved school record", '' means removed until the refetch lands.
  const [bannerSrc, setBannerSrc] = useState(null);
  const [bannerUploading, setBannerUploading] = useState(false);
  const [bannerStatus, setBannerStatus] = useState(null);
  const qc = useQueryClient();
  const uploadedBannerUrl = bannerSrc !== null ? bannerSrc : (saved?.bannerUrl || '');
  const previewBanner = normalisePublicBanner(profile.banner, uploadedBannerUrl);
  const previewName = typeof f.name === 'string' && f.name.trim() ? f.name.trim() : 'Your school name';
  const previewTagline = typeof f.tagline === 'string' ? f.tagline.trim() : '';
  const previewInitial = String(f.shortName || f.name || 'S').trim().charAt(0).toUpperCase() || 'S';
  const previewLocation = [f.city, f.country]
    .filter((v) => typeof v === 'string' && v.trim())
    .map((v) => v.trim())
    .join(', ');
  const rawPreviewType = typeof f.type === 'string' ? f.type.replace(/[_-]+/g, ' ').trim() : '';
  const previewType = rawPreviewType ? rawPreviewType.charAt(0).toUpperCase() + rawPreviewType.slice(1) : '';
  const link = schoolSlug ? `${window.location.origin}/schools/${schoolSlug}` : '';

  function toggle(value) {
    set('admissionConfig', {
      ...ac,
      publicProfile: { ...publicProfileObject(ac.publicProfile), enabled: value },
    });
  }

  function setAbout(value) {
    set('admissionConfig', {
      ...ac,
      publicProfile: { ...publicProfileObject(ac.publicProfile), about: value.slice(0, 1200) },
    });
  }

  function setBannerConfig(next) {
    set('admissionConfig', {
      ...ac,
      publicProfile: {
        ...publicProfileObject(ac.publicProfile),
        banner: { mode: next.mode, gradient: next.gradient },
      },
    });
  }

  async function handleBannerUpload(b64) {
    setBannerUploading(true);
    setBannerStatus(null);
    try {
      const res = await settingsApi.school.uploadBanner(b64);
      setBannerSrc(typeof res?.bannerUrl === 'string' ? res.bannerUrl : '');
      setBannerStatus({
        type: 'success',
        msg: savedBannerMode === 'image'
          ? 'Banner photo saved and live on your public page.'
          : 'Banner photo saved. Click Save settings below to make Photo mode live.',
      });
      qc.invalidateQueries({ queryKey: ['settings', 'school'] });
    } catch (err) {
      setBannerStatus({ type: 'error', msg: err?.message || 'Failed to upload banner photo.' });
    } finally {
      setBannerUploading(false);
    }
  }

  async function handleBannerDelete() {
    setBannerUploading(true);
    setBannerStatus(null);
    try {
      await settingsApi.school.deleteBanner();
      setBannerSrc('');
      setBannerStatus({
        type: 'success',
        msg: savedBannerMode === 'image'
          ? 'Custom banner photo removed. The default campus photo is now live in Photo mode.'
          : 'Custom banner photo removed.',
      });
      qc.invalidateQueries({ queryKey: ['settings', 'school'] });
    } catch (err) {
      setBannerStatus({ type: 'error', msg: err?.message || 'Failed to remove banner photo.' });
    } finally {
      setBannerUploading(false);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopyFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be blocked; say so instead of failing silently.
      setCopyFailed(true);
      setTimeout(() => setCopyFailed(false), 4000);
    }
  }

  return (
    <div
      id="public-school-page-card"
      tabIndex={-1}
      role="region"
      aria-labelledby="public-school-page-heading"
      className="scroll-mt-4 bg-white border border-slate-200 rounded-xl p-5 space-y-4 focus:outline-none"
    >
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <Globe size={14} className="text-indigo-500" />
        <h3 id="public-school-page-heading" className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Public School Page</h3>
      </div>
      <p className="text-[11px] text-slate-500 leading-relaxed">
        Your own page on the public Msingi site showing your school name, logo, tagline, location, contact details and
        description, with a link visitors can follow to your Public Enquiry Form. It is on by default for active schools,
        and listed schools appear in the public directory at <span className="font-medium text-slate-600">/schools</span>.
        Switch it off to remove your school from the directory and take your page offline.
      </p>

      <div className="flex items-start justify-between gap-4 py-1">
        <div className="min-w-0">
          <p className="text-sm font-medium text-slate-700">Public school page is {enabled ? 'on' : 'off'}</p>
          <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
            {enabled
              ? 'Parents can find you in the directory and open your page. Switch this off to remove your school from both.'
              : 'Your school is hidden from the public directory and your page is offline. Switch this on to publish it again.'}
          </p>
        </div>
        <Toggle checked={enabled} onChange={toggle} label="Public school page" />
      </div>

      {(enabled || savedEnabled) && link && (
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">Share this link</p>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
            <input
              readOnly
              value={link}
              aria-label="Public school page link"
              onFocus={(e) => e.target.select()}
              className="w-full min-w-0 flex-1 text-xs border border-slate-200 rounded-lg px-3 py-2 bg-slate-50 text-slate-600 font-mono"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={copyLink}
                className="inline-flex flex-1 items-center justify-center gap-1.5 border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium px-3 py-2 min-h-[36px] rounded-lg transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600 sm:flex-none"
              >
                <Copy size={12} /> {copied ? 'Copied' : 'Copy'}
              </button>
              <a
                href={link}
                target="_blank"
                rel="noreferrer"
                className="inline-flex flex-1 items-center justify-center gap-1.5 border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium px-3 py-2 min-h-[36px] rounded-lg transition-colors focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600 sm:flex-none"
              >
                <ExternalLink size={12} /> Open
              </a>
            </div>
          </div>
          {copyFailed && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Couldn’t copy automatically — select the link and copy it.
            </p>
          )}
          {enabled && !savedEnabled && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Not live yet — click Save settings below to publish.
            </p>
          )}
          {!enabled && savedEnabled && (
            <p className="text-[11px] font-medium text-amber-700 mt-1.5">
              Still live until you save this change.
            </p>
          )}
          <p className="text-[11px] text-slate-500 mt-1.5">
            The page is public; only the fields above are shown. Your staff, students and settings are never exposed.
          </p>
        </div>
      )}

      {enabled && (
        <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Page banner</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                The background behind your school name at the top of your public page.
              </p>
            </div>
            {bannerDirty && (
              <span className="shrink-0 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
                Unsaved style
              </span>
            )}
          </div>

          {/* Live preview — same background component and layout cues as the
              public page (pills, CTA row, opaque glance card) so contrast and
              crop are judged here, not discovered live. */}
          <div className="relative isolate overflow-hidden rounded-xl border border-slate-200 shadow-sm">
            <div className="relative min-h-[172px] px-4 py-4 sm:px-5 sm:py-5">
              <SchoolBannerBackground banner={previewBanner} school={f} />
              <div className="relative z-10 flex max-w-[90%] flex-col gap-1.5 sm:max-w-[58%]">
                <span
                  aria-hidden="true"
                  className="flex h-8 w-8 items-center justify-center rounded-lg bg-white text-xs font-bold text-slate-900 shadow-sm"
                >
                  {previewInitial}
                </span>
                <p className="mt-0.5 break-words font-['Crimson_Pro'] text-xl font-bold leading-tight text-white sm:text-2xl">
                  {previewName}
                </p>
                <p className={`text-xs leading-relaxed ${previewTagline ? 'text-slate-100' : 'text-slate-200'}`}>
                  {previewTagline || 'Your tagline will appear here.'}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px] font-medium text-white">
                  <span className="rounded-full border border-white/25 bg-white/10 px-2 py-0.5">
                    {previewLocation || 'School location'}
                  </span>
                  <span className="rounded-full border border-white/25 bg-white/10 px-2 py-0.5">
                    {previewType || 'School type'}
                  </span>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  {enquiryOn ? (
                    <span className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[10px] font-bold text-slate-900 shadow-sm">
                      Enquire now <ArrowRight size={10} aria-hidden="true" />
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-lg border border-white/25 bg-slate-950/30 px-2.5 py-1 text-[10px] font-medium text-white">
                      Online enquiries closed
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 rounded-lg border border-white/35 bg-slate-950/25 px-2.5 py-1 text-[10px] font-semibold text-white">
                    Careers
                  </span>
                </div>
              </div>

              <div
                aria-hidden="true"
                className="absolute right-4 top-1/2 z-10 hidden w-40 -translate-y-1/2 rounded-xl border border-slate-200 bg-white p-3 shadow-xl sm:block lg:w-44"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[9px] font-semibold uppercase tracking-wider text-slate-500">School at a glance</span>
                  <span className="h-1 w-5 shrink-0 rounded-full" style={{ backgroundColor: f.primaryColor || '#4f46e5' }} />
                </div>
                <dl className="mt-2 space-y-1.5 text-[10px]">
                  <div className="flex items-start justify-between gap-2">
                    <dt className="shrink-0 text-slate-500">Location</dt>
                    <dd className="min-w-0 break-words text-right font-medium text-slate-800">{previewLocation || '—'}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Enquiries</dt>
                    {enquiryOn ? (
                      <dd className="flex items-center gap-1 font-medium text-emerald-700">
                        <span className="h-1 w-1 rounded-full bg-emerald-500" /> Open online
                      </dd>
                    ) : (
                      <dd className="font-medium text-slate-700">Not open</dd>
                    )}
                  </div>
                </dl>
              </div>

              <span className="absolute bottom-2 right-2 z-10 rounded-full bg-slate-950/75 px-2 py-0.5 text-[10px] font-medium text-white">
                Preview
              </span>
            </div>
          </div>

          <fieldset>
            <legend className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Banner style</legend>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              {[
                { value: 'gradient', label: 'Gradient', hint: 'Colour blend', Icon: Palette },
                { value: 'image', label: 'Photo', hint: 'Campus or your photo', Icon: ImageIcon },
              ].map(({ value, label, hint, Icon }) => (
                <label key={value} className="relative block h-full cursor-pointer">
                  <input
                    type="radio"
                    name="public-banner-mode"
                    value={value}
                    checked={banner.mode === value}
                    onChange={() => setBannerConfig({ mode: value, gradient: banner.gradient })}
                    className="peer sr-only"
                  />
                  <span className="flex h-full items-center gap-2.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-left transition hover:border-slate-300 peer-checked:border-indigo-600 peer-checked:bg-indigo-50 peer-checked:ring-1 peer-checked:ring-indigo-600 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-indigo-600">
                    <Icon size={15} aria-hidden="true" className="shrink-0 text-slate-500" />
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-slate-800">{label}</span>
                      <span className="block text-[10px] leading-snug text-slate-600">{hint}</span>
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {banner.mode === 'image' && (
            <div className="space-y-2">
              <AssetUploader
                label="Banner photo"
                hint="Landscape photo shown behind your school name. Resized and compressed on upload. JPEG, PNG or WebP, max 2 MB. If none is uploaded, the default campus photo is used."
                currentUrl={uploadedBannerUrl || null}
                maxKB={2048}
                accept="image/jpeg,image/webp,image/png"
                onUpload={handleBannerUpload}
                onDelete={handleBannerDelete}
                uploading={bannerUploading}
                previewClassName="w-36 h-20"
                imgClassName="object-cover"
                resize={{ maxW: 1920, maxH: 1080, format: 'jpeg', quality: 0.8 }}
              />
              <p className="text-[11px] leading-relaxed text-slate-500">
                {uploadedBannerUrl
                  ? 'Your custom photo is shown behind the banner text. Replacing or removing it applies immediately.'
                  : 'No custom photo yet — the default campus photo is shown. Uploading applies immediately.'}
              </p>
            </div>
          )}

          {/* Shared across modes: in Photo mode this is the colour the photo
              blends into on the left, in Gradient mode it is the whole hero. */}
          <fieldset>
            <legend className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              {banner.mode === 'image' ? 'Photo blend palette' : 'Gradient palette'}
            </legend>
            <div className="mt-1.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {BANNER_GRADIENTS.map((g) => {
                const swatch = g.css || bannerGradientCss('brand', f);
                return (
                  <label key={g.key} className="relative block cursor-pointer">
                    <input
                      type="radio"
                      name="public-banner-gradient"
                      value={g.key}
                      checked={banner.gradient === g.key}
                      onChange={() => setBannerConfig({ mode: banner.mode, gradient: g.key })}
                      className="peer sr-only"
                    />
                    <span className="flex h-full items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2 py-1.5 transition hover:border-slate-300 peer-checked:border-indigo-600 peer-checked:ring-1 peer-checked:ring-indigo-600 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-indigo-600 sm:gap-2 sm:p-1.5 sm:pr-2">
                      <span
                        aria-hidden="true"
                        className="h-7 w-9 shrink-0 rounded-md border border-black/10 sm:h-8 sm:w-11"
                        style={{ backgroundImage: `linear-gradient(rgba(2,6,23,0.35), rgba(2,6,23,0.35)), ${swatch}` }}
                      />
                      <span className="min-w-0 text-[11px] font-medium leading-snug text-slate-700 sm:text-xs">{g.label}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
              {banner.mode === 'image' && 'The photo blends into this gradient behind the banner text. '}
              {BANNER_GRADIENTS.find((g) => g.key === banner.gradient)?.hint || 'Uses your primary and accent colours.'}
              {banner.gradient === 'brand' && ' Change them in Profile & Branding.'}
            </p>
          </fieldset>

          {bannerStatus && (
            <p
              role={bannerStatus.type === 'error' ? 'alert' : 'status'}
              className={`text-[11px] font-medium ${bannerStatus.type === 'error' ? 'text-red-700' : 'text-emerald-700'}`}
            >
              {bannerStatus.msg}
            </p>
          )}

          {bannerDirty && (
            <p className="text-[11px] font-medium text-amber-700">
              Banner style is not live yet — click Save settings below to apply it. Photo uploads apply immediately.
            </p>
          )}
        </div>
      )}

      {enabled && (
        <div>
          <label htmlFor="public-school-about" className="block">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              About your school (optional)
            </span>
            <textarea
              id="public-school-about"
              value={about}
              onChange={(e) => setAbout(e.target.value)}
              maxLength={1200}
              rows={4}
              placeholder="What makes your school unique? Tell parents about your mission, programmes and what to expect."
              className="mt-1.5 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-700 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-600 focus:border-indigo-600 resize-y"
            />
          </label>
          <div className="flex items-center justify-between mt-1 gap-3">
            <p className="text-[11px] text-slate-500">Shown on your public page. Line breaks are kept.</p>
            <span className="text-[11px] text-slate-500 shrink-0">{about.length}/1200</span>
          </div>
          {aboutDirty && (
            <p className="text-[11px] font-medium text-amber-700 mt-1">Unsaved changes to your description.</p>
          )}
        </div>
      )}

      <div className="flex items-start gap-2 bg-slate-50 rounded-lg p-3 border border-slate-100">
        <Info size={13} className="text-slate-400 mt-0.5 shrink-0" />
        <p className="text-[11px] text-slate-500 leading-relaxed">
          {enquiryOn
            ? 'Visitors can jump straight from your page to your enquiry form. Enquiries land in Admissions → Enquiry.'
            : 'Turn on the Public Enquiry Form above to add an Enquire button to your page.'}
        </p>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   STAFF RESPONSIBILITIES PANEL — standalone component
   Placed inside SchoolTab (HR section). Manages the per-school
   list of responsibility options shown in the Add/Edit Staff form.
   ══════════════════════════════════════════════════════════════ */
const DEFAULT_STAFF_RESPONSIBILITIES = BUILTIN_STAFF_RESPONSIBILITIES;

function StaffResponsibilitiesPanel() {
  const qc = useQueryClient();
  const [toast,    setToast]    = useState(null);
  const [newLabel, setNewLabel] = useState('');
  const [adding,   setAdding]   = useState(false);

  const showT = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3500); };

  const { data, isLoading } = useQuery({
    queryKey: ['settings', 'school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 5 * 60_000,
  });

  const school = data?.data ?? {};
  const responsibilities = Array.isArray(school.staffResponsibilities) && school.staffResponsibilities.length > 0
    ? school.staffResponsibilities
    : DEFAULT_STAFF_RESPONSIBILITIES;

  const { mutate: saveList, isPending: saving } = useMutation({
    mutationFn: (list) => settingsApi.school.update({ staffResponsibilities: list }),
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['settings', 'school'] });
      qc.invalidateQueries({ queryKey: ['school-settings-hr'] });
      showT('Responsibilities updated.');
    },
    onError: err => showT(err?.message ?? 'Failed to save.', 'error'),
  });

  function handleAdd() {
    const label = newLabel.trim();
    if (!label) return;
    const value = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
    if (responsibilities.some(r => r.value === value || r.label.toLowerCase() === label.toLowerCase())) {
      showT('That responsibility already exists.', 'error');
      return;
    }
    // A responsibility tag lives on teacher.extraRoles — a real account ROLE
    // (Roles & Permissions) lives on user.role/roles. Found live: two
    // built-in responsibility values ('deputy', 'principal', since renamed)
    // used to collide with real role keys, and several authorization
    // checks merge extraRoles into the same set as role/roles — a school
    // tagging someone "Principal" as a mere responsibility silently
    // granted them the actual Principal role's access. Blocked here for
    // immediate feedback; server-side (PUT /settings/school) is the
    // authoritative check, since a client-only guard is trivially bypassed.
    if (Object.keys(SYSTEM_ROLE_LABELS).includes(value)) {
      showT(`"${label}" is reserved as a real system role — pick a different name (e.g. "${label} (Responsibility)").`, 'error');
      return;
    }
    saveList([...responsibilities, { value, label }]);
    setNewLabel('');
    setAdding(false);
  }

  function handleDelete(value) {
    if (!window.confirm('Remove this responsibility? Staff members with it assigned will keep the value, but it will no longer appear as an option.')) return;
    saveList(responsibilities.filter(r => r.value !== value));
  }

  if (isLoading) return (
    <div className="space-y-2">
      {[1,2,3].map(i => <div key={i} className="h-10 bg-slate-100 rounded-lg animate-pulse" />)}
    </div>
  );

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
        <Shield size={14} className="text-violet-500" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Staff Roles & Responsibilities</h3>
        <button
          type="button"
          onClick={() => setAdding(p => !p)}
          className="ml-auto flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-2.5 py-1 rounded-lg transition"
        >
          <Plus size={11} /> Add Role
        </button>
      </div>

      <p className="text-xs text-slate-400 leading-relaxed -mt-2">
        These options appear in the <strong>Roles &amp; Responsibilities</strong> section when adding or editing a staff member.
        Customise them to match your school's structure — e.g. KS Coordinators, Section Heads, Deputy Head Primary.
      </p>

      {/* Toast */}
      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      {/* Responsibility rows */}
      <div className="space-y-1.5">
        {responsibilities.map(r => (
          <div key={r.value} className="flex items-center gap-3 px-3 py-2.5 rounded-lg bg-slate-50 border border-slate-100">
            <Shield size={12} className="text-violet-400 shrink-0" />
            <span className="flex-1 text-sm text-slate-700 font-medium">{r.label}</span>
            <span className="text-[10px] text-slate-400 font-mono bg-white border border-slate-200 px-1.5 py-0.5 rounded">{r.value}</span>
            <button
              type="button"
              onClick={() => handleDelete(r.value)}
              className="p-1 rounded text-slate-300 hover:text-red-500 hover:bg-red-50 transition"
              title="Remove"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>

      {/* Add form */}
      <AnimatePresence>
        {adding && (
          <motion.div
            initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="flex items-center gap-2 pt-1">
              <input
                autoFocus
                value={newLabel}
                onChange={e => setNewLabel(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleAdd(); } if (e.key === 'Escape') { setAdding(false); setNewLabel(''); } }}
                placeholder="e.g. KS3 Academic Coordinator"
                className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-violet-400/40"
              />
              <button
                type="button"
                onClick={handleAdd}
                disabled={!newLabel.trim() || saving}
                className="flex items-center gap-1 bg-violet-600 hover:bg-violet-700 disabled:opacity-40 text-white text-xs font-semibold px-3 py-2 rounded-lg transition"
              >
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                Add
              </button>
              <button
                type="button"
                onClick={() => { setAdding(false); setNewLabel(''); }}
                className="p-2 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition"
              >
                <X size={13} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   SCHOOL SETTINGS TAB
   ══════════════════════════════════════════════════════════════ */
/* Stable structural JSON for draft-vs-saved comparison: key order (and
   undefined placeholders left by reset actions) must not mark an identical
   draft as unsaved. */
function _stableJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_stableJson).join(',')}]`;
  return `{${Object.keys(value)
    .filter(k => value[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}:${_stableJson(value[k])}`)
    .join(',')}}`;
}

/* Effective stored shape of admissionConfig.publicEnquiry, matching
   normalizePublicEnquiryConfig on the server plus treating default-equal
   wording as absent. Used only for draft-vs-saved comparison so typing a
   field back to the default, clearing it, or toggling the description
   checkbox off returns to the clean "All settings saved" state. */
function _canonicalEnquiryForCompare(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { enabled: src.enabled === true };
  const heading = _cleanEnquiryHeading(src.heading);
  if (heading && heading !== DEFAULT_PUBLIC_ENQUIRY_HEADING) out.heading = heading;
  const intro = _cleanEnquiryIntro(src.intro);
  if (intro && intro !== DEFAULT_PUBLIC_ENQUIRY_INTRO) out.intro = intro;
  if (src.useSchoolDescription === true) out.useSchoolDescription = true;
  return out;
}

function _canonicalSchoolForCompare(data) {
  if (!data || typeof data !== 'object') return data;
  const ac = data.admissionConfig && typeof data.admissionConfig === 'object' && !Array.isArray(data.admissionConfig)
    ? data.admissionConfig
    : {};
  return {
    ...data,
    admissionConfig: {
      ...ac,
      publicEnquiry: _canonicalEnquiryForCompare(ac.publicEnquiry),
    },
  };
}

const SCHOOL_TABS = [
  { id: 'profile',    label: 'Profile & Branding',    Icon: Building2 },
  { id: 'regional',   label: 'Regional & Houses',     Icon: Globe },
  { id: 'academics',  label: 'Academics & Staff',     Icon: ClipboardList },
  { id: 'portals',    label: 'Portals & Learning',    Icon: MonitorPlay },
  { id: 'admissions', label: 'Admissions & Payments', Icon: GraduationCap },
  { id: 'email',      label: 'Email & SMTP',          Icon: Mail },
];

function SchoolTab() {
  const qc         = useQueryClient();
  const patchSchool = useAuthStore(s => s.patchSchool);
  const [toast, setToast] = useState(null);
  /* The School tab used to be one very long scroll. Sub-tabs expose the
     groups directly; the form state is shared, so switching tabs never
     loses an unsaved edit and the one Save bar still applies to all. */
  const [schoolTab, setSchoolTab] = useState('profile');

  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['settings', 'school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 5 * 60_000,
  });
  const school = data?.data ?? {};

  const [form, setForm] = useState(null);
  const f = form ?? school;
  function set(k, v) { setForm(p => ({ ...(p ?? school), [k]: v })); }
  // A draft reverted to the saved values (e.g. typing then clicking "Use
  // default texts", clearing a prefilled default, or toggling the enquiry
  // description option back off) is not unsaved: compare structure, not
  // object identity, with publicEnquiry normalised the way the server stores
  // it.
  const hasChanges = Boolean(form)
    && _stableJson(_canonicalSchoolForCompare(form)) !== _stableJson(_canonicalSchoolForCompare(school));

  // Warn before closing/reloading the tab with an unsaved school edit (e.g.
  // a chosen banner style that has not been saved yet).
  useEffect(() => {
    if (!hasChanges) return undefined;
    const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasChanges]);

  /* ── House management state ── */
  const houses    = Array.isArray(f.houses) ? f.houses : [];
  const [newName, setNewName]   = useState('');
  const [newColor, setNewColor] = useState(HOUSE_PALETTE[0]);

  function addHouse() {
    if (!newName.trim()) return;
    const h = { id: `house_${Date.now()}`, name: newName.trim(), color: newColor };
    set('houses', [...houses, h]);
    setNewName(''); setNewColor(HOUSE_PALETTE[houses.length % HOUSE_PALETTE.length]);
  }
  function removeHouse(id) {
    set('houses', houses.filter(h => (h.id ?? h.name) !== id));
  }

  const { mutate, isPending } = useMutation({
    mutationFn: d => settingsApi.school.update(d),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['settings', 'school'] });
      setForm(null);
      setToast({ msg: 'School settings saved.', type: 'success' });
      // Patch in-memory store so timetable banner + other module reads update immediately
      const saved = res?.data ?? {};
      const patch = {};
      if (saved.primaryColor        !== undefined) patch.primaryColor        = saved.primaryColor;
      if (saved.accentColor         !== undefined) patch.accentColor         = saved.accentColor;
      if (saved.academicYear        !== undefined) patch.academicYear        = saved.academicYear;
      if (saved.emergencyOnlineMode !== undefined) patch.emergencyOnlineMode = saved.emergencyOnlineMode;
      if (saved.moduleConfig        !== undefined) patch.moduleConfig        = saved.moduleConfig;
      if (saved.portalConfig        !== undefined) patch.portalConfig        = saved.portalConfig;
      if (saved.admissionConfig     !== undefined) patch.admissionConfig     = saved.admissionConfig;
      if (Object.keys(patch).length) patchSchool(patch);
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' }),
  });

  if (isLoading) return (
    <div className="space-y-3 max-w-2xl">
      {[...Array(4)].map((_, i) => <div key={i} className="h-12 bg-slate-100 rounded-xl animate-pulse" />)}
    </div>
  );
  if (isError) return (
    <div className="bg-white border border-red-200 rounded-xl p-8 flex flex-col items-center gap-2 max-w-2xl">
      <AlertTriangle size={20} className="text-red-400" />
      <p className="text-sm text-slate-600">{error?.message}</p>
      <button onClick={refetch} className="text-xs font-medium text-slate-700 underline">Retry</button>
    </div>
  );

  return (
    <form
      onSubmit={e => { e.preventDefault(); if (hasChanges) mutate(f); }}
      onKeyDown={e => {
        /* SMTP lives in its own tab but inside this form; Enter in an SMTP
           field must never submit (and save) the school profile. */
        if (schoolTab === 'email' && e.key === 'Enter' && e.target?.tagName === 'INPUT') e.preventDefault();
      }}
      className="max-w-5xl space-y-4"
    >
      {/* Toast */}
      <div className="h-8 flex items-center">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>

      {/* School sub-tabs — every group is one click away instead of a long scroll. */}
      {/* Wraps on narrow screens instead of horizontally scrolling: all six
          tabs stay visible and reachable without a hidden scroll affordance. */}
      <div className="flex flex-wrap items-center gap-x-1 border-b border-slate-200 -mx-1 px-1">
        {SCHOOL_TABS.map(({ id, label, Icon }) => {
          const active = schoolTab === id;
          return (
            <button
              key={id}
              type="button"
              data-testid={`school-tab-${id}`}
              onClick={() => setSchoolTab(id)}
              className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 -mb-px whitespace-nowrap transition-colors ${
                active ? 'border-slate-900 text-slate-900' : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              <Icon size={14} /> {label}
            </button>
          );
        })}
      </div>

      {/* ── Row 1: School Information + Branding ── */}
      {schoolTab === 'profile' && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        {/* School information */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
            <Building2 size={14} className="text-slate-400" />
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">School Information</h3>
          </div>
          <FField label="School name">
            <input value={f.name ?? ''} onChange={e => set('name', e.target.value)} className={iCls()} placeholder="e.g. Msingi Academy" />
          </FField>
          <FField label="Tagline / Description">
            <input value={f.tagline ?? ''} onChange={e => set('tagline', e.target.value)} className={iCls()} placeholder="Optional short description" />
          </FField>
          <div className="grid grid-cols-2 gap-3">
            <FField label="Email">
              <input type="email" value={f.email ?? ''} onChange={e => set('email', e.target.value)} className={iCls()} />
            </FField>
            <FField label="Phone">
              <input value={f.phone ?? ''} onChange={e => set('phone', e.target.value)} className={iCls()} />
            </FField>
          </div>
          <FField label="Address">
            <input value={f.address ?? ''} onChange={e => set('address', e.target.value)} className={iCls()} />
          </FField>
          <FField label="Website">
            <input type="url" value={f.website ?? ''} onChange={e => set('website', e.target.value)} className={iCls()} placeholder="https://" />
          </FField>
          <FField label="Country">
            <input value={f.country ?? ''} onChange={e => set('country', e.target.value)} className={iCls()} placeholder="e.g. Kenya" />
          </FField>
          {/* Reported directly: report cards never show a Principal /
              Section Head name — root cause was that no field anywhere
              in Settings ever let a school set it, so it's genuinely
              blank for every school, not a rendering bug for this one. */}
          <FField label="Principal / Section Head Name">
            <input value={f.principalName ?? ''} onChange={e => set('principalName', e.target.value)} className={iCls()} placeholder="Shown on report cards" />
          </FField>
        </div>

        {/* Branding */}
        <BrandingCard
          schoolId={school.id}
          logoUrl={school.logoUrl}
          faviconUrl={school.faviconUrl}
          loginBgUrl={school.loginBgUrl}
          onSaved={() => qc.invalidateQueries({ queryKey: ['settings', 'school'] })}
          onOpenPublicPage={() => {
            setSchoolTab('admissions');
            window.setTimeout(() => {
              const card = document.getElementById('public-school-page-card');
              card?.scrollIntoView({ block: 'start', behavior: 'smooth' });
              // Move focus with the jump so keyboard users continue inside the
              // section instead of dropping back to <body> at the top.
              card?.focus({ preventScroll: true });
            }, 80);
          }}
        />
      </div>
      )}

      {/* ── Row 2: Regional + House System ── */}
      {schoolTab === 'regional' && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        {/* Regional */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
            <Globe size={14} className="text-slate-400" />
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Regional</h3>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <FField label="Currency">
              <select value={f.currency ?? 'KES'} onChange={e => set('currency', e.target.value)} className={iCls()}>
                {CURRENCIES.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </FField>
            <FField label="Timezone">
              <select value={f.timezone ?? 'Africa/Nairobi'} onChange={e => set('timezone', e.target.value)} className={iCls()}>
                {TIMEZONES.map(tz => <option key={tz.value} value={tz.value}>{tz.label}</option>)}
              </select>
            </FField>
          </div>
          {/* ── Academic year management ── */}
          <AcademicYearsSection schoolId={school.id} />
          {/* ── Year start month (still controls billing roll-over) */}
          <div className="grid grid-cols-2 gap-3">
            <FField label="Year starts in">
              <select
                value={f.academicYearStartMonth ?? 1}
                onChange={e => set('academicYearStartMonth', Number(e.target.value))}
                className={iCls()}
              >
                {['January','February','March','April','May','June',
                  'July','August','September','October','November','December'
                ].map((m, i) => (
                  <option key={i + 1} value={i + 1}>{m}</option>
                ))}
              </select>
            </FField>
            <FField label="Terms per year">
              <select value={f.termsPerYear ?? 3} onChange={e => set('termsPerYear', Number(e.target.value))} className={iCls()}>
                <option value={2}>2 terms</option>
                <option value={3}>3 terms</option>
                <option value={4}>4 terms (quarters)</option>
              </select>
            </FField>
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            <strong>Year starts in</strong> controls when billing invoices are auto-generated — a September start means the year
            rolls over in September, not January.
          </p>
        </div>

        {/* House System */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
            <Home size={14} className="text-slate-400" />
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">House System</h3>
            <span className="ml-auto text-xs text-slate-400">{houses.length} configured</span>
          </div>
          <p className="text-xs text-slate-400">Houses are used in the Behaviour module leaderboard and assigned to students on their profile.</p>

          {houses.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {houses.map(h => (
                <div
                  key={h.id ?? h.name}
                  className="flex items-center gap-2 pl-3 pr-1.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50"
                >
                  <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: h.color ?? '#94a3b8' }} />
                  <span className="text-sm text-slate-700">{h.name}</span>
                  <button
                    type="button"
                    onClick={() => removeHouse(h.id ?? h.name)}
                    className="p-0.5 text-slate-300 hover:text-red-500 transition"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2 pt-1">
            <div className="flex-1 space-y-1.5">
              <label className="text-xs font-medium text-slate-600">House name</label>
              <input
                value={newName}
                onChange={e => setNewName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && (e.preventDefault(), addHouse())}
                placeholder="e.g. Phoenix"
                className={iCls()}
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-medium text-slate-600">Colour</label>
              <div className="flex gap-1.5 items-center">
                <div className="flex gap-1">
                  {HOUSE_PALETTE.map(c => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setNewColor(c)}
                      className={`w-5 h-5 rounded-full transition ${newColor === c ? 'ring-2 ring-offset-1 ring-slate-900' : ''}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
                <input type="color" value={newColor} onChange={e => setNewColor(e.target.value)} className="w-6 h-6 rounded cursor-pointer border-0 p-0" title="Custom colour" />
              </div>
            </div>
            <button
              type="button"
              onClick={addHouse}
              disabled={!newName.trim()}
              className="flex items-center gap-1 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-white text-xs font-medium px-3 py-2 rounded-lg transition self-end"
            >
              <Plus size={12} /> Add
            </button>
          </div>
        </div>
      </div>
      )}

      {/* ── Login Page Appearance (full-width) ── */}
      {schoolTab === 'profile' && (
      <>
      <style>{`
        @keyframes msingiGradientShift {
          0%   { background-position: 0% 50%; }
          50%  { background-position: 100% 50%; }
          100% { background-position: 0% 50%; }
        }
      `}</style>
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
          <Palette size={14} className="text-slate-400" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Login Page Appearance</h3>
        </div>
        <p className="text-xs text-slate-400">
          Choose a colour theme for your school's login page gradient. Staff and students see this every time they sign in.
        </p>

        <div>
          <label className="text-xs font-medium text-slate-600 mb-2 block">Theme presets</label>
          <div className="grid grid-cols-4 gap-2">
            {[
              { id: 'violet',   name: 'Violet',    p: '#4f46e5', a: '#7c3aed' },
              { id: 'ocean',    name: 'Ocean',     p: '#0369a1', a: '#0891b2' },
              { id: 'forest',   name: 'Forest',    p: '#059669', a: '#0d9488' },
              { id: 'sunset',   name: 'Sunset',    p: '#ea580c', a: '#ef4444' },
              { id: 'midnight', name: 'Midnight',  p: '#1e3a5f', a: '#1e1b4b' },
              { id: 'rose',     name: 'Rose',      p: '#e11d48', a: '#9f1239' },
              { id: 'gold',     name: 'Gold',      p: '#b45309', a: '#92400e' },
              { id: 'slate',    name: 'Slate',     p: '#475569', a: '#334155' },
            ].map(({ id, name, p, a }) => {
              const isActive = (f.themePreset === id) || (!f.themePreset && id === 'violet');
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => { set('themePreset', id); set('primaryColor', p); set('accentColor', a); }}
                  className={`relative rounded-xl overflow-hidden h-14 transition-all ${
                    isActive ? 'ring-2 ring-offset-2 ring-slate-900 scale-105' : 'hover:scale-105 hover:shadow-md'
                  }`}
                  title={name}
                  style={{
                    background: `linear-gradient(-45deg, ${p}, ${a}, ${p}cc, ${a}99)`,
                    backgroundSize: '200% 200%',
                    animation: 'msingiGradientShift 4s ease infinite',
                  }}
                >
                  {isActive && (
                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="w-5 h-5 rounded-full bg-white/80 flex items-center justify-center">
                        <Check size={10} className="text-slate-800" />
                      </div>
                    </div>
                  )}
                  <span className="absolute bottom-1.5 left-0 right-0 text-center text-[9px] font-semibold text-white/80 tracking-wide">
                    {name}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4 pt-1">
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1.5 block">Primary colour</label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                value={f.primaryColor ?? '#4f46e5'}
                onChange={e => { set('primaryColor', e.target.value); set('themePreset', 'custom'); }}
                className="w-9 h-9 rounded-lg cursor-pointer border border-slate-200 p-0.5"
              />
              <input
                type="text"
                value={f.primaryColor ?? '#4f46e5'}
                onChange={e => { if (/^#[0-9A-Fa-f]{0,6}$/.test(e.target.value)) { set('primaryColor', e.target.value); set('themePreset', 'custom'); } }}
                className="flex-1 text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-200 text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                maxLength={7}
              />
            </div>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1.5 block">Accent colour</label>
            <div className="flex items-center gap-2">
              <input
                type="color"
                value={f.accentColor ?? '#7c3aed'}
                onChange={e => { set('accentColor', e.target.value); set('themePreset', 'custom'); }}
                className="w-9 h-9 rounded-lg cursor-pointer border border-slate-200 p-0.5"
              />
              <input
                type="text"
                value={f.accentColor ?? '#7c3aed'}
                onChange={e => { if (/^#[0-9A-Fa-f]{0,6}$/.test(e.target.value)) { set('accentColor', e.target.value); set('themePreset', 'custom'); } }}
                className="flex-1 text-xs font-mono px-2 py-1.5 rounded-lg border border-slate-200 text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                maxLength={7}
              />
            </div>
          </div>
        </div>

        <div>
          <label className="text-xs font-medium text-slate-600 mb-1.5 block">Preview</label>
          <div
            className="h-16 rounded-xl relative overflow-hidden"
            style={{
              background: `linear-gradient(-45deg, ${f.primaryColor ?? '#4f46e5'}, ${f.accentColor ?? '#7c3aed'}, ${f.primaryColor ?? '#4f46e5'}cc, ${f.accentColor ?? '#7c3aed'}99)`,
              backgroundSize: '400% 400%',
              animation: 'msingiGradientShift 5s ease infinite',
            }}
          >
            <div className="absolute inset-0 flex items-center gap-3 px-4">
              <div className="w-8 h-8 rounded-xl bg-white/25 flex items-center justify-center text-white text-xs font-bold shrink-0">
                {(school.shortName ?? school.name ?? 'S').charAt(0).toUpperCase()}
              </div>
              <div>
                <p className="text-white text-xs font-semibold leading-tight">{school.name ?? 'Your School'}</p>
                <p className="text-white/60 text-[10px]">Login page gradient preview</p>
              </div>
            </div>
          </div>
        </div>
      </div>
      </>
      )}

      {/* ── Row 3: Curriculum Sections + Staff Responsibilities ── */}
      {schoolTab === 'academics' && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <SectionsPanel />
        <StaffResponsibilitiesPanel />
      </div>
      )}

      {/* ── Row 4: Emergency Online Learning + Portal Settings ── */}
      {schoolTab === 'portals' && (
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        {/* Emergency Online Learning */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
            <MonitorPlay size={14} className="text-sky-500" />
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Emergency Online Learning Mode</h3>
          </div>
          <p className="text-xs text-slate-500 leading-relaxed">
            When this mode is active, each timetable slot automatically shows the assigned teacher's personal meeting link.
            Students see a <strong>"Join"</strong> button on their timetable — no separate scheduling required.
            Use this when the school cannot operate physically (weather, emergencies, etc.).
          </p>
          <div className="flex items-center justify-between gap-4 bg-slate-50 rounded-xl px-4 py-3.5 border border-slate-200">
            <div className="flex items-center gap-3">
              <div className={`w-9 h-9 rounded-xl flex items-center justify-center ${f.emergencyOnlineMode ? 'bg-sky-100' : 'bg-slate-100'}`}>
                {f.emergencyOnlineMode
                  ? <MonitorPlay size={18} className="text-sky-600" />
                  : <WifiOff size={18} className="text-slate-400" />
                }
              </div>
              <div>
                <p className={`text-sm font-semibold ${f.emergencyOnlineMode ? 'text-sky-700' : 'text-slate-600'}`}>
                  {f.emergencyOnlineMode ? 'Emergency Mode is ON' : 'Emergency Mode is OFF'}
                </p>
                <p className="text-[11px] text-slate-400">
                  {f.emergencyOnlineMode
                    ? 'Timetable shows meeting links. Students can join classes directly.'
                    : 'Normal operation — timetable shows class schedule only.'
                  }
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => set('emergencyOnlineMode', !f.emergencyOnlineMode)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none
                ${f.emergencyOnlineMode ? 'bg-sky-600' : 'bg-slate-200'}`}
            >
              <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out
                ${f.emergencyOnlineMode ? 'translate-x-5' : 'translate-x-0'}`} />
            </button>
          </div>
          {f.emergencyOnlineMode && (
            <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-xl px-3.5 py-3 text-xs text-amber-700">
              <AlertTriangle size={13} className="mt-0.5 shrink-0" />
              <span>
                <strong>Important:</strong> Teachers must have saved their Zoom or Meet link in their Profile for the Join button to appear on their slots.
                Students will see links for all teachers who have saved a meeting link.
              </span>
            </div>
          )}
        </div>

        {/* Student & Parent Portal Settings */}
        {(() => {
          const pc = f.portalConfig ?? {};
          const showFees = pc.studentCanSeeFees ?? false;
          const threshold = pc.reportCardFeeThreshold ?? 100;
          function setPC(k, v) { set('portalConfig', { ...pc, [k]: v }); }
          return (
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
              <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
                <Users size={14} className="text-violet-500" />
                <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Student & Parent Portal</h3>
              </div>

              <div className="flex items-center justify-between gap-4 bg-slate-50 rounded-xl px-4 py-3.5 border border-slate-200">
                <div>
                  <p className="text-sm font-semibold text-slate-700">Show fee balance to students</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    When off, students cannot see their fee balance. Parents always see fees.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPC('studentCanSeeFees', !showFees)}
                  className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none
                    ${showFees ? 'bg-violet-600' : 'bg-slate-200'}`}
                >
                  <span className={`pointer-events-none inline-block h-5 w-5 rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out
                    ${showFees ? 'translate-x-5' : 'translate-x-0'}`} />
                </button>
              </div>

              <div className="bg-slate-50 rounded-xl px-4 py-3.5 border border-slate-200 space-y-3">
                <div>
                  <p className="text-sm font-semibold text-slate-700">Report card fee clearance threshold</p>
                  <p className="text-[11px] text-slate-400 mt-0.5">
                    Minimum % of school fees that must be paid before a student or parent can view and download report cards.
                    Set to <strong>0</strong> to always allow access. Set to <strong>100</strong> to require full payment.
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    min={0} max={100} step={5}
                    value={threshold}
                    onChange={e => setPC('reportCardFeeThreshold', Number(e.target.value))}
                    className="flex-1 h-2 accent-violet-600"
                  />
                  <span className="w-14 text-center text-sm font-bold text-violet-700 bg-violet-50 border border-violet-200 rounded-lg py-1">
                    {threshold}%
                  </span>
                </div>
                {threshold === 0 && (
                  <p className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                    Report cards are always accessible regardless of fee payment status.
                  </p>
                )}
                {threshold > 0 && threshold < 100 && (
                  <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                    Students/parents must have cleared at least <strong>{threshold}%</strong> of fees to view report cards.
                  </p>
                )}
                {threshold === 100 && (
                  <p className="text-[11px] text-slate-600 bg-slate-100 border border-slate-200 rounded-lg px-3 py-2">
                    Students/parents must be <strong>fully paid</strong> to view and download report cards.
                  </p>
                )}
              </div>
            </div>
          );
        })()}
      </div>
      )}

      {/* ── Row 5: Admission Numbers + M-Pesa ── */}
      {schoolTab === 'admissions' && (
      <>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <AdmissionNumbersSection form={f} set={set} />

        {/* M-Pesa Integration */}
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
            <Shield size={14} className="text-emerald-500" />
            <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">M-Pesa Integration</h3>
            <span className="ml-auto text-[10px] font-semibold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full border border-emerald-200">Daraja API</span>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            Connect your Safaricom Daraja account to enable M-Pesa STK Push payments and automatic C2B reconciliation.
            Credentials are stored encrypted per school — never shared across tenants.
          </p>

          <div className="grid grid-cols-2 gap-3">
            <FField label="Consumer Key">
              <input
                value={f.mpesa?.consumerKey ?? ''}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), consumerKey: e.target.value })}
                className={iCls()} placeholder="From Daraja developer portal"
              />
            </FField>
            <FField label="Consumer Secret">
              <input
                type="password"
                value={f.mpesa?.consumerSecret ?? ''}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), consumerSecret: e.target.value })}
                className={iCls()} placeholder="••••••••"
              />
            </FField>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <FField label="Paybill / Till Number">
              <input
                value={f.mpesa?.shortCode ?? ''}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), shortCode: e.target.value })}
                className={iCls()} placeholder="e.g. 174379"
              />
            </FField>
            <FField label="STK Push Passkey">
              <input
                type="password"
                value={f.mpesa?.passkey ?? ''}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), passkey: e.target.value })}
                className={iCls()} placeholder="Lipa Na M-Pesa passkey"
              />
            </FField>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <FField label="Environment">
              <select
                value={f.mpesa?.env ?? 'sandbox'}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), env: e.target.value })}
                className={iCls()}
              >
                <option value="sandbox">Sandbox (testing)</option>
                <option value="production">Production (live)</option>
              </select>
            </FField>
            <FField label="Public Callback Base URL">
              <input
                value={f.mpesa?.callbackBaseUrl ?? ''}
                onChange={e => set('mpesa', { ...(f.mpesa ?? {}), callbackBaseUrl: e.target.value })}
                className={iCls()} placeholder="https://your-domain.msingi.io"
              />
            </FField>
          </div>

          <div className="flex items-start gap-2 bg-slate-50 rounded-lg p-3 border border-slate-100">
            <Info size={13} className="text-slate-400 mt-0.5 shrink-0" />
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Register your C2B callback URLs with Safaricom from Finance → Settings → M-Pesa after saving.
              Callback URL: <code className="bg-slate-100 px-1 rounded text-slate-600">/api/mpesa/callback</code>
            </p>
          </div>
        </div>
      </div>

      {/* ── Row 6: Admission Requirements + Public Enquiry Form ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        <AdmissionRequirementsSection form={f} set={set} />
        <LearnerTypesSection form={f} set={set} />
        <PublicEnquirySection form={f} set={set} saved={school} />
      </div>

      {/* ── Row 7: Public School Page (directory listing + landing page) ── */}
      <PublicSchoolPageSection form={f} set={set} saved={school} />
      </>
      )}

      {/* ── Email & SMTP — its own tab and its own save, separate from the
             school-profile form. The card has separate Save/Test buttons.
             It stays MOUNTED across the sibling sub-tabs (hidden, not
             unmounted) so a half-typed host or password is never silently
             discarded by clicking another sub-tab (F2) — the same reason
             the school profile form state lives in this component. ── */}
      <div className={schoolTab === 'email' ? undefined : 'hidden'}>
        <SmtpCard school={school} onSaved={() => qc.invalidateQueries({ queryKey: ['settings','school'] })} />
      </div>

      {/* Spacer: the sticky Save bar is ~64px tall, so on small screens it
          otherwise sat on the last card's helper text (UI review, 2026-12). */}
      <div aria-hidden="true" className="h-16 lg:h-4" />

      {/* ── Sticky Save Bar (school profile tabs only — SMTP saves itself) ── */}
      {schoolTab !== 'email' && (
      <div className="sticky bottom-0 z-10 -mx-1 px-1 pt-3 pb-4 bg-gradient-to-t from-slate-50 via-slate-50/90 to-transparent">
        <div className="flex items-center gap-3 bg-white border border-slate-200 rounded-xl px-4 py-3 shadow-sm">
          {hasChanges ? (
            <span role="status" aria-live="polite" className="min-w-0 flex-1 text-xs font-medium leading-snug text-amber-700">
              <span className="hidden sm:inline">You have unsaved changes</span>
              <span className="sm:hidden">Unsaved changes</span>
            </span>
          ) : (
            <span className="text-xs text-slate-500 flex-1">All settings saved</span>
          )}
          {hasChanges && (
            <button type="button" onClick={() => setForm(null)} className="inline-flex min-h-[36px] items-center rounded-lg px-2.5 text-sm text-slate-600 hover:text-slate-900 transition focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600">
              Discard
            </button>
          )}
          <button
            type="submit"
            disabled={isPending || !hasChanges}
            className="flex items-center gap-1.5 min-h-[40px] bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-indigo-600"
          >
            {isPending ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {isPending ? 'Saving…' : 'Save settings'}
          </button>
        </div>
      </div>
      )}
    </form>
  );
}

/* ── SmtpCard — per-school custom SMTP configuration ────────────
   Rendered inside SchoolTab but has its own save/test/remove mutations.
   Password is never pre-filled — server returns smtpPassSaved:bool only.
   ──────────────────────────────────────────────────────────────── */
const PASS_PLACEHOLDER = '••••••••';

/* ── Unsaved SMTP draft, kept across an unmount ──────────────────
   The card is hidden (not unmounted) across the School sub-tabs
   (~1717), so a sub-tab switch never cost an edit. The TOP-level
   Settings tabs are conditionally rendered (~5580), so leaving the
   School tab DID unmount SchoolTab — and with it every half-typed
   field, silently: no warning, no way back. This module-level Map
   holds the last form value per school id for the lifetime of the
   page session, so the draft survives a tab switch.
   Deliberately in memory only: a typed SMTP password must never be
   written to sessionStorage/localStorage. A page reload still loses
   the draft (it is unsaved work); a tab switch must not. */
const SMTP_DRAFTS = new Map();

/* ── This card's field row ──────────────────────────────────────
   The shared FField renders its <label> with no htmlFor and puts no id on
   the control, so a screen reader announces "edit text, blank" for every
   field in Settings (WCAG 1.3.1 / 4.1.2). Repairing that in the shared
   primitive would reach 13 fields on 7 other pages whose first child is not
   even a labelable control (a <div> or a PinInput component) and would hand
   them an orphan htmlFor, so the association lives here, in the card that
   needs it. Identical markup and classes to FField — plus the className
   passthrough FField used to drop. */
function SmtpField({ label, error, className = '', children }) {
  const fieldId = useId();
  return (
    <div className={`space-y-1.5 ${className}`}>
      <label htmlFor={fieldId} className="block text-xs font-medium text-slate-600">{label}</label>
      {isValidElement(children) ? cloneElement(children, { id: fieldId }) : children}
      {error && <p className="text-[11px] text-red-500">{error}</p>}
    </div>
  );
}

/* Which sender each logged failure came from (v5.297.3). The `via` value
   is written by server/utils/email.js — it is the difference between
   "your own SMTP failed (nothing was sent)" and "the platform sender
   was used because you have no SMTP" and "today's platform allowance
   was used up (nothing was sent)".
   Every row in that list is a FAILURE, so each pill names the sender AND
   what happened, and they all share one failure treatment (F4). The two
   quota cases keep distinct wording — "the cap blocked it" (platform-quota)
   must never read the same as "the cap could not be checked"
   (platform-quota-error). */
const VIA_LABEL = {
  custom:                  'school SMTP failed',
  platform:                'platform sender failed',
  'platform-quota':        'notification limit reached or disabled — not sent',
  'platform-global-quota': 'platform-wide daily limit reached or disabled — not sent',
  'platform-quota-error':  'limit check failed — not sent',
  'platform-unconfigured': 'platform sender not set up',
};
/* One failure treatment for every `via`: red-700 on red-50 measures
   5.93:1 at 10px against its own background. */
const VIA_PILL = 'text-red-700 bg-red-50';

/* One visible focus indicator for every control in this card (F10, WCAG
   2.4.7). iCls() neutralises the native outline into a 10%-alpha ring —
   about 1.06:1 against the white card — and the card's buttons carry no
   ring at all, so every control here pins its own 2px slate-900 outline.
   The `!` on the colour is deliberate: it has to win over iCls()'s
   `focus:outline-none` (outline: 2px solid transparent) whatever order the
   two utilities happen to be emitted in, otherwise the ring stays
   transparent. */
const SMTP_FOCUS = 'focus-visible:outline-2 focus-visible:[outline-style:solid] focus-visible:!outline-slate-900 focus-visible:outline-offset-2';

function SmtpCard({ school = {}, onSaved }) {
  const qc = useQueryClient();
  const PORTS = [
    { value: 587,  label: '587 — STARTTLS (recommended)' },
    { value: 465,  label: '465 — SSL/TLS' },
    { value: 25,   label: '25  — Plain (not recommended)' },
    { value: 2525, label: '2525 — Alternative' },
  ];

  const init = () => {
    const saved = {
      smtpEnabled:   school.smtpEnabled   ?? false,
      smtpHost:      school.smtpHost      ?? '',
      smtpPort:      school.smtpPort      ?? 587,
      smtpSecure:    school.smtpSecure    ?? false,
      smtpUser:      school.smtpUser      ?? '',
      smtpPass:      school.smtpPassSaved ? PASS_PLACEHOLDER : '',
      smtpFromName:  school.smtpFromName  ?? school.name ?? '',
      smtpFromEmail: school.smtpFromEmail ?? '',
      sendTo:        '',
    };
    /* A cached draft only belongs to the school it was typed for, so it is
       keyed by school.id and restored on top of that school's saved values
       (never the other way round — the unsaved edit wins over the server). */
    const draft = school.id == null ? undefined : SMTP_DRAFTS.get(school.id);
    return draft ? { ...saved, ...draft } : saved;
  };

  const [f,        setF]        = useState(init);
  const [toast,    setToast]    = useState(null);
  const [testMsg,  setTestMsg]  = useState(null);  // { ok, text }
  /* The form object a successful removal left behind — see the dirty check
     below, which uses it to stay quiet while `school` still describes the
     credentials that were just deleted. */
  const [removeEcho, setRemoveEcho] = useState(null);
  /* The toggle is a <button>, so its accessible name comes from
     aria-labelledby rather than a <label for> (F9). */
  const toggleLabelId = useId();

  /* Unsaved edits must never disappear silently (F2): the card now stays
     mounted across the sibling sub-tabs, and this row tells the admin the
     edit is still live instead of letting it look saved. */
  const dirty = useMemo(() => {
    /* Right after a removal the form is deliberately blank while `school`
       still describes what was deleted (the refetch has not landed), so the
       comparison below would invent an edit that needs saving. It only stays
       suppressed while the form is still untouched — the first keystroke
       makes a new object and the row arms again. */
    if (removeEcho !== null && f === removeEcho) return false;
    const saved = {
      smtpEnabled:   school.smtpEnabled   ?? false,
      smtpHost:      school.smtpHost      ?? '',
      smtpPort:      school.smtpPort      ?? 587,
      smtpSecure:    school.smtpSecure    ?? false,
      smtpUser:      school.smtpUser      ?? '',
      smtpPass:      school.smtpPassSaved ? PASS_PLACEHOLDER : '',
      smtpFromName:  school.smtpFromName  ?? school.name ?? '',
      smtpFromEmail: school.smtpFromEmail ?? '',
    };
    return Object.keys(saved).some(k => f[k] !== saved[k]);
  }, [f, removeEcho, school.id, school.name, school.smtpEnabled, school.smtpHost, school.smtpPort,
      school.smtpSecure, school.smtpUser, school.smtpPassSaved, school.smtpFromName,
      school.smtpFromEmail]);

  /* Re-sync when school data reloads */
  const prevSchoolId = useRef(school.id);
  useEffect(() => {
    if (school.id !== prevSchoolId.current) {
      prevSchoolId.current = school.id;
      setF(init());
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [school.id, school.smtpEnabled, school.smtpPassSaved]);

  /* Every change refreshes this school's cache entry — the value that has to
     survive the unmount is the LAST one typed, not the one the card happened
     to mount with. */
  const skipDraftWrite = useRef(false);
  useEffect(() => {
    if (school.id == null) return;
    /* A reset the card makes on its own (a successful save, a successful
       remove) must not be written straight back, or a cleared entry would
       reappear behind it. Those handlers raise this flag; the effect
       consumes it and writes nothing. */
    if (skipDraftWrite.current) { skipDraftWrite.current = false; return; }
    /* Only an UNSAVED edit is a draft worth keeping. Caching the saved
       values on mount would leave a stale entry that later overrides
       newer server values (another admin's save) on remount. */
    if (dirty) SMTP_DRAFTS.set(school.id, f);
    else SMTP_DRAFTS.delete(school.id);
  }, [f, school.id, dirty]);

  function set(k, v) { setF(p => ({ ...p, [k]: v })); }

  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: () => settingsApi.school.smtp.save({
      smtpEnabled:   f.smtpEnabled,
      smtpHost:      f.smtpHost,
      smtpPort:      f.smtpPort,
      smtpSecure:    f.smtpSecure,
      smtpUser:      f.smtpUser,
      smtpPass:      f.smtpPass === PASS_PLACEHOLDER ? '' : f.smtpPass,  // blank = keep existing
      smtpFromName:  f.smtpFromName,
      smtpFromEmail: f.smtpFromEmail,
    }),
    onSuccess: () => {
      onSaved?.();
      /* The saved values ARE the form now, so this school's cached draft is
         stale the moment the save lands — drop it, or a later tab switch
         would restore an edit the server already has. */
      SMTP_DRAFTS.delete(school.id);
      setToast({ ok: true, text: 'SMTP settings saved.' });
    },
    onError: err => setToast({ ok: false, text: err?.message ?? 'Failed to save.' }),
  });

  const { mutate: testConn, isPending: testing } = useMutation({
    mutationFn: () => settingsApi.school.smtp.test({
      smtpHost:      f.smtpHost,
      smtpPort:      f.smtpPort,
      smtpSecure:    f.smtpSecure,
      smtpUser:      f.smtpUser,
      smtpPass:      f.smtpPass === PASS_PLACEHOLDER ? '' : f.smtpPass,
      keepPassword:  f.smtpPass === PASS_PLACEHOLDER,   // explicit flag — avoids the "•••••" collision
      smtpFromEmail: f.smtpFromEmail,
      sendTo:        f.sendTo || f.smtpUser,
    }),
    onSuccess: res => setTestMsg({ ok: true,  text: res?.message ?? 'Test email sent.' }),
    onError:   err => setTestMsg({ ok: false, text: err?.message ?? 'Connection failed.' }),
  });

  const { mutate: retryConn, isPending: retrying } = useMutation({
    mutationFn: () => settingsApi.school.smtp.retry(),
    onSuccess: res => setTestMsg({ ok: true, text: res?.message ?? 'SMTP cache cleared.' }),
    onError:   err => setTestMsg({ ok: false, text: err?.message ?? 'Retry failed.' }),
  });

  /* What the form must show the instant a removal succeeds. NOT init(): that
     reads the STALE `school` prop, so the host/user/password that were just
     deleted would be re-rendered as a live draft (dirty warning, Test
     enabled) — and the resync effect above only fires on school.id, so it
     would not correct itself once the refetch landed either. */
  const blankAfterRemove = () => ({
    smtpEnabled:   false,
    smtpHost:      '',
    smtpPort:      587,
    smtpSecure:    false,
    smtpUser:      '',
    smtpPass:      '',
    smtpFromName:  school.name ?? '',
    smtpFromEmail: '',
    sendTo:        '',
  });

  const { mutate: remove, isPending: removing } = useMutation({
    mutationFn: () => settingsApi.school.smtp.remove(),
    onSuccess: () => {
      onSaved?.();
      /* The credentials are gone, so nothing about them may survive — not on
         screen and not in this school's cache entry. */
      const blank = blankAfterRemove();
      skipDraftWrite.current = true;
      SMTP_DRAFTS.delete(school.id);
      setRemoveEcho(blank);
      setF(blank);
      setTestMsg(null);
      setToast({ ok: true, text: platformBlocked
        ? 'Custom SMTP removed. The Msingi platform sender is currently blocking school email for this school (the daily allowance or the shared platform limit is disabled, used up or unreadable) — no school email can be sent until that is resolved; configure your own SMTP to send without it.'
        : `Custom SMTP removed. School email now uses the Msingi platform sender (limited to ${quotaLimit === null ? 'a small number of' : quotaLimit} notification emails per school per day; account, security and payment emails are not counted).` });
    },
    onError: err => setToast({ ok: false, text: err?.message ?? 'Failed to remove.' }),
  });

  const hasSavedConfig   = !!(school.smtpHost && school.smtpUser && school.smtpPassSaved);
  // A saved config only means a password exists — it says nothing about
  // whether sends are actually leaving through it. smtpLastError is set
  // the moment a real send fails and only clears on a fresh save or a
  // successful send, so its presence means nothing has been delivered
  // since (there is no platform fallback for a school with its own SMTP).
  const hasRecentFailure = !!school.smtpEnabled && !!school.smtpLastError;
  // The platform sender is only for schools with NO SMTP of their own, and
  // it is capped per school per day (v5.297.3).
  const usingPlatform    = !school.smtpEnabled;
  const quota            = school.platformQuota || null;
  /* platformQuotaState() returns { limit, used: null, remaining: null } when
     its read fails, and { limit } is always a number — 0 included. A limit
     of 0 is the deployment's kill switch for the platform sender: the badge
     must not then claim a working sender, and a remaining allowance the
     server did NOT report must never be rendered as a number (F3/F13). */
  const quotaLimit = Number.isFinite(quota?.limit) ? quota.limit : null;
  const quotaKnown = Number.isFinite(quota?.remaining);
  /* limit 0 is the operator kill switch. It blocks EVERY school email,
     transactional included, which is why it outranks the exhausted badge. */
  const platformDisabled = quotaLimit === 0;
  /* The counter itself could not be read (or holds a value that cannot
     enforce a cap). The sender refuses with platform-quota-error, so the
     badge must not render a live allowance the next send will contradict. */
  const quotaUnreadable = !!quota?.unreadable;
  /* Two further platform states the badge and banner must tell apart, because
     the sender behaves differently in each:
     - inconsistent: more than one allowance counter exists for today, so the
       server REFUSES every platform send for this school. `remaining` is null
       in that state (the number cannot be trusted), which is why it used to
       render as the same grey "allowance unknown today" badge as a transient
       read failure — indistinguishable, though nothing at all can be sent.
     - exhausted: the allowance is a real number and it is 0 with a live limit
       above it, so today's sends are simply used up (resets at midnight UTC).
     Both concern the platform path only, so every place they render sits
     behind `usingPlatform` — a school with its own SMTP never sees them. */
  const quotaInconsistent = !!quota?.inconsistent;
  const quotaExhausted    = !quotaInconsistent && !platformDisabled && !quotaUnreadable
                            && quotaKnown && quota.remaining === 0 && quotaLimit > 0;
  /* The count goes in the exhausted sentence only when the server reported
     one — a remaining of 0 always comes with a `used`, but a hand-built or
     partial payload must never make the panel invent a number. */
  const quotaUsed = Number.isFinite(quota?.used) ? quota.used : null;
  /* A limit lowered mid-day can leave `used` ABOVE `limit` ("8 of 3 sent
     today" is nonsense). Report the two numbers as separate facts. */
  const exhaustedHeadline = `This school's daily notification allowance is used up`
    + `${quotaUsed === null ? '' : ` (${quotaUsed} sent today, allowance ${quotaLimit})`}`
    + `, so no further announcements, reminders, digests or alerts can be sent through the platform sender today. Account, security and payment emails are not counted and still send. The allowance resets at midnight UTC.`;
  /* The platform-wide safety cap (under the provider's 300/day) is shared
     by every school, so one school cannot fix it from this card. The badge
     must not claim a live allowance while the sender is refusing everyone. */
  const globalLimit = Number(quota?.global?.limit);
  const globalRemaining = Number.isFinite(quota?.global?.remaining) ? Number(quota.global.remaining) : null;
  const globalUsed = Number.isFinite(quota?.global?.used) ? Number(quota.global.used) : null;
  /* The shared bucket has the same three failure states as the school one,
     and every one of them refuses EVERY send (transactional included), so
     each must render as blocked — never as a healthy "10 of 10 left".
       disabled      — PLATFORM_SMTP_GLOBAL_DAILY_LIMIT=0, the kill switch.
       inconsistent  — more than one shared counter exists today.
       unreadable    — the shared counter could not be read.
       exhausted     — a real limit above 0 with no sends left. */
  const globalDisabled     = !!quota?.global?.disabled;
  const globalInconsistent = !!quota?.global?.inconsistent;
  const globalUnreadable   = !!quota?.global?.unreadable;
  const globalExhausted    = !globalDisabled && !globalInconsistent && !globalUnreadable
                             && Number.isFinite(globalLimit) && globalLimit > 0 && globalRemaining === 0;
  const globalBlocked = globalDisabled || globalInconsistent || globalUnreadable || globalExhausted;
  /* Nothing at all can be sent through the platform sender in these states,
     so the SCHOOL-exhausted banner (notifications only; transactional still
     sends) must never appear alongside a badge that says everything is
     blocked. */
  const platformBlocked = platformDisabled || quotaInconsistent || quotaUnreadable || globalBlocked;
  const globalBlockedTitle = globalDisabled
    ? "Msingi's platform-wide email safety limit is switched off (set to 0), so no school can send through the platform sender. This includes account, security and payment email."
    : globalInconsistent
      ? 'The shared platform-wide daily email limit is in an inconsistent state (more than one counter exists for today), so no school can send through the platform sender until the record is repaired. This includes account, security and payment email.'
      : globalUnreadable
        ? 'The shared platform-wide daily email limit could not be read, so the platform sender is refusing email for every school until it can be checked. This includes account, security and payment email.'
        : `Msingi's shared platform-wide daily email safety limit is used up (${globalUsed === null ? 'the daily limit was reached' : `${globalUsed} sent today, limit ${globalLimit}`}), so no school can send through the platform sender until midnight UTC. This includes account, security and payment email.`;
  /* F11: the confirmation has to state the irreversible cost — the saved
     host, port, username and encrypted password are gone and must be
     re-entered by hand — not only which sender school email uses after. */
  const removeConfirmText = `Remove custom SMTP? This permanently deletes the saved host, port, username, encrypted password and from-address — they cannot be recovered and must be re-entered by hand to set custom SMTP up again. `
    + (platformBlocked
      ? 'School email is then blocked until the Msingi platform sender is available again: its daily allowance or the shared platform limit is currently disabled, used up or unreadable.'
      : `School email will then go through the Msingi platform sender (limited to ${quotaLimit === null ? 'a small number of' : quotaLimit} notification emails per school per day; account, security and payment emails are not counted).`);

  // The history behind the badge above: every failed send is logged
  // server-side (deduped per hour), so a repeat failure shows its count
  // instead of one row per recipient.
  const { data: failureRows = [] } = useQuery({
    queryKey: ['settings', 'smtp', 'failures'],
    queryFn: async () => {
      const res = await settingsApi.school.smtp.failures();
      return res?.data ?? [];
    },
  });

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      {/* Header (F8): the badge must never squeeze the section title into
          three lines at 320px. The title keeps its nowrap single line and the
          badge — which may wrap internally, or onto its own line below —
          is what gives way. */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 pb-2 border-b border-slate-100">
        <div className="flex items-center gap-2 min-w-0">
          <Mail size={14} className="text-slate-400 flex-shrink-0" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider whitespace-nowrap">Email & Custom SMTP</h3>
        </div>
        {usingPlatform ? (
          quotaInconsistent ? (
            /* The allowance record is inconsistent: every platform send for
               this school is refused, so the badge must say "blocked" — not
               the grey "allowance unknown today" that a transient read
               failure gets, which reads as a working sender that is merely
               unmeasured (F14). */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              <AlertTriangle size={10} /> Platform sender blocked · notification record inconsistent
            </span>
          ) : platformDisabled ? (
            /* limit 0 = the platform sender is disabled for school email, so
               the badge says so and still shows the real allowance (F3). */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              <AlertTriangle size={10} /> Platform sender disabled · all school email blocked
            </span>
          ) : quotaUnreadable ? (
            /* The school counter could not be read, so every platform send
               for this school is refused. The grey "allowance unknown" pill
               belongs to a school whose sender still works; this one's does
               not, so it must say blocked. */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              <AlertTriangle size={10} /> Platform sender blocked · notification counter unreadable
            </span>
          ) : globalBlocked ? (
            /* The shared bucket is disabled, inconsistent, unreadable or
               exhausted: every school is blocked, no matter how much of its
               own notification allowance is left. Saying "8 of 10 left
               today" here would contradict the refusal the next send gets. */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              <AlertTriangle size={10} /> Platform sender blocked · shared daily limit {globalDisabled ? 'switched off' : globalInconsistent ? 'record inconsistent' : globalUnreadable ? 'unreadable' : 'reached'}
            </span>
          ) : quotaExhausted ? (
            /* This school's own notification allowance is used up: every
               announcement/reminder/digest/alert is refused today (account,
               security and payment mail still sends). The grey fallback
               below would render "0 of 10 left today" in the same colours
               and weight as the healthy "10 of 10" — indistinguishable
               while sending is blocked. So this state gets its own badge. */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              <AlertTriangle size={10} /> Platform sender · notification allowance used up
            </span>
          ) : (
            /* the allowance is shown whenever the limit is a number; when the
               server did not report one it says unknown instead of inventing
               "10 of 10" (F13). */
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 bg-slate-100 border border-slate-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
              Platform sender{quotaKnown ? ` · ${quota.remaining} of ${quotaLimit} notifications left today` : quotaLimit !== null ? ' · allowance unknown today' : ''}
            </span>
          )
        ) : hasRecentFailure ? (
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-red-700 bg-red-50 border border-red-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
            <AlertTriangle size={10} /> Custom SMTP failed — sends blocked
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5 flex-shrink-0 max-w-full">
            <CheckCircle2 size={10} /> Custom SMTP active
          </span>
        )}
      </div>

      {/* The consequence of a blocked/disabled/exhausted platform sender, in
          plain words — without these the badge above is the only mention
          (F3/F14/F15). Same markup and classes as each other, so the card's
          layout at 320px is unchanged. */}
      {usingPlatform && quotaInconsistent && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">The Msingi platform sender is refusing notifications for this school because its daily allowance record is inconsistent (more than one counter exists for today), so no announcements, reminders, digests or alerts can be sent through it until the record is repaired.</p>
            <p className="mt-1 text-red-700">Account, security and payment emails are not counted against this allowance and still send (they can still be stopped by the shared platform limit). Configure custom SMTP in this card and turn it on, or contact support to have the allowance record repaired.</p>
          </div>
        </div>
      )}

      {usingPlatform && platformDisabled && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">The Msingi platform sender is disabled for school email (daily allowance 0), so no school email can be sent until this school has its own SMTP.</p>
            <p className="mt-1 text-red-700">Configure your own SMTP server in this card and turn it on — nothing else is needed. Account, security and payment email is blocked too while the sender is off.</p>
          </div>
        </div>
      )}

      {/* F15: "0 of N left today" on its own named a number and nothing else —
          no consequence, no remedy, and no hint that the cap is removable. */}
      {usingPlatform && quotaUnreadable && !globalBlocked && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">This school's daily notification allowance could not be read, so the Msingi platform sender is refusing notifications for this school until the counter can be checked. Account, security and payment emails are not counted against it and still send (they can still be stopped by the shared platform limit).</p>
            <p className="mt-1 text-red-700">Configure custom SMTP in this card and turn it on, or contact support to have the allowance counter repaired.</p>
          </div>
        </div>
      )}

      {usingPlatform && globalBlocked && !platformDisabled && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">{globalBlockedTitle}</p>
            <p className="mt-1 text-red-700">Configure custom SMTP in this card and turn it on — your school's email then bypasses the shared limit entirely.</p>
          </div>
        </div>
      )}

      {usingPlatform && quotaExhausted && !globalBlocked && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">{exhaustedHeadline}</p>
            <p className="mt-1 text-red-700">Configure custom SMTP in this card and turn it on — that removes both this cap and the shared platform limit for your school.</p>
          </div>
        </div>
      )}

      {/* Upsell hidden in the kill-switch state: the operator deliberately
          disabled the platform sender, so a "no daily cap" paid offer
          there reads as a false promise. In every other platform state
          it is the remedy next to the red banner. */}
      {usingPlatform && !platformDisabled && (
        <div className="flex items-start gap-2 text-xs bg-indigo-50 border border-indigo-200 rounded-lg px-3 py-2 text-indigo-900">
          <Mail size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">Need unlimited email? For KES 1,000/month we set up dedicated Cloudflare email sending on your own school domain — no daily cap, and your messages stop going through the shared platform sender.</p>
            <p className="mt-1">To activate it, email <a href="mailto:sales@msingi.io" className={`font-semibold underline rounded-sm ${SMTP_FOCUS}`}>sales@msingi.io</a> — or configure your own SMTP server below.</p>
          </div>
        </div>
      )}

      {hasRecentFailure && (
        <div className="flex items-start gap-2 text-xs bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-red-700">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-medium">Your custom SMTP failed on its last attempted send. Msingi does not send through the platform sender when you have your own SMTP — so this message was not delivered.</p>
            <p className="mt-0.5 text-red-700">
              {school.smtpLastError}
              {school.smtpLastErrorAt ? ` · ${new Date(school.smtpLastErrorAt).toLocaleString()}` : ''}
            </p>
            {/* F12: name the button as it is actually labelled ("Test"), and
                do not promise an outcome the client cannot deliver — a
                successful Test does NOT clear this banner (only a fresh save
                or a real send through the school's SMTP does), so the copy
                must not claim it does. text-red-700 rather than red-600:
                4.41:1 became 5.93:1 on this banner's own red-50 (F7). */}
            <p className="mt-1 text-red-700">Check the host/port/credentials above, then save — saving clears this banner. "Test" below sends a test email to check the connection; the banner also clears once a real school email goes out through your custom SMTP.</p>
          </div>
        </div>
      )}

      {/* Recent failures — the history behind the badge above */}
      {failureRows.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wider">Recent email failures · last 30 days</p>
          {!school.smtpEnabled && (
            <p className="text-[11px] text-slate-500">
              Custom SMTP is currently off
              {quotaInconsistent
                ? ' and the Msingi platform sender is refusing notifications for this school (its daily allowance record is inconsistent) — no announcements, reminders, digests or alerts are being sent; account, security and payment emails still send.'
                : platformDisabled
                ? ' and the Msingi platform sender is disabled for school email (daily allowance 0) — no school email is being sent.'
                : quotaUnreadable
                ? ' and the Msingi platform sender is refusing notifications for this school (its daily allowance could not be read) — no announcements, reminders, digests or alerts are being sent; account, security and payment emails still send.'
                : globalBlocked
                ? ' and the Msingi platform sender is refusing all email platform-wide (the shared daily limit is disabled, used up or unreadable) — no school email is being sent.'
                : ` — mail is sent via the Msingi platform sender, which allows ${quotaLimit === null ? 'only a limited number of' : `only ${quotaLimit}`} notification emails per school per day (account, security and payment emails are not counted against it and still send).`}
            </p>
          )}
          {failureRows.slice(0, 5).map(f => (
            <div key={f.id} className="text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 space-y-0.5">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-medium text-slate-700 truncate">{f.subject || '(no subject)'}</span>
                {/* F5: the repeat count is the most useful number in the row
                    and was rendering at 3.86:1 (10px, slate-500 on slate-200).
                    slate-700 on slate-200 measures 8.4:1. */}
                {f.count > 1 && (
                  <span className="flex-shrink-0 text-[10px] font-semibold text-slate-700 bg-slate-200 rounded-full px-1.5 py-0.5">{f.count}×</span>
                )}
                {/* F4: one failure treatment for every `via` — a pill that means
                    "this send FAILED through the platform account" must not look
                    like a benign informational label. */}
                <span className={`flex-shrink-0 text-[10px] font-medium rounded-full px-1.5 py-0.5 ${VIA_PILL}`}>
                  {VIA_LABEL[f.via] || f.via}
                </span>
              </div>
              {/* F6: the timestamp is the whole "when did this break" signal
                  and was 2.45:1 (slate-400 on slate-50). red-700/slate-600 on
                  slate-50 measure 6.18:1 / 7.24:1. */}
              <p className="text-red-700 truncate" title={f.error}>{f.error}</p>
              <p className="text-slate-600">{f.lastAt ? new Date(f.lastAt).toLocaleString() : ''}</p>
            </div>
          ))}
        </div>
      )}

      {/* Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div initial={{ opacity:0, y:-4 }} animate={{ opacity:1, y:0 }} exit={{ opacity:0 }}
            className={`flex items-center gap-2 text-sm px-3 py-2 rounded-lg border ${toast.ok ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'}`}
          >
            {toast.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
            {toast.text}
            <button type="button" onClick={() => setToast(null)} aria-label="Dismiss" title="Dismiss" className={`ml-auto opacity-60 hover:opacity-100 ${SMTP_FOCUS}`}><X size={11} /></button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Description */}
      {/* Description — states the truth for THIS school's state. When the
          platform sender is disabled it must not promise a working one, and
          it never suggests the platform sender is used once a school has its
          own SMTP. slate-500 not slate-400: 2.56:1 on white was not
          readable at 12px. */}
      <p className="text-xs text-slate-500 leading-relaxed">
        {usingPlatform ? (
          quotaInconsistent
            ? 'Your school has no custom SMTP, and the Msingi platform sender is refusing notifications for this school because its daily allowance record is inconsistent — so no announcements, reminders, digests or alerts are being sent through it. Account, security and payment emails still send. '
            : platformDisabled
            ? 'Your school has no custom SMTP and the Msingi platform sender is disabled for school email (daily allowance 0), so no school email is being sent. '
            : quotaUnreadable
            ? 'Your school has no custom SMTP, and the Msingi platform sender is refusing notifications for this school because its daily allowance could not be read — so no announcements, reminders, digests or alerts are being sent through it. Account, security and payment emails still send. '
            : globalBlocked
            ? 'Your school has no custom SMTP, and the Msingi platform sender is currently refusing all email platform-wide because the shared daily limit is disabled, used up or unreadable — so no school email is being sent through it. '
            : <>Your school has no custom SMTP, so Msingi sends school email from <span className="font-medium text-slate-600">support@msingi.io</span> with your school name as the display name — limited to {quotaLimit === null ? 'a small number of' : quotaLimit} notification emails per school per UTC day{quotaKnown ? <> ({quota.remaining} left today)</> : ''}. Account, security and payment emails are not counted against it and still send. </>
        ) : (
          'When custom SMTP is on it is the only sender Msingi uses: if it is unreachable the email is not delivered, the failure is listed below, and the platform sender is never used as a fallback. '
        )}
        Configure your own SMTP server to send from <span className="font-medium text-slate-600">noreply@yourschool.ke</span> or any address you control.
      </p>

      {/* Enable toggle (F9): role="switch" + aria-checked expose the on/off
          state to assistive tech, and aria-labelledby gives it the visible
          label text as its accessible name — the state used to be conveyed
          by colour and knob position only. The <label> wrapper is kept so a
          pointer user can still hit the text to toggle. */}
      <label className="flex items-center gap-3 cursor-pointer select-none">
        <button
          type="button"
          role="switch"
          aria-checked={f.smtpEnabled}
          aria-labelledby={toggleLabelId}
          onClick={() => set('smtpEnabled', !f.smtpEnabled)}
          className={`relative w-9 h-5 rounded-full transition-colors ${f.smtpEnabled ? 'bg-violet-600' : 'bg-slate-200'} ${SMTP_FOCUS}`}
        >
          <span aria-hidden="true" className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white shadow transition-transform ${f.smtpEnabled ? 'translate-x-4' : ''}`} />
        </button>
        <span id={toggleLabelId} className="text-sm font-medium text-slate-700">Use custom SMTP for school emails</span>
      </label>

      {/* Config fields — always visible so admin can pre-fill before enabling */}
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <SmtpField label="From name">
            <input value={f.smtpFromName} onChange={e => set('smtpFromName', e.target.value)}
              className={`${iCls()} ${SMTP_FOCUS}`} placeholder="Greenwood" />
          </SmtpField>
          <SmtpField label="From email address">
            <input type="email" value={f.smtpFromEmail} onChange={e => set('smtpFromEmail', e.target.value)}
              className={`${iCls()} ${SMTP_FOCUS}`} placeholder="a@sch.ke" />
          </SmtpField>
        </div>

        <SmtpField label="SMTP host">
          <input value={f.smtpHost} onChange={e => set('smtpHost', e.target.value)}
            className={`${iCls()} ${SMTP_FOCUS}`} placeholder="mail.yourschool.ke" />
        </SmtpField>

        <div className="grid grid-cols-2 gap-3">
          <SmtpField label="Port">
            <select value={f.smtpPort} onChange={e => set('smtpPort', Number(e.target.value))} className={`${iCls()} ${SMTP_FOCUS}`}>
              {PORTS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </SmtpField>
          <SmtpField label="Security">
            <select value={f.smtpSecure ? 'ssl' : 'starttls'}
              onChange={e => set('smtpSecure', e.target.value === 'ssl')} className={`${iCls()} ${SMTP_FOCUS}`}>
              <option value="starttls">STARTTLS (port 587)</option>
              <option value="ssl">SSL/TLS (port 465)</option>
            </select>
          </SmtpField>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <SmtpField label="SMTP username">
            <input value={f.smtpUser} onChange={e => set('smtpUser', e.target.value)}
              className={`${iCls()} ${SMTP_FOCUS}`} placeholder="a@x.com" autoComplete="off" />
          </SmtpField>
          <SmtpField label={school.smtpPassSaved ? 'Password (saved — leave blank to keep)' : 'Password'}>
            <input type="password" value={f.smtpPass}
              onChange={e => set('smtpPass', e.target.value)}
              className={`${iCls()} ${SMTP_FOCUS}`} placeholder={school.smtpPassSaved ? PASS_PLACEHOLDER : 'Password'}
              autoComplete="new-password" />
          </SmtpField>
        </div>
      </div>

      {/* Test connection */}
      <div className="pt-1 border-t border-slate-100 space-y-2">
        <div className="flex items-center gap-2">
          <SmtpField label="Send test email to" className="flex-1 min-w-0">
            <input value={f.sendTo} onChange={e => set('sendTo', e.target.value)}
              type="email" className={`${iCls()} ${SMTP_FOCUS}`} placeholder={f.smtpUser || 'admin@sch.ke'} />
          </SmtpField>
          <div className="pt-5 flex-shrink-0">
            <button
              type="button"
              onClick={() => { setTestMsg(null); testConn(); }}
              disabled={testing || !f.smtpHost || !f.smtpUser}
              className={`flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 transition whitespace-nowrap ${SMTP_FOCUS}`}
            >
              {testing ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
              {testing ? 'Testing…' : 'Test'}
            </button>
          </div>
        </div>
        <AnimatePresence>
          {testMsg && (
            <motion.p initial={{ opacity:0 }} animate={{ opacity:1 }} exit={{ opacity:0 }}
              className={`text-xs px-3 py-2 rounded-lg border ${testMsg.ok ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'}`}
            >
              {testMsg.ok ? '✅' : '❌'} {testMsg.text}
            </motion.p>
          )}
        </AnimatePresence>
      </div>

      {/* Actions (F1): the row used to be a single non-wrapping line, and even at
          its old widths — Save (185px) + Retry (79px) + Remove (97px) +
          2×8px — it overflowed a 230px column at 320px, pushing "Remove"
          past the card's right edge and past the viewport with no way to
          scroll to it. Naming the second button for what it does
          ("Re-check connection", ~170px — still narrower than Save's 185px)
          makes that worse, so the row wraps, and whitespace-nowrap keeps any
          one button from being squeezed below its label. */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {dirty && (
          <p className="w-full text-[11px] font-medium text-amber-700">Unsaved changes — use "Save SMTP settings" to apply them.</p>
        )}
        <button
          type="button"
          onClick={() => save()}
          disabled={saving}
          className={`flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition whitespace-nowrap ${SMTP_FOCUS}`}
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {saving ? 'Saving…' : 'Save SMTP settings'}
        </button>
        {hasSavedConfig && (
          <>
            <button
              type="button"
              onClick={() => { setTestMsg(null); retryConn(); }}
              disabled={retrying}
              title="Clear the cached SMTP connection so the next email re-checks your configuration"
              className={`flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-800 px-3 py-2 rounded-lg hover:bg-slate-50 transition whitespace-nowrap ${SMTP_FOCUS}`}
            >
              {retrying ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
              {retrying ? 'Re-checking…' : 'Re-check connection'}
            </button>
            {/* F11: the confirmation has to state the irreversible cost — the
                stored host/port/user/encrypted password are gone and must be
                re-entered by hand — not only which sender school email uses
                afterwards. */}
            <button
              type="button"
              onClick={() => { if (window.confirm(removeConfirmText)) remove(); }}
              disabled={removing}
              className={`flex items-center gap-1.5 text-sm font-medium text-red-600 hover:text-red-700 px-3 py-2 rounded-lg hover:bg-red-50 transition whitespace-nowrap ${SMTP_FOCUS}`}
            >
              {removing ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
              Remove
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ACADEMIC YEARS SECTION
   Full academic year lifecycle manager embedded in the School tab.
   Lists all years with status badges, allows creating draft years,
   editing term dates, and transitioning to a new active year.
   ══════════════════════════════════════════════════════════════ */
const STATUS_META = {
  active: { label: 'Active',  cls: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200' },
  draft:  { label: 'Draft',   cls: 'bg-slate-50  text-slate-500  ring-1 ring-slate-200'  },
  locked: { label: 'Locked',  cls: 'bg-amber-50  text-amber-700  ring-1 ring-amber-200'  },
};

function YearStatusBadge({ status }) {
  const m = STATUS_META[status] ?? STATUS_META.draft;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${m.cls}`}>
      {status === 'active' && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />}
      {status === 'locked' && <Lock size={9} />}
      {m.label}
    </span>
  );
}

function AcademicYearsSection({ schoolId }) {
  const patchSchool = useAuthStore(s => s.patchSchool);
  const qc = useQueryClient();
  const [toast, setToast]             = useState(null);
  const [showNew, setShowNew]         = useState(false);
  const [editingId, setEditingId]     = useState(null);   // yearId being edited
  const [transitioning, setTransitioning] = useState(false); // confirm dialog

  // ── New year form state ──────────────────────────────────────
  const [newName, setNewName]         = useState('');
  const [newStart, setNewStart]       = useState('');
  const [newEnd, setNewEnd]           = useState('');
  const [newTermCount, setNewTermCount] = useState(3);

  // ── Transition confirmation ──────────────────────────────────
  const [transTarget, setTransTarget] = useState(null); // year object
  const [transReason, setTransReason] = useState('');

  const { data: years = [], isLoading, error } = useQuery({
    queryKey: ['academic-years'],
    queryFn:  () => academicConfigApi.years.list().then(r => r.data ?? r),
    staleTime: 30_000,
  });

  const activeYear = years.find(y => y.status === 'active');
  const draftYears = years.filter(y => y.status === 'draft');

  const invalidate = () => qc.invalidateQueries({ queryKey: ['academic-years'] });

  // ── Create ──────────────────────────────────────────────────
  const createMut = useMutation({
    mutationFn: (data) => academicConfigApi.years.create(data),
    onSuccess: () => {
      invalidate(); setShowNew(false); setNewName(''); setNewStart(''); setNewEnd(''); setNewTermCount(3);
      setToast({ msg: 'Academic year created.', type: 'success' });
    },
    onError: (err) => setToast({ msg: err?.message ?? 'Failed to create academic year.', type: 'error' }),
  });

  // Plain function, not a form-submit handler — see the JSX below for why:
  // this whole panel used to be a real <form>, but it renders inside
  // SchoolTab's own outer <form> (wrapping the whole School Info tab).
  // Nested <form> elements are invalid HTML; React warns about it
  // (validateDOMNesting) but still renders both, and the click on this
  // inner form's submit button was reaching the browser's native form
  // submission before/alongside React's onSubmit handler — reproduced
  // live as a full page reload on every click, so createMut.mutate()
  // never ran and no draft year was ever created, silently. Converting
  // this panel to a plain <div> with a real button + onClick removes the
  // nested form entirely rather than working around it.
  function handleCreate() {
    if (!newName.trim() || !newStart || !newEnd) return;
    // Raised directly: a year created here showed no terms at all in Exams'
    // term filter (and, by the same shape mismatch, would have in Finance's
    // AcademicPeriodPicker/FeeStructureTab and Students' term filter too) —
    // every one of those reads `t.id`/`t.name`, the shape _seedBaseData
    // (platform.js) has always used for the one auto-provisioned year every
    // school starts with. This editor's own `term`/`label` fields are kept
    // (updateTermDate below still keys edits off `t.term`), but `id`/`name`
    // are now included on every term too, so a year created or edited here
    // works everywhere else in the app the exact same way the seeded year
    // already does — not a second, incompatible schema.
    const terms = Array.from({ length: newTermCount }, (_, i) => ({
      id: crypto.randomUUID(), name: `Term ${i + 1}`,
      term: i + 1, label: `Term ${i + 1}`, startDate: '', endDate: '',
    }));
    createMut.mutate({ name: newName.trim(), startDate: newStart, endDate: newEnd, terms });
  }

  // ── Delete ──────────────────────────────────────────────────
  const deleteMut = useMutation({
    mutationFn: (id) => academicConfigApi.years.remove(id),
    onSuccess: () => { invalidate(); setToast({ msg: 'Academic year deleted.', type: 'success' }); },
    onError: (err) => setToast({ msg: err?.message ?? 'Failed to delete academic year.', type: 'error' }),
  });

  // ── Inline term-date edit ────────────────────────────────────
  const [editTerms, setEditTerms] = useState({});  // yearId → terms[]
  const [savingTerms, setSavingTerms] = useState(null);

  function startEdit(year) {
    const yid = year.id || year._id;
    setEditingId(yid);
    // Normalise terms — assign term number + default label for any legacy docs
    // that are missing these fields so the editor always has valid data to work with.
    // Also preserve (or backfill) `id`/`name` — see handleCreate's own comment:
    // dropping these here, as this used to, would silently rewrite an
    // already-correct year's terms into the shape Exams/Finance/Students all
    // fail to read the moment its dates were next edited via this panel.
    const normalised = (year.terms ?? []).map((t, idx) => ({
      id:        t.id         ?? crypto.randomUUID(),
      name:      t.name       || t.label || `Term ${t.term ?? (idx + 1)}`,
      term:      t.term      ?? (idx + 1),
      label:     t.label     || t.name || `Term ${t.term ?? (idx + 1)}`,
      startDate: t.startDate ?? '',
      endDate:   t.endDate   ?? '',
    }));
    setEditTerms(prev => ({ ...prev, [yid]: normalised }));
  }
  function cancelEdit() { setEditingId(null); }

  async function saveTerms(year) {
    const yid = year.id || year._id;
    setSavingTerms(yid);
    try {
      await academicConfigApi.years.update(yid, { terms: editTerms[yid] ?? [] });
      invalidate();
      setEditingId(null);
      setToast({ msg: 'Term dates saved.', type: 'success' });
    } catch (err) {
      setToast({ msg: err?.message ?? 'Failed to save term dates.', type: 'error' });
    } finally { setSavingTerms(null); }
  }

  function updateTermDate(yid, termNum, field, val) {
    setEditTerms(prev => {
      const terms = (prev[yid] ?? []).map(t =>
        t.term === termNum ? { ...t, [field]: val } : t
      );
      return { ...prev, [yid]: terms };
    });
  }

  // ── Transition ───────────────────────────────────────────────
  const transMut = useMutation({
    mutationFn: (data) => academicConfigApi.transition(data),
    onSuccess: (res) => {
      // Keep the auth-store session in sync so every module that reads
      // session.school.academicYear (Lessons subtitle, StudentDashboard,
      // FeeStructureSlideOver default year, etc.) reflects the new year
      // immediately — without requiring a logout/login.
      const newYearName = res?.data?.activatedYear?.name;
      if (newYearName) patchSchool({ academicYear: newYearName });
      invalidate();
      qc.invalidateQueries({ queryKey: ['settings'] });
      qc.invalidateQueries({ queryKey: ['school'] });
      setTransitioning(false);
      setTransTarget(null);
      setTransReason('');
      setToast({ msg: `Switched to ${newYearName ?? 'new academic year'} — all modules updated.`, type: 'success' });
    },
    onError: (err) => setToast({ msg: err?.message ?? 'Year transition failed.', type: 'error' }),
  });

  if (isLoading) return (
    <div className="py-6 flex items-center justify-center gap-2 text-slate-400 text-sm">
      <Loader2 size={16} className="animate-spin" /> Loading academic years…
    </div>
  );

  if (error) return (
    <div className="py-4 flex items-center gap-2 text-red-500 text-sm">
      <AlertCircle size={14} /> Failed to load academic years
    </div>
  );

  return (
    <div className="space-y-4">
      {/* ── Feedback toast ──────────────────────────────────── */}
      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      {/* ── Header ──────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <CalendarDays size={14} className="text-slate-400" />
          <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Academic Years</span>
        </div>
        <button
          type="button"
          onClick={() => setShowNew(v => !v)}
          className="flex items-center gap-1.5 text-xs font-medium text-indigo-600 hover:text-indigo-700 hover:bg-indigo-50 px-2.5 py-1 rounded-md transition"
        >
          <PlusCircle size={13} />
          New year
        </button>
      </div>

      {/* ── Create new year form ────────────────────────────── */}
      <AnimatePresence>
        {showNew && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div
              className="border border-indigo-100 rounded-xl bg-indigo-50/40 p-4 space-y-3"
            >
              <p className="text-xs font-semibold text-indigo-700">New Academic Year</p>
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-3 sm:col-span-1">
                  <label className="block text-[10px] text-slate-500 mb-1">Year name *</label>
                  <input
                    value={newName}
                    onChange={e => setNewName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleCreate(); } }}
                    placeholder="e.g. 2026-2027"
                    required
                    className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                  />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Start date *</label>
                  <input type="date" value={newStart} onChange={e => setNewStart(e.target.value)} required
                    className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">End date *</label>
                  <input type="date" value={newEnd} onChange={e => setNewEnd(e.target.value)} required
                    className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                </div>
                <div>
                  <label className="block text-[10px] text-slate-500 mb-1">Terms per year</label>
                  <select value={newTermCount} onChange={e => setNewTermCount(Number(e.target.value))}
                    className="w-full text-sm border border-slate-200 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400">
                    <option value={2}>2 terms</option>
                    <option value={3}>3 terms</option>
                    <option value={4}>4 terms</option>
                  </select>
                </div>
              </div>
              <div className="flex gap-2 pt-1">
                <button type="button" onClick={handleCreate} disabled={createMut.isPending}
                  className="flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold px-3 py-1.5 rounded-lg transition">
                  {createMut.isPending ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                  Create draft year
                </button>
                <button type="button" onClick={() => setShowNew(false)}
                  className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg transition">
                  Cancel
                </button>
              </div>
              {createMut.isError && (
                <p className="text-xs text-red-600 flex items-center gap-1">
                  <AlertCircle size={11} /> {createMut.error?.message ?? 'Failed to create year'}
                </p>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Year list ───────────────────────────────────────── */}
      {years.length === 0 ? (
        <div className="text-center py-8 text-slate-400 text-sm">
          No academic years yet — click <strong>New year</strong> to add one.
        </div>
      ) : (
        <div className="space-y-2">
          {[...years].sort((a, b) => {
            const ord = { active: 0, draft: 1, locked: 2 };
            return (ord[a.status] ?? 3) - (ord[b.status] ?? 3) || a.name.localeCompare(b.name);
          }).map(year => {
            const yid     = year.id || year._id;
            const isEditing = editingId === yid;
            const terms   = isEditing ? (editTerms[yid] ?? []) : (year.terms ?? []);
            const isLocked = year.status === 'locked';

            return (
              <div key={yid} className={`rounded-xl border transition ${
                year.status === 'active' ? 'border-emerald-200 bg-emerald-50/30' :
                year.status === 'locked' ? 'border-amber-100 bg-amber-50/20' :
                'border-slate-200 bg-white'
              }`}>
                {/* Year header row */}
                <div className="flex items-center gap-3 px-4 py-2.5">
                  <CalendarDays size={13} className={
                    year.status === 'active' ? 'text-emerald-500' :
                    year.status === 'locked' ? 'text-amber-500' : 'text-slate-400'
                  } />
                  <span className="text-sm font-semibold text-slate-800 flex-1">{year.name}</span>
                  <YearStatusBadge status={year.status} />
                  {!isLocked && (
                    <button type="button"
                      onClick={() => isEditing ? cancelEdit() : startEdit(year)}
                      className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700 transition"
                      title={isEditing ? 'Cancel editing' : 'Edit term dates'}>
                      {isEditing ? <X size={13} /> : <Pencil size={13} />}
                    </button>
                  )}
                  {year.status === 'draft' && (
                    <button type="button"
                      onClick={() => { if (window.confirm(`Delete draft year "${year.name}"? This cannot be undone.`)) deleteMut.mutate(yid); }}
                      disabled={deleteMut.isPending}
                      className="p-1 rounded hover:bg-red-50 text-slate-300 hover:text-red-500 transition"
                      title="Delete draft year">
                      <Trash2 size={13} />
                    </button>
                  )}
                  {year.status === 'locked' && (
                    <span title="Permanently locked — part of the academic record" className="p-1 text-amber-300">
                      <Lock size={13} />
                    </span>
                  )}
                </div>

                {/* Term dates — always show; editable when not locked */}
                {terms.length > 0 && (
                  <div className="px-4 pb-3 space-y-1.5 border-t border-slate-100">
                    {isEditing && (
                      <p className="pt-2 text-[10px] text-slate-400">Edit term names, start and end dates — these appear on report cards and invoices.</p>
                    )}
                    <div className={isEditing ? 'pt-1 space-y-3' : 'pt-2 space-y-1.5'}>
                      {terms.map((t, idx) => {
                        const termNum = t.term ?? (idx + 1);
                        const fallbackLabel = `Term ${termNum}`;
                        const editRow = editTerms[yid]?.find(x => (x.term ?? -1) === termNum) ?? editTerms[yid]?.[idx];
                        return (
                        <div key={t.term ?? idx}>
                          {isEditing ? (
                            /* ── Edit mode: name input + date pickers ── */
                            <div className="space-y-1">
                              <div>
                                <label className="block text-[9px] text-slate-400 mb-0.5">Term name</label>
                                <input
                                  value={editRow?.label ?? t.label ?? fallbackLabel}
                                  onChange={e => updateTermDate(yid, termNum, 'label', e.target.value)}
                                  placeholder={fallbackLabel}
                                  className="w-full text-xs font-semibold border border-indigo-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-indigo-400 bg-indigo-50/40"
                                />
                              </div>
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="block text-[9px] text-slate-400 mb-0.5">Start date</label>
                                  <input type="date" value={editRow?.startDate ?? t.startDate ?? ''}
                                    onChange={e => updateTermDate(yid, termNum, 'startDate', e.target.value)}
                                    className="w-full text-xs border border-slate-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
                                </div>
                                <div>
                                  <label className="block text-[9px] text-slate-400 mb-0.5">End date</label>
                                  <input type="date" value={editRow?.endDate ?? t.endDate ?? ''}
                                    onChange={e => updateTermDate(yid, termNum, 'endDate', e.target.value)}
                                    className="w-full text-xs border border-slate-200 rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-indigo-400" />
                                </div>
                              </div>
                            </div>
                          ) : (
                            /* ── View mode ── */
                            <div className="grid grid-cols-[100px_1fr_1fr] gap-2 items-center">
                              <span className="text-[11px] font-semibold text-slate-600">{t.label || fallbackLabel}</span>
                              <span className="text-xs text-slate-500">{t.startDate || <span className="text-slate-300 italic">not set</span>}</span>
                              <span className="text-xs text-slate-500">{t.endDate   || <span className="text-slate-300 italic">not set</span>}</span>
                            </div>
                          )}
                        </div>
                        );
                      })}
                    </div>
                    {isEditing && (
                      <div className="flex gap-2 pt-1">
                        <button type="button"
                          onClick={() => saveTerms(year)}
                          disabled={savingTerms === yid}
                          className="flex items-center gap-1 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-semibold px-3 py-1.5 rounded-lg transition">
                          {savingTerms === yid ? <Loader2 size={11} className="animate-spin" /> : <Check size={11} />}
                          Save terms
                        </button>
                        <button type="button" onClick={cancelEdit}
                          className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg transition">
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* Activate button for draft years */}
                {year.status === 'draft' && (
                  <div className="px-4 pb-3">
                    <button
                      type="button"
                      onClick={() => { setTransTarget(year); setTransitioning(true); }}
                      className="flex items-center gap-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-700 hover:bg-indigo-50 px-3 py-1.5 rounded-lg border border-indigo-200 transition"
                    >
                      <ChevronRight size={12} />
                      Start this academic year
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* ── Transition confirmation dialog ──────────────────── */}
      <AnimatePresence>
        {transitioning && transTarget && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          >
            <motion.div
              initial={{ scale: 0.95, y: 20 }}
              animate={{ scale: 1, y: 0 }}
              exit={{ scale: 0.95, y: 20 }}
              className="bg-white rounded-2xl shadow-2xl w-full max-w-md p-6 space-y-4"
            >
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-amber-50">
                  <Archive size={20} className="text-amber-600" />
                </div>
                <div>
                  <h3 className="font-semibold text-slate-800">Start New Academic Year</h3>
                  <p className="text-xs text-slate-500 mt-0.5">This action is permanent and cannot be reversed.</p>
                </div>
              </div>

              <div className="bg-slate-50 rounded-xl p-4 space-y-2 text-sm">
                {activeYear ? (
                  <div className="flex items-start gap-2 text-slate-600">
                    <Lock size={14} className="mt-0.5 text-amber-500 shrink-0" />
                    <span>
                      <strong>{activeYear.name}</strong> will be <strong>permanently locked</strong>.
                      All grades, exams and report cards for this year will be frozen.
                    </span>
                  </div>
                ) : (
                  <div className="flex items-start gap-2 text-slate-500">
                    <Info size={14} className="mt-0.5 shrink-0" />
                    <span>There is no currently active year — only the new year will be activated.</span>
                  </div>
                )}
                <div className="flex items-start gap-2 text-slate-600">
                  <CheckCircle2 size={14} className="mt-0.5 text-emerald-500 shrink-0" />
                  <span>
                    <strong>{transTarget.name}</strong> will become the active academic year.
                    Term dates will be synced school-wide.
                  </span>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1.5">Reason (optional)</label>
                <input
                  value={transReason}
                  onChange={e => setTransReason(e.target.value)}
                  placeholder="e.g. End of 2025/2026 academic year"
                  className="w-full text-sm border border-slate-200 rounded-xl px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                />
              </div>

              {transMut.isError && (
                <p className="text-xs text-red-600 flex items-center gap-1">
                  <AlertCircle size={11} />
                  {transMut.error?.response?.data?.message ?? 'Transition failed — please try again'}
                </p>
              )}

              <div className="flex gap-3 pt-1">
                <button
                  type="button"
                  onClick={() => transMut.mutate({ targetYearId: transTarget.id || transTarget._id, reason: transReason || undefined })}
                  disabled={transMut.isPending}
                  className="flex-1 flex items-center justify-center gap-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-semibold px-4 py-2.5 rounded-xl transition"
                >
                  {transMut.isPending ? <Loader2 size={14} className="animate-spin" /> : <Archive size={14} />}
                  {activeYear ? 'Lock current & activate new year' : 'Activate year'}
                </button>
                <button
                  type="button"
                  onClick={() => { setTransitioning(false); setTransTarget(null); setTransReason(''); transMut.reset(); }}
                  className="px-4 py-2.5 text-sm font-medium text-slate-600 hover:text-slate-800 rounded-xl hover:bg-slate-100 transition"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ACCOUNT TAB
   ══════════════════════════════════════════════════════════════ */
function AccountTab() {
  const patchUser   = useAuthStore(s => s.patchUser);
  const user        = useAuthStore(s => s.session?.user);
  const [name, setName] = useState(user?.name ?? '');
  const [pwForm, setPwForm] = useState({ current: '', next: '', confirm: '' });
  const [pwVisible, setPwVisible] = useState(false);
  const [toast, setToast] = useState(null);
  const [pwError, setPwError] = useState('');

  const { data: crData } = useQuery({
    queryKey: ['settings', 'custom-roles'],
    queryFn:  () => settingsApi.customRoles.list(),
    staleTime: 120_000,
  });
  const customRoles = crData?.data ?? [];

  const { data: schoolData } = useQuery({
    queryKey: ['settings', 'school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 120_000,
  });
  const roleLabels = schoolData?.data?.roleLabels ?? {};

  const { mutate: saveName, isPending: savingName } = useMutation({
    mutationFn: () => settingsApi.update({ name }),
    onSuccess: () => {
      patchUser({ name });
      setToast({ msg: 'Display name updated.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save name.', type: 'error' }),
  });

  const { mutate: changePassword, isPending: changingPw } = useMutation({
    mutationFn: () => settingsApi.update({ currentPassword: pwForm.current, newPassword: pwForm.next }),
    onSuccess: () => {
      setPwForm({ current: '', next: '', confirm: '' });
      setToast({ msg: 'Password updated successfully.', type: 'success' });
      setPwError('');
    },
    onError: err => setToast({ msg: err?.message ?? 'Password change failed.', type: 'error' }),
  });

  function submitPw(e) {
    e.preventDefault();
    if (pwForm.next !== pwForm.confirm) {
      setPwError('New passwords do not match.');
      return;
    }
    if (pwForm.next.length < 8) {
      setPwError('New password must be at least 8 characters.');
      return;
    }
    setPwError('');
    changePassword();
  }

  return (
    <div className="max-w-md space-y-4">
      {/* Toast */}
      <div className="h-8 flex items-center">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>

      {/* Who you are */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center">
            <User size={18} className="text-slate-400" />
          </div>
          <div>
            <p className="text-sm font-semibold text-slate-800">{user?.name ?? user?.email ?? '—'}</p>
            <p className="text-xs text-slate-400">{user?.email}</p>
          </div>
          <RolePill role={user?.role} customRoles={customRoles} roleLabels={roleLabels} />
        </div>
      </div>

      {/* Display name */}
      <form
        onSubmit={e => { e.preventDefault(); saveName(); }}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
          <User size={14} className="text-slate-400" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Display Name</h3>
        </div>
        <FField label="Your name">
          <input value={name} onChange={e => setName(e.target.value)} className={iCls()} required />
        </FField>
        <button
          type="submit"
          disabled={savingName || !name.trim() || name === (user?.name ?? '')}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
        >
          {savingName ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {savingName ? 'Saving…' : 'Update name'}
        </button>
      </form>

      {/* Change password */}
      <form
        onSubmit={submitPw}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
      >
        <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
          <Lock size={14} className="text-slate-400" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Change Password</h3>
          <button
            type="button"
            onClick={() => setPwVisible(v => !v)}
            className="ml-auto text-slate-400 hover:text-slate-600 transition"
          >
            {pwVisible ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        </div>

        {pwError && (
          <div className="flex items-center gap-2 bg-red-50 text-red-700 text-sm px-3 py-2 rounded-lg border border-red-200">
            <AlertTriangle size={13} />{pwError}
          </div>
        )}

        {[
          { label: 'Current password', key: 'current', minLength: 1 },
          { label: 'New password',     key: 'next',    minLength: 8 },
          { label: 'Confirm new password', key: 'confirm', minLength: 8 },
        ].map(({ label, key, minLength }) => (
          <FField key={key} label={label}>
            <input
              type={pwVisible ? 'text' : 'password'}
              value={pwForm[key]}
              onChange={e => { setPwForm(f => ({ ...f, [key]: e.target.value })); setPwError(''); }}
              required
              minLength={minLength}
              className={iCls(pwError && key !== 'current')}
            />
          </FField>
        ))}

        <button
          type="submit"
          disabled={changingPw || !pwForm.current || !pwForm.next || !pwForm.confirm}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
        >
          {changingPw ? <Loader2 size={13} className="animate-spin" /> : <Shield size={13} />}
          {changingPw ? 'Updating…' : 'Change password'}
        </button>
      </form>

      {/* App-lock PIN */}
      <AppLockPinCard />
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   CREATE CUSTOM ROLE MODAL
   ══════════════════════════════════════════════════════════════ */
function CreateCustomRoleModal({ onClose, onCreated }) {
  const [label,      setLabel]      = useState('');
  const [color,      setColor]      = useState('#6366f1');
  const [baseRole,   setBaseRole]   = useState('teacher');
  const [scopeLevel, setScopeLevel] = useState('school');
  const [error,      setError]      = useState('');

  const { mutate, isPending } = useMutation({
    mutationFn: () => settingsApi.customRoles.create({ label: label.trim(), color, baseRole, scopeLevel }),
    onSuccess:  d  => onCreated(d?.data),
    onError:    err => setError(err?.message ?? 'Failed to create role.'),
  });

  const key = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900">Create Custom Role</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={16} />
          </button>
        </div>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 px-3 py-2 rounded-lg flex items-center gap-2">
            <AlertTriangle size={13} />{error}
          </div>
        )}

        <FField label="Role name">
          <input
            value={label} onChange={e => setLabel(e.target.value)}
            placeholder="e.g. Office Admin, Admission Officer"
            className={iCls()} autoFocus
          />
        </FField>

        {key && (
          <p className="text-[11px] text-slate-400 -mt-1">
            Role key: <code className="bg-slate-100 px-1.5 py-0.5 rounded text-slate-600 font-mono">{key}</code>
          </p>
        )}

        <FField label="Start permissions from">
          <select value={baseRole} onChange={e => setBaseRole(e.target.value)} className={iCls()}>
            <option value="teacher">Teacher — limited access (recommended)</option>
            <option value="deputy">Deputy — moderate access</option>
            <option value="admin">Admin — full access</option>
          </select>
          <p className="text-[11px] text-slate-400 mt-1">
            Only sets the starting checkboxes in Roles &amp; Permissions — you can change
            any of them afterwards. Doesn't affect which records this role can see (that's below).
          </p>
        </FField>

        <FField label="Data visibility">
          <select value={scopeLevel} onChange={e => setScopeLevel(e.target.value)} className={iCls()}>
            <option value="school">Whole school — sees every record in the modules it can access (recommended for non-teaching roles)</option>
            <option value="assigned">Assigned classes only — like a teacher, scoped to their own timetable</option>
          </select>
          <p className="text-[11px] text-slate-400 mt-1">
            Pick "Assigned classes only" only if this role genuinely teaches or
            co-teaches specific classes — otherwise granting permissions above
            won't show any records, since there's nothing assigned to scope them to.
          </p>
        </FField>

        <FField label="Role colour">
          <div className="flex items-center gap-3">
            <input type="color" value={color} onChange={e => setColor(e.target.value)}
              className="w-9 h-9 rounded-lg cursor-pointer border border-slate-200 p-0.5 shrink-0" />
            <span className="text-xs text-slate-500 flex-1">
              Shown as a badge in the Roles tab and when assigning access.
            </span>
          </div>
        </FField>

        <div className="flex gap-2 pt-1">
          <button onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
            Cancel
          </button>
          <button
            onClick={() => mutate()}
            disabled={isPending || !label.trim()}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-sm font-semibold transition"
          >
            {isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
            {isPending ? 'Creating…' : 'Create Role'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   EDIT CUSTOM ROLE MODAL
   ══════════════════════════════════════════════════════════════ */
// baseRole -> the scope level a role with NO explicit scopeLevel of its own
// currently falls back to (mirrors server/middleware/scopeMiddleware.js's
// ROLE_SCOPE_LEVEL for the 3 baseRole choices a custom role can have).
// Only used to show an honest "here's what's actually happening right now"
// caption for legacy roles created before Data visibility existed.
const LEGACY_SCOPE_FALLBACK = { teacher: 'assigned', deputy: 'school', admin: 'school' };

function EditCustomRoleModal({ role, onClose, onSaved }) {
  const [label,      setLabel]      = useState(role.label);
  const [color,      setColor]      = useState(role.color ?? '#6366f1');
  const [scopeLevel, setScopeLevel] = useState(role.scopeLevel ?? 'school');
  const [error,      setError]      = useState('');

  const legacyFallback = !role.scopeLevel ? (LEGACY_SCOPE_FALLBACK[role.baseRole] ?? 'assigned') : null;

  const { mutate, isPending } = useMutation({
    mutationFn: () => settingsApi.customRoles.update(role.key, { label: label.trim(), color, scopeLevel }),
    onSuccess:  d  => onSaved(d?.data),
    onError:    err => setError(err?.message ?? 'Failed to update role.'),
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900">Edit Role</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={16} />
          </button>
        </div>

        <p className="text-[11px] text-slate-400 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
          Key: <code className="font-mono text-slate-600">{role.key}</code>
          {' '}— permanent. Renaming the label updates the display everywhere without affecting
          users already assigned this role.
        </p>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 px-3 py-2 rounded-lg flex items-center gap-2">
            <AlertTriangle size={13} />{error}
          </div>
        )}

        <FField label="Display name">
          <input value={label} onChange={e => setLabel(e.target.value)} className={iCls()} autoFocus />
        </FField>

        <FField label="Data visibility">
          <select value={scopeLevel} onChange={e => setScopeLevel(e.target.value)} className={iCls()}>
            <option value="school">Whole school — sees every record in the modules it can access</option>
            <option value="assigned">Assigned classes only — like a teacher, scoped to their own timetable</option>
          </select>
          {legacyFallback && (
            <p className="text-[11px] text-amber-600 mt-1">
              Not set explicitly yet — this role currently falls back to{' '}
              <strong>{legacyFallback === 'assigned' ? 'Assigned classes only' : 'Whole school'}</strong>{' '}
              based on its permission template. Save to fix it in place.
            </p>
          )}
        </FField>

        <FField label="Role colour">
          <div className="flex items-center gap-3">
            <input type="color" value={color} onChange={e => setColor(e.target.value)}
              className="w-9 h-9 rounded-lg cursor-pointer border border-slate-200 p-0.5 shrink-0" />
            <span className="text-xs text-slate-500 flex-1">Shown as the role badge throughout the platform.</span>
          </div>
        </FField>

        <div className="flex gap-2 pt-1">
          <button onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
            Cancel
          </button>
          <button onClick={() => mutate()} disabled={isPending || !label.trim()}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-sm font-semibold transition">
            {isPending ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
            {isPending ? 'Saving…' : 'Save Changes'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* Rename a BUILT-IN role's display name (2026-09) — the system-role
   counterpart to EditCustomRoleModal above, deliberately much smaller:
   a built-in role's key, colour, and permission template are fixed —
   only its name is a school-level customization. */
function EditSystemRoleLabelModal({ roleKey, currentLabel, hasOverride, onSave, onReset, onClose, saving }) {
  const [label, setLabel] = useState(currentLabel);
  const [error, setError] = useState('');

  function submit() {
    if (!label.trim()) { setError('Display name is required.'); return; }
    onSave(label.trim());
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40"
      onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-bold text-slate-900">Rename Role</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition">
            <X size={16} />
          </button>
        </div>

        <p className="text-[11px] text-slate-400 bg-slate-50 border border-slate-100 rounded-lg px-3 py-2">
          Key: <code className="font-mono text-slate-600">{roleKey}</code>
          {' '}— permanent, and what actually controls access. Renaming only changes what's
          displayed everywhere in the app — it never changes what this role can do.
        </p>

        {error && (
          <div className="text-sm text-red-600 bg-red-50 border border-red-200 px-3 py-2 rounded-lg flex items-center gap-2">
            <AlertTriangle size={13} />{error}
          </div>
        )}

        <FField label="Display name">
          <input value={label} onChange={e => setLabel(e.target.value)} className={iCls()} autoFocus maxLength={60} />
        </FField>

        <div className="flex gap-2 pt-1">
          {hasOverride && (
            <button onClick={onReset} disabled={saving}
              className="py-2.5 px-3 rounded-xl border border-slate-200 text-xs font-medium text-slate-500 hover:bg-slate-50 disabled:opacity-40 transition">
              Reset to default
            </button>
          )}
          <button onClick={onClose}
            className="flex-1 py-2.5 rounded-xl border border-slate-200 text-sm font-medium text-slate-600 hover:bg-slate-50 transition">
            Cancel
          </button>
          <button onClick={submit} disabled={saving || !label.trim()}
            className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-sm font-semibold transition">
            {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   ROLES & PERMISSIONS TAB — editable sub-module RBAC matrix
   ══════════════════════════════════════════════════════════════ */

/* Fallback only, used for the brief window before GET /settings/modules
   resolves (or if it errors). server/config/moduleRegistry.js is the real
   source of truth — keep this mirrored to it so the fallback never
   silently shows an incomplete module list. */
const PERM_MODULES = [
  { key: 'students',   label: 'Students', subs: [
    { key: 'list',    label: 'View Student List', boxes: 'V' },
    { key: 'profile', label: 'View Student Profile', boxes: 'V' },
    { key: 'create',  label: 'Add Student', boxes: 'E' },
    { key: 'edit',    label: 'Edit Student', boxes: 'E' },
    { key: 'delete',  label: 'Deactivate Student', boxes: 'D' },
    { key: 'export',  label: 'Export Students (CSV)', boxes: 'V' },
    { key: 'import',  label: 'Import Students (CSV)', boxes: 'E' },
    { key: 'promote',         label: 'Promote Students to Next Class', boxes: 'E' },
    { key: 'portal_accounts', label: 'Activate / Manage Student & Parent Portal Accounts', boxes: 'E' },
    { key: 'duplicates',      label: 'Resolve Duplicate Student Records', boxes: 'D' },
    { key: 'purge',           label: 'Permanently Delete Students', boxes: 'D' },
    { key: 'reset_passwords', label: 'Bulk Reset Student & Parent Passwords (by Class)', boxes: 'E' },
  ]},
  { key: 'teachers',   label: 'Teachers', subs: [
    { key: 'list',   label: 'View Teacher List', boxes: 'V' },
    { key: 'detail', label: 'View Teacher Profile', boxes: 'V' },
    { key: 'create', label: 'Add Teacher', boxes: 'E' },
    { key: 'edit',   label: 'Edit Teacher', boxes: 'E' },
    { key: 'delete', label: 'Delete Teacher', boxes: 'D' },
    { key: 'export', label: 'Export Teachers (CSV)', boxes: 'V' },
    { key: 'import', label: 'Import Teachers (CSV)', boxes: 'E' },
  ]},
  { key: 'classes',    label: 'Classes', subs: [
    { key: 'view',    label: 'View Classes', boxes: 'V' },
    { key: 'create',  label: 'Create Class', boxes: 'E' },
    { key: 'edit',    label: 'Edit Class', boxes: 'E' },
    { key: 'delete',  label: 'Delete Class', boxes: 'D' },
    { key: 'export',  label: 'Export Classes (CSV)', boxes: 'V' },
    { key: 'import',  label: 'Import Classes (CSV)', boxes: 'E' },
    { key: 'section', label: 'Streams: create and edit (D = delete)', boxes: 'ED' },
    { key: 'move_stream', label: 'Move a Stream to Its Own Class', boxes: 'E' },
  ]},
  { key: 'attendance', label: 'Attendance', subs: [
    { key: 'view',   label: 'View Register', boxes: 'V' },
    { key: 'mark',   label: 'Mark and Correct Attendance', boxes: 'E' },
    { key: 'export', label: 'Export / Print Register', boxes: 'V' },
    { key: 'report', label: 'School-Wide Report', boxes: 'V' },
    { key: 'absentees', label: 'View Absent Students & Contact Details', boxes: 'V' },
    { key: 'conflicts', label: 'Attendance Conflicts (Present/Absent Mismatch)', boxes: 'VE' },
    { key: 'all_classes', label: 'All Classes (not just assigned)', boxes: 'VE' },
  ]},
  { key: 'finance',    label: 'Finance', subs: [
    { key: 'invoices',       label: 'View Invoices', boxes: 'V' },
    { key: 'create_invoice', label: 'Create Invoice', boxes: 'E' },
    { key: 'void_invoice',   label: 'Void Invoice', boxes: 'D' },
    { key: 'payments',       label: 'View Payments', boxes: 'V' },
    { key: 'record_payment', label: 'Record Payment', boxes: 'E' },
    { key: 'print',          label: 'Print Receipts / Invoices', boxes: 'V' },
    { key: 'fee_structure',  label: 'Manage Fee Structures', boxes: 'VED' },
    { key: 'import',         label: 'Import Finance Data (CSV)', boxes: 'E' },
    { key: 'mpesa',          label: 'Configure M-Pesa Integration', boxes: 'E' },
    { key: 'term_billing',   label: 'Run Term Billing', boxes: 'VE' },
    { key: 'early_payment',  label: 'Confirm Early Payment', boxes: 'E' },
    { key: 'activities',     label: 'Manage Extra-Curricular Activities & Enrolments', boxes: 'E' },
    { key: 'reverse_payment', label: 'Reverse or Refund Payments', strict: true, boxes: 'E' },
    { key: 'income',         label: 'Income: Extra Invoices, Items, Customers, Other Income', strict: true, boxes: 'VED' },
    { key: 'accounts',       label: 'Money Accounts & Transfers', strict: true, boxes: 'VED' },
    { key: 'expenses',       label: 'Expenses: Bills, Suppliers, Categories, Payroll Totals', strict: true, boxes: 'VED' },
    { key: 'pay_expenses',   label: 'Record Payments of Expenses', strict: true, boxes: 'E' },
    { key: 'budgets',        label: 'Budgets', strict: true, boxes: 'VE' },
    { key: 'reports',        label: 'Finance Reports', strict: true, boxes: 'V' },
  ]},
  { key: 'behaviour',  label: 'Behaviour (BPS)', subs: [
    { key: 'view',   label: 'View Incidents & BPS', boxes: 'V' },
    { key: 'create', label: 'Record Incident / Award Points', boxes: 'E' },
    { key: 'edit',   label: 'Edit Records; Add and Edit Categories', boxes: 'E' },
    { key: 'delete', label: 'Delete Records and Categories; Reset Points', boxes: 'D' },
  ]},
  { key: 'grades',     label: 'Grades & Marks', subs: [
    { key: 'view_grades',      label: 'Markbook: see marks',                                  card: 'exams', order: 4,  boxes: 'V' },
    { key: 'enter_marks',      label: 'Markbook: enter and edit marks (D = delete marks)',    card: 'exams', order: 5,  boxes: 'ED' },
    { key: 'mark_list',        label: 'Mark List: their own classes and subjects',            card: 'exams', order: 6,  boxes: 'V' },
    { key: 'export',           label: 'Mark List: download (CSV)',                            card: 'exams', order: 8,  boxes: 'V' },
    { key: 'mark_submissions', label: 'Review: approve, return, lock and unlock marks',       card: 'exams', order: 9,  boxes: 'E' },
    { key: 'reminders',        label: 'Reminders: see deadlines (E = send reminders to teachers)', card: 'exams', order: 10, boxes: 'VE' },
    { key: 'past_results',     label: 'Past Results: import earlier results',                 card: 'exams', order: 12, boxes: 'E' },
    { key: 'comment_banks',    label: 'Manage Comment Banks (also needs Settings: Academic setup)', card: 'report_cards', order: 99, boxes: 'ED' },
  ]},
  { key: 'exams', label: 'Exams', subs: [
    { key: 'view',    label: 'Exams: see the exam list',      card: 'exams', order: 1, boxes: 'V' },
    { key: 'create',  label: 'Exams: create and edit exams',  card: 'exams', order: 2, boxes: 'E' },
    { key: 'delete',  label: 'Exams: cancel or delete exams', card: 'exams', order: 3, boxes: 'D' },
  ]},
  { key: 'assessment', label: 'Assessment Scheduling', subs: [
    { key: 'kg_templates', label: 'Kindergarten Templates: create, edit and delete', card: 'exams', order: 11, boxes: 'E' },
    { key: 'lock', label: 'Configuration: assessment types, weights, grade scales, schedule and locking', card: 'exams', order: 13, boxes: 'E' },
  ]},
  { key: 'report_cards', label: 'Report Card Settings', subs: [
    // moved from 'grades' (2026-10-26) — see moduleRegistry.js's own comment
    { key: 'report_generate',    label: 'Generate / Publish Report Cards', boxes: 'E' },
    { key: 'draft_comments',     label: 'Manage Draft Comments', boxes: 'E' },
    { key: 'workflow',           label: 'Configure Approval Workflow', boxes: 'E' },
    { key: 'publication_policy', label: 'Configure Publication Policy', boxes: 'E' },
  ]},
  { key: 'admissions', label: 'Admissions', subs: [
    { key: 'view',   label: 'View Pipeline', boxes: 'V' },
    { key: 'create', label: 'Add Applicant', boxes: 'E' },
    { key: 'edit',   label: 'Edit Applicant Details', boxes: 'E' },
    { key: 'move',   label: 'Move Pipeline Stage', boxes: 'E' },
    { key: 'export', label: 'Export Applicants (CSV)', boxes: 'V' },
  ]},
  { key: 'messages',   label: 'Messages', subs: [
    { key: 'view',   label: 'View Messages', boxes: 'V' },
    { key: 'send',   label: 'Send Messages', boxes: 'E' },
    { key: 'delete', label: 'Delete Own Messages and Saved Groups', boxes: 'D' },
    { key: 'moderate', label: 'Delete Any Message (Moderation)', boxes: 'D' },
    { key: 'oversight', label: 'Read All Messages (Oversight)', boxes: 'V' },
  ]},
  { key: 'events',     label: 'Events & Calendar', subs: [
    { key: 'view',   label: 'View Events', boxes: 'V' },
    { key: 'create', label: 'Create Event', boxes: 'E' },
    { key: 'edit',   label: 'Edit Event', boxes: 'E' },
    { key: 'delete', label: 'Delete Event', boxes: 'D' },
    { key: 'export', label: 'Export Events (CSV)', boxes: 'V' },
  ]},
  { key: 'hr',         label: 'HR & Payroll', subs: [
    // 'staff' (View Staff Records) removed 2026-09-29 — see moduleRegistry.js's comment
    { key: 'leave_view',     label: 'View Leave Requests', boxes: 'V' },
    { key: 'leave_approve',  label: 'Approve / Reject Leave', boxes: 'E' },
    { key: 'payroll_view',   label: 'View Payroll', boxes: 'VED' },
    { key: 'payroll_export', label: 'Export Payroll (CSV)', boxes: 'V' },
    { key: 'documents',      label: 'Manage Staff Documents', boxes: 'VED' },
    { key: 'workflow',      label: 'Configure Leave/Payroll Approval Workflow', boxes: 'E' }, // mirrors moduleRegistry.js — see its own comment
    { key: 'recruitment_view',   label: 'View Recruitment (vacancies & applicants)', boxes: 'V' },
    { key: 'recruitment_manage', label: 'Manage Recruitment (vacancies, interviews, hire)', boxes: 'E' },
  ]},
  { key: 'reports',    label: 'Reports & Analytics', subs: [
    { key: 'view',   label: 'View Reports (Overview Tab)', boxes: 'V' },
    { key: 'export', label: 'Export Reports (CSV)', boxes: 'V' },
    // mirrors moduleRegistry.js's own comment (2026-10-25) — splits the
    // dashboard's tabs apart so each domain's analytics is independently
    // grantable instead of bundled behind one 'reports' grant.
    { key: 'attendance_analytics', label: 'View Attendance Analytics Tab', boxes: 'V' },
    { key: 'finance_analytics',    label: 'View Finance Analytics Tab', boxes: 'V' },
    { key: 'behaviour_analytics',  label: 'View Behaviour Analytics Tab', boxes: 'V' },
    { key: 'enrollment_analytics', label: 'View Enrollment Analytics Tab', boxes: 'V' },
    // hasExplicitSubGrant-gated (no coarse-grant fallback) — mirrors
    // moduleRegistry.js's own comment. A role/person already scoped to
    // their own section/classes for Assessment Analytics (e.g. a section
    // head) can be granted the whole-school view here specifically,
    // without changing their base grades access anywhere else.
    { key: 'academic_analytics_school_wide', label: 'View Whole-School Assessment Analytics', boxes: 'V' },
    // mirrors moduleRegistry.js's own comment — hasExplicitSubGrant-gated,
    // no coarse-grant fallback, widens only.
    { key: 'mark_list_school_wide', label: 'Mark List: whole school (with the row above)', card: 'exams', order: 7, boxes: 'V' },
  ]},
  { key: 'timetable',  label: 'Timetable', subs: [
    { key: 'view',          label: 'View Timetable', boxes: 'V' },
    { key: 'rooms',         label: 'Manage Rooms', boxes: 'ED' },
    { key: 'bell_schedule', label: 'Configure Bell Schedule', boxes: 'ED' },
    { key: 'import',        label: 'Import Timetable (CSV)', boxes: 'E' },
    { key: 'export',        label: 'Export Timetable (CSV)', boxes: 'V' },
    // hasExplicitSubGrant-gated (no coarse-grant fallback) — see this same
    // sub's comment in server/config/moduleRegistry.js. Ticking V/E/D on
    // this ONE row is the only thing that grants the whole-school admin
    // Scheduling Engine; every other row above stays a harmless display
    // grouping that only ever unions into the coarse array, same as before.
    { key: 'manage', label: 'Manage Whole-School Timetable (Admin Console)', boxes: 'VED' },
  ]},
  { key: 'subjects',   label: 'Subjects', subs: [
    { key: 'view',   label: 'View Subjects', boxes: 'V' },
    { key: 'create', label: 'Create Subject / Department', boxes: 'E' },
    { key: 'edit',   label: 'Edit Subjects, Departments, Curriculum and Enrollment', boxes: 'E' },
    { key: 'delete', label: 'Delete Subject', boxes: 'D' },
  ]},
  { key: 'lessons', label: 'Lesson Plan', subs: [
    { key: 'view',     label: 'View Lesson Plans', boxes: 'V' },
    { key: 'create',   label: 'Create Lesson Plan', boxes: 'E' },
    { key: 'edit',     label: 'Edit Lesson Plan', boxes: 'E' },
    { key: 'delete',   label: 'Delete Lesson Plan', boxes: 'D' },
    { key: 'coverage', label: 'Mark (and Unmark) Lesson Coverage', boxes: 'E' },
    { key: 'template', label: 'Configure Lesson Plan Template', boxes: 'E' },
    { key: 'import',   label: 'Bulk Import Lesson Plans', boxes: 'E' }, // mirrors moduleRegistry.js — hasExplicitSubGrant, no coarse 'create' fallback (2026-09 lesson-plan import)
  ]},
  { key: 'elearning', label: 'eLearning', subs: [
    { key: 'view',   label: 'View Courses & Resources', boxes: 'V' },
    { key: 'create', label: 'Create / Upload Content', boxes: 'E' },
    { key: 'edit',   label: 'Edit, Grade and Delete Assignments; Edit Sessions', boxes: 'E' },
    { key: 'delete', label: 'Delete Courses, Coursework and Sessions', boxes: 'D' },
  ]},
  { key: 'resources', label: 'Resources', subs: [
    { key: 'read',   label: 'View Resources', boxes: 'V' },
    { key: 'create', label: 'Share a Resource', boxes: 'E' },
    { key: 'update', label: 'Edit a Resource', boxes: 'E' },
    { key: 'delete', label: 'Delete a Resource', boxes: 'D' },
  ]},
  { key: 'library', label: 'Library', subs: [
    { key: 'view',    label: 'View Catalogue & Records', boxes: 'V' },
    { key: 'issue',   label: 'Issue / Return Books', boxes: 'E' },
    { key: 'manage',  label: 'Add / Edit Catalogue Items', boxes: 'E' },
    { key: 'delete',  label: 'Delete Catalogue Items', boxes: 'D' },
    { key: 'reports', label: 'View Library Reports', boxes: 'V' },
  ]},
  { key: 'transport', label: 'Transport', subs: [
    { key: 'view',   label: 'View Routes & Vehicles', boxes: 'V' },
    { key: 'manage', label: 'Add / Edit Routes & Stops', boxes: 'E' },
    { key: 'assign', label: 'Assign Students to Routes', boxes: 'ED' },
    { key: 'delete', label: 'Delete Routes / Vehicles', boxes: 'D' },
  ]},
  { key: 'hostel', label: 'Hostel', subs: [
    { key: 'view',   label: 'View Rooms & Allocations', boxes: 'V' },
    { key: 'manage', label: 'Add / Edit Rooms & Blocks', boxes: 'E' },
    { key: 'assign', label: 'Assign Students to Rooms', boxes: 'E' },
    { key: 'delete', label: 'Delete Rooms / Blocks', boxes: 'D' },
  ]},
  { key: 'medical', label: 'Medical Centre', subs: [
    { key: 'view',    label: 'View Clinic Visits', boxes: 'V' },
    { key: 'record',  label: 'Record Clinic Visit', boxes: 'E' },
    { key: 'delete',  label: 'Delete Clinic Visit', boxes: 'D' },
    { key: 'alerts',  label: 'View Medical Alerts (condition flags only, not full profile)', boxes: 'V' },
    { key: 'reports', label: 'View Medical Reports', boxes: 'V' },
    { key: 'profile',      label: 'Student Medical Profile (View / Edit)', boxes: 'VE' },
    { key: 'clinic_notes', label: 'Clinic-only Notes (never shown to parents)', boxes: 'VE' },
    { key: 'settings',     label: 'Medical Centre Settings', boxes: 'E' },
  ]},
  { key: 'inventory', label: 'Inventory', subs: [
    { key: 'view',        label: 'View Inventory & Categories', boxes: 'V' },
    { key: 'manage',      label: 'Add / Edit Items & Categories', boxes: 'ED' },
    { key: 'transact',    label: 'Record Stock Transactions (Receive/Issue/Return/Adjust)', boxes: 'E' },
    { key: 'requisition', label: 'Raise Requisitions', boxes: 'VE' },
    { key: 'workflow',    label: 'Configure Requisition Approval Workflow', boxes: 'E' },
  ]},
  { key: 'growth_profile', label: 'Growth Profile', subs: [
    { key: 'view',             label: 'View Growth Profiles', boxes: 'V' },
    { key: 'add_records',      label: 'Add Records (Leadership / Activities / Service / Awards)', boxes: 'E' },
    { key: 'edit_records',     label: 'Edit Own Records', boxes: 'E' },
    { key: 'delete_records',   label: 'Delete Records', boxes: 'D' },
    { key: 'projects',         label: 'Add / Edit Projects', boxes: 'ED' },
    { key: 'recommendations',  label: "Recommendations: write, and remove one's own (D = remove anyone's)", boxes: 'ED' },
    { key: 'aspirations',      label: 'Edit Aspirations', boxes: 'VE' },
    { key: 'verify',           label: 'Verify / Approve Records', boxes: 'E' },
  ]},
  { key: 'weekly_snapshot', label: 'Weekly Student Snapshot', subs: [
    { key: 'view',   label: 'View Weekly Snapshots', boxes: 'V' },
  ]},
  { key: 'analytics',  label: 'Analytics Dashboard', subs: [
    { key: 'view', label: 'View Leadership Analytics', boxes: 'V' },
  ]},
  // One row per Settings section (v5.275.0) — mirrors server/config/moduleRegistry.js.
  { key: 'settings',   label: 'Settings', subs: [
    { key: 'school',            label: 'School (profile, branding, regional, portals, admissions, email/SMTP)' },
    { key: 'academics',         label: 'Academic setup (grading & report settings, report-card templates)' },
    { key: 'users',             label: 'Users & invites (and parent link codes)' },
    { key: 'permissions',       label: 'Manage Roles & Permissions' },
    { key: 'modules',           label: 'Modules (turn modules on/off)' },
    { key: 'notifications',     label: 'Notifications (which alerts are sent, and how)' },
    { key: 'reminders',         label: 'Smart reminders' },
    { key: 'message_templates', label: 'Message templates' },
    { key: 'system',            label: 'View System Info' },
    { key: 'audit_log',         label: 'View Audit Log' },
  ]},
];

function _makeDefaultPerms(modules = PERM_MODULES) {
  const T = { v:true,  e:true,  d:true  };
  const V = { v:true,  e:false, d:false };
  const E = { v:true,  e:true,  d:false };
  const N = { v:false, e:false, d:false };
  const DEFS = {
    superadmin: ()      => T,
    admin:      ()      => T,

    /* deputy_principal — canonical key; deputy + principal kept as aliases */
    deputy_principal: (m, s) => {
      if (m==='finance'    && ['void_invoice','record_payment','payroll_view','payroll_export','mpesa'].includes(s)) return N;
      if (m==='finance'    && s==='fee_structure') return E;
      // payroll_release: HR and Admin only, unless a school ticks it (v5.337.0).
      if (m==='hr'         && ['payroll_view','payroll_export','documents','payroll_release'].includes(s)) return N;
      // 'workflow' deliberately excluded from the blanket E fallback below —
      // repairPermissions.js's server-side defaults only grant
      // 'manage_workflow' to superadmin/admin/hr. Falling through to E here
      // would silently WIDEN deputy_principal/principal/deputy's real
      // access the first time this role is saved via the UI after this sub
      // was added, not just reflect it. If a school wants deputy principals
      // to configure leave/payroll workflow by default, grant it explicitly
      // per-role instead of changing this default.
      if (m==='hr'         && s==='workflow') return N;
      if (m==='settings'   && s==='permissions') return N;
      // Audit Log was admin-only before it became a row (v5.275.0) — keep it that way by default.
      if (m==='settings'   && s==='audit_log') return N;
      if (m==='analytics') return V;
      if (['exams','assessment'].includes(m)) return T;   // matches RCUD already seeded server-side
      // resources/messages/events: blanket E below (RCU) previously under-granted
      // these — server seeds RCUD (repairPermissions.js's principal/deputy_principal
      // ROLE_DEFAULTS) — silently dropping 'delete' on every Roles & Permissions save.
      if (['resources','messages','events'].includes(m)) return T;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      if (m==='medical') return T;   // matches RCUD already seeded server-side
      if (m==='inventory') return T;   // matches RCUD already seeded server-side
      if (m==='weekly_snapshot') return V;   // matches R already seeded server-side — system-generated, view only
      // 'promote'/'reset_passwords' excluded from the blanket E fallback
      // below — enforced with hasExplicitSubGrant (no coarse-grant
      // fallback), and deputy_principal/principal/deputy are NOT in
      // students.js's SENSITIVE_FLOOR (only admin/superadmin bypass
      // unconditionally) — so E's own 'update' action would silently
      // WIDEN real access to two bulk, hard-to-reverse operations the
      // first time this role is saved, not just reflect a UI grouping.
      // ('portal_accounts' is NOT guarded here — deputy_principal/
      // principal/deputy ARE in PORTAL_ACCOUNTS_FLOOR, so E accurately
      // reflects their real, unconditional access rather than widening
      // it. 'reset_passwords' deliberately uses the NARROWER
      // SENSITIVE_FLOOR instead — mass password reset + forced logout
      // is more disruptive than ordinary portal-account activation.)
      if (m==='students' && ['promote', 'reset_passwords'].includes(s)) return N;
      return E;
    },
    principal: (m, s) => DEFS.deputy_principal(m, s),  // same defaults as deputy_principal; admin can adjust
    deputy:    (m, s) => DEFS.deputy_principal(m, s),  // legacy alias

    section_head: (m, s) => {
      if (['finance','hr','admissions'].includes(m)) return N;
      if (m==='settings') return N;
      if (m==='analytics') return V;
      if (m==='timetable' && ['rooms','bell_schedule','assignments'].includes(s)) return V;
      // 'manage' excluded from the blanket E/V fallback below — hasExplicitSub
      // Grant-gated (no coarse-grant fallback), and this role isn't in
      // TIMETABLE_FLOOR_ROLES, so a default of E/V here would actually GRANT
      // the whole-school admin Scheduling Engine, not just reflect a UI
      // grouping. Grant explicitly per-role if a school wants this.
      if (m==='timetable' && s==='manage') return N;
      if (m==='behaviour' && ['delete'].includes(s)) return N;
      if (m==='growth_profile' && ['delete_records','aspirations'].includes(s)) return N;
      if (['library','transport','hostel'].includes(m)) return V;   // matches R already seeded server-side
      if (s==='import') return N;
      if (['exams','assessment','report_cards','teachers'].includes(m)) return V;   // matches R already seeded server-side — the blanket E fallback below would over-grant create/edit on teacher records
      // 'report' deliberately excluded from the blanket E fallback below —
      // this sub is enforced with hasExplicitSubGrant (no coarse-grant
      // fallback), so it's the one attendance sub the E default would
      // actually WIDEN real access for, not just reflect a UI grouping.
      // section_head's scope is deliberately narrower than whole-school
      // (see ROLE_SCOPE_LEVEL 'section'); grant explicitly per-role if wanted.
      // 'absentees'/'conflicts' guarded the same way as 'report' just
      // above — both hasExplicitSubGrant, no coarse-grant fallback.
      if (m==='attendance' && ['report','absentees','conflicts','all_classes'].includes(s)) return N;
      // events: server seeds R only (repairPermissions.js) — the blanket E
      // fallback below would over-grant create/edit; resources/messages
      // already correctly match server RCU via that same fallback.
      if (m==='events') return V;
      if (m==='medical') return N;   // nothing seeded server-side — full records stay restricted by default
      if (m==='inventory') return N;   // nothing seeded server-side — restricted by default
      if (m==='weekly_snapshot') return N;   // nothing seeded server-side — restricted by default
      // 'promote'/'portal_accounts'/'reset_passwords' excluded from the
      // blanket E fallback below — all enforced with hasExplicitSubGrant
      // (no coarse-grant fallback), and section_head is in NEITHER
      // students.js's SENSITIVE_FLOOR nor its PORTAL_ACCOUNTS_FLOOR
      // (deliberately — section_head's own scope is narrower than
      // whole-school, see ROLE_SCOPE_LEVEL 'section'), so E's 'update'
      // action would silently WIDEN real access to three genuinely
      // sensitive bulk operations the first time this role is saved, not
      // just reflect a UI grouping.
      if (m==='students' && ['promote', 'portal_accounts', 'reset_passwords'].includes(s)) return N;
      // 'template' excluded from the blanket E below for the same reason
      // as 'promote'/'portal_accounts' above — hasExplicitSubGrant, no
      // coarse-grant fallback, and section_head is not in lessons.js's
      // TEMPLATE_FLOOR, so E's 'e:true' would silently hand this role
      // school-wide Lesson Plan template configuration, not just reflect
      // a UI grouping.
      if (m==='lessons' && s==='template') return N;
      return E;
    },

    teacher: (m, s) => {
      if (['finance','admissions','hr','settings'].includes(m)) return N;
      if (m==='attendance') return s==='edit' ? N : s==='export' ? V : ['report','absentees','conflicts','all_classes'].includes(s) ? N : E;
      if (m==='grades')     return s==='enter_marks' ? E : V;
      // Configuration and Kindergarten Templates are never a teacher's by default. E here
      // opened them to every teacher the first time a school saved any role (v5.354.0).
      if (m==='assessment') return N;
      if (m==='behaviour')  return s==='create' ? E : V;
      if (m==='messages')   return s==='delete' ? N : E;
      if (m==='growth_profile') {
        if (['delete_records','aspirations'].includes(s)) return N;
        if (s==='verify') return E;
        return E;
      }
      // 'template' excluded from the blanket E below — enforced with
      // hasExplicitSubGrant (no coarse-grant fallback), so E's own 'e:true'
      // would silently hand every teacher account the ability to
      // reconfigure the school-wide Lesson Plan template, not just reflect
      // a UI grouping. Grant explicitly per-role if a school wants a
      // teacher (e.g. a subject lead) to configure it.
      if (m==='lessons')                        { if (s==='delete') return N; if (s==='template') return N; return E; }   // teachers write plans, not delete others'
      if (m==='elearning')                      { if (s==='delete') return N; return E; }   // teachers upload content, not delete
      // resources: server seeds RCU (repairPermissions.js) — the blanket V
      // fallback below would under-grant to view-only. events is correctly V
      // (matches server R) via that same fallback, left unchanged.
      if (m==='resources') return E;
      if (['library','transport','hostel'].includes(m))   return V;   // matches R already seeded server-side
      if (s==='import') return N;
      if (m==='classes'   && ['section','delete'].includes(s)) return N;
      if (m==='timetable' && ['rooms','bell_schedule','assignments'].includes(s)) return V;
      // 'manage' excluded from the blanket E/V fallback below — hasExplicitSub
      // Grant-gated (no coarse-grant fallback), and this role isn't in
      // TIMETABLE_FLOOR_ROLES, so a default of E/V here would actually GRANT
      // the whole-school admin Scheduling Engine, not just reflect a UI
      // grouping. Grant explicitly per-role if a school wants this.
      if (m==='timetable' && s==='manage') return N;
      // Alerts only (condition flags), never full clinic-visit records —
      // matches the medical__alerts-only grant already seeded server-side.
      if (m==='medical') return s==='alerts' ? V : N;
      // Requisition-only (raise + view own), never full inventory
      // management — matches the inventory__requisition-only grant.
      if (m==='inventory') return s==='requisition' ? E : N;
      // 'analytics' excluded from the blanket V fallback below — teacher has
      // no 'analytics' key at all in onboard.js's server-side defaults (no
      // access), so V here would silently WIDEN real access to the
      // Leadership Analytics dashboard (fee/attendance/behaviour data across
      // the whole school) the first time this role is next saved, not just
      // reflect a harmless UI grouping. Found while wiring Dashboard.jsx's
      // Leadership panel to this permission for the first time (it was
      // previously gated by a hardcoded role list that never read this
      // checkbox at all, so the drift had no live effect until now).
      if (m==='analytics') return N;
      return V;
    },

    exams_officer: (m, s) => {
      if (['finance','hr','admissions'].includes(m)) return N;
      if (m==='settings') return N;
      if (m==='grades')   return T;
      if (['exams','assessment'].includes(m)) return T;   // matches RCUD already seeded server-side
      if (m==='report_cards') return V;                   // matches R already seeded server-side
      if (m==='students') return V;
      if (m==='classes')  return V;
      if (m==='subjects') return V;
      if (m==='reports')  return E;
      if (m==='growth_profile') return V;
      // resources/messages/events: nothing matched these above, so they fell
      // to the final N below — server seeds RCU/RCU/R (repairPermissions.js).
      if (m==='resources') return E;
      if (m==='messages')  return E;
      if (m==='events')    return V;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    timetabler: (m, s) => {
      if (['finance','hr','admissions'].includes(m)) return N;
      if (m==='settings') return N;
      if (m==='timetable') return T;
      if (m==='subjects')  return V;
      if (m==='classes')   return V;
      if (m==='students')  return V;
      if (m==='teachers')  return V;   // matches R already seeded server-side — see teacher
                                        // availability/names when building the timetable
      if (m==='lessons')   return V;   // see lesson plans to schedule accurately
      // resources/messages/events: fell to the final N below — server seeds
      // RCU/RCU/RCUD (repairPermissions.js — timetabler is the one role
      // that gets full RCUD on events, not just R, to coordinate scheduling).
      if (m==='resources') return E;
      if (m==='messages')  return E;
      if (m==='events')    return T;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    admissions_officer: (m, s) => {
      if (['finance','hr'].includes(m)) return N;
      if (m==='settings') return N;
      if (m==='admissions') return T;
      // 'promote'/'portal_accounts'/'reset_passwords' carved out of the
      // blanket E below — all enforced with hasExplicitSubGrant (no
      // coarse-grant fallback), and admissions_officer is in neither
      // students.js's SENSITIVE_FLOOR nor its PORTAL_ACCOUNTS_FLOOR. This
      // is the exact role a real school asked to grant one of these for —
      // the right way to do that is checking the box explicitly for this
      // role in Settings, now that it's wired to something real, not a
      // default that happens to match today's ask. ('delete' — now
      // labeled "Deactivate Student" — and 'duplicates'/'purge' are
      // unaffected: E's own d:false already keeps duplicates/purge off
      // by default; 'delete' uses the ordinary coarse mechanism and was
      // already correctly included in E.)
      if (m==='students' && ['promote', 'portal_accounts', 'reset_passwords'].includes(s)) return N;
      if (m==='students')   return E;
      if (m==='classes')    return V;
      if (m==='events')     return V;
      if (m==='messages')   return s==='delete' ? N : E;
      // resources: fell to the final N below — server seeds RCU (repairPermissions.js).
      if (m==='resources')  return E;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    finance: (m, s) => {
      if (m==='hr' && ['payroll_view','payroll_export','documents'].includes(s)) return N;
      if (m==='settings') return N;
      if (m==='finance')  return T;
      if (m==='students') return V;
      if (m==='reports')  return V;
      if (m==='report_cards') return V;   // matches R already seeded server-side
      // resources/messages/events: fell to the final N below — server seeds
      // RCU/RCU/R (repairPermissions.js).
      if (m==='resources') return E;
      if (m==='messages')  return E;
      if (m==='events')    return V;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    hr: (m, s) => {
      if (m==='settings') return N;
      if (m==='finance' && !['fee_structure'].includes(s)) return N;
      if (m==='hr')      return T;
      if (m==='teachers') return T;   // matches RCUD already seeded server-side — the actual gate
                                       // the Staff tab's list query checks (rbac('teachers','read'));
                                       // was missing here entirely, silently falling to N (no access)
                                       // on every Roles & Permissions save and overwriting the
                                       // correct seeded default with an empty grant.
      if (m==='students') return V;
      if (m==='reports')  return V;
      // resources/messages/events: fell to the final N below — server seeds
      // RCU/RCU/R (repairPermissions.js), same drift class as 'teachers' above.
      if (m==='resources') return E;
      if (m==='messages')  return E;
      if (m==='events')    return V;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    discipline_committee: (m, s) => {
      if (['finance','hr','admissions'].includes(m)) return N;
      if (m==='settings') return N;
      if (m==='behaviour') return T;
      if (m==='students')  return V;
      if (m==='classes')   return V;
      // 'report' carved out of the blanket attendance V below — enforced
      // with hasExplicitSubGrant (no coarse-grant fallback), so a default
      // of V here would actually GRANT the whole-school report, not just
      // reflect a UI grouping. Grant explicitly per-role if a school wants
      // discipline committee to see school-wide attendance by default.
      if (m==='attendance') return ['report','absentees','conflicts','all_classes'].includes(s) ? N : V;
      if (m==='messages')  return s==='delete' ? N : E;
      if (m==='growth_profile') return V;
      // resources/events: fell to the final N below — server seeds RCU/R
      // (repairPermissions.js); messages above already matches server RCU.
      if (m==='resources') return E;
      if (m==='events')    return V;
      if (['library','hostel','transport'].includes(m)) return V;   // matches R already seeded server-side
      return N;
    },

    parent: (m, s) => {
      // resources: server seeds R (repairPermissions.js) — was missing from
      // this allowlist entirely, silently falling to N on every save.
      if (!['students','finance','attendance','grades','behaviour','events','messages','growth_profile',
            'elearning','transport','hostel','report_cards','resources'].includes(m)) return N;
      if (m==='finance' && ['fee_structure','mpesa','import','create_invoice','void_invoice','record_payment',
                             'term_billing','early_payment','activities'].includes(s)) return N;
      if (m==='growth_profile' && s !== 'view') return N;
      // 'report' is a whole-SCHOOL attendance breakdown, never a parent's
      // own child's data — enforced with hasExplicitSubGrant (no coarse-
      // grant fallback), so the blanket V below would actually GRANT
      // cross-student attendance visibility to every parent account by
      // default, not just reflect a harmless UI grouping. Must stay N.
      if (m==='attendance' && ['report','absentees','conflicts','all_classes'].includes(s)) return N;
      return V;   // report_cards: read their own child's report cards, matches R already seeded server-side
    },

    student: (m, s) => {
      // 'manage' excluded from the blanket V below — hasExplicitSubGrant-gated
      // (no coarse-grant fallback), and a student is never in TIMETABLE_
      // FLOOR_ROLES, so even V here would wrongly grant the whole-school
      // admin Scheduling Engine to every student account by default.
      if (m==='timetable' && s==='manage') return N;
      // resources/messages: server seeds R for both (repairPermissions.js) —
      // were missing from this allowlist entirely, silently falling to N.
      if (['students','timetable','grades','events','messages','resources',
           'elearning','library','transport','hostel'].includes(m)) return V;
      if (m==='growth_profile') {
        if (s==='view') return V;
        if (s==='aspirations') return E;
        return N;
      }
      return N;
    },
  };
  // Explicit finance sub-permissions (server: middleware/explicit-sub.js's
  // FINANCE_SUB_GRANTS) each support only 2 of the generic V/E/D model's
  // 4 actions — term_billing has no update/delete concept, early_payment
  // and activities have no read concept. Narrowing-only mask applied to
  // EVERY role's result below (never widens what a role-specific branch
  // above decided), so a default never shows a checkbox whose action the
  // server will silently drop on save — which is exactly what was
  // tripping the self-escalation ceiling check on every permissions save
  // for every role the moment any of these 3 rows had any checkbox set
  // (2026-10-13): update for term_billing, read for early_payment/
  // activities, and delete for all three are never real grants.
  const FINANCE_SUB_MASK = {
    finance__term_billing:  { v:true,  e:true,  d:false },
    finance__early_payment: { v:false, e:true,  d:false },
    finance__activities:    { v:false, e:true,  d:false },
  };
  const perms = { byRole:{}, byUser:{} };
  /* Iterate all system roles + the legacy 'deputy' alias */
  [...SYSTEM_ROLES, 'deputy'].forEach(role => {
    if (!DEFS[role]) return;   // skip any unknown key
    perms.byRole[role] = {};
    modules.forEach(mod => mod.subs.forEach(sub => {
      const key  = `${mod.key}__${sub.key}`;
      let cell = DEFS[role](mod.key, sub.key);
      // Reading other people's messages is never a role's default, admin
      // included: off until someone ticks it (routes/message-oversight.js).
      if (key === 'messages__oversight') cell = N;
      // Strict rows (v5.336.0) are off for all but Admin until someone ticks them,
      // as on the server. Without this, the next save would hand them out.
      if (sub.strict && !['superadmin','admin'].includes(role)) cell = N;
      // Strict (v5.285.0): what parents see of a clinic visit is admin's until ticked.
      if (key === 'medical__settings' && !['superadmin','admin'].includes(role)) cell = N;
      if (key === 'medical__profile' && role === 'admissions_officer') cell = E;
      // Strict (v5.307.0): moves a whole stream's records at once (routes/streams.js).
      if (key === 'classes__move_stream' && !['superadmin','admin'].includes(role)) cell = N;
      const mask = FINANCE_SUB_MASK[key];
      perms.byRole[role][key] = mask
        ? { v: cell.v && mask.v, e: cell.e && mask.e, d: cell.d && mask.d }
        : cell;
    }));
    fillExamRows(perms.byRole[role]);
  });
  return perms;
}

function _mergePerms(defaults, saved) {
  const out = JSON.parse(JSON.stringify(defaults));
  if (saved?.byRole) {
    Object.entries(saved.byRole).forEach(([role, cells]) => {
      if (!out.byRole[role]) out.byRole[role] = {};
      Object.entries(cells).forEach(([k,v]) => { out.byRole[role][k] = { ...out.byRole[role][k], ...v }; });
      fillExamRows(out.byRole[role], cells);
      // Medical rows added in v5.285.0 follow View / Record Clinic Visit until
      // ticked, as the server does (utils/medical-access.js).
      if (cells.medical__view || cells.medical__record) {
        const view = !!cells.medical__view?.v, record = !!cells.medical__record?.e;
        if (!cells.medical__clinic_notes) out.byRole[role].medical__clinic_notes = { v: view, e: record, d: false };
        if (!cells.medical__profile && role !== 'admissions_officer') out.byRole[role].medical__profile = { v: view, e: record, d: false };
        if (!cells.medical__settings && role !== 'admin' && role !== 'superadmin') out.byRole[role].medical__settings = { v: false, e: false, d: false };
      }
    });
  }
  if (saved?.byUser) out.byUser = JSON.parse(JSON.stringify(saved.byUser));
  return out;
}

function PChk({ checked, onChange, color, label }) {
  const ON  = { violet:'bg-violet-600 border-violet-600', amber:'bg-amber-500 border-amber-500', red:'bg-red-500 border-red-500' };
  const OFF = 'bg-white border-slate-300';
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      onClick={onChange}
      disabled={!onChange}
      className={`w-[18px] h-[18px] rounded border-2 flex items-center justify-center transition-all shrink-0 ${checked ? ON[color] : OFF} ${onChange ? 'hover:opacity-80 cursor-pointer' : 'cursor-default'}`}
    >
      {checked && <Check size={9} className="text-white" strokeWidth={3} />}
    </button>
  );
}

export function RolesTab() {
  const qc       = useQueryClient();
  const userRole = useAuthStore(s => s.session?.user?.role ?? '');
  const can      = useAuthStore(s => s.can);
  const isAdmin  = ['admin','superadmin'].includes(userRole);
  // Mirrors settings.js's _canManagePermissions exactly (strict — no
  // coarse 'settings' fallback, same reasoning as hasExplicitSubGrant
  // elsewhere: holding plain settings:read/update must never silently
  // double as "can edit other roles' permissions," which is the exact
  // self-escalation risk the Security Audit already closed server-side.
  const canEditPermissions = isAdmin || can('settings', 'update', 'permissions');

  const [mode,           setMode]           = useState('role');   // 'role' | 'user'
  const [selRole,        setSelRole]        = useState('admin');
  const [selUser,        setSelUser]        = useState(null);
  const [userQuery,      setUserQuery]      = useState('');      // Per User: search by name, email or role
  const [expanded,       setExpanded]       = useState({});
  const [perms,          setPerms]          = useState(null);
  const [dirty,          setDirty]          = useState(false);
  const [toast,          setToast]          = useState(null);
  const [hasNewModules,  setHasNewModules]  = useState(false);
  const [showCreateRole, setShowCreateRole] = useState(false);
  const [editingRole,    setEditingRole]    = useState(null);   // null | custom_role doc
  const [renamingRole,   setRenamingRole]   = useState(null);   // null | system role key

  /* Load school data (holds saved modulePermissions) */
  const { data: schoolData } = useQuery({
    queryKey: ['settings','school'],
    queryFn:  () => settingsApi.school.get(),
    staleTime: 30_000,
  });

  /* Load module registry from server — single source of truth */
  const { data: modulesData } = useQuery({
    queryKey: ['settings','modules'],
    queryFn:  () => settingsApi.modules(),
    staleTime: Infinity,  // changes on deploy, or when Staff Performance is switched (which refreshes it)
  });
  const permModules = modulesData?.data ?? PERM_MODULES;

  /* Load custom roles */
  const { data: customRolesData } = useQuery({
    queryKey: ['settings','custom-roles'],
    queryFn:  () => settingsApi.customRoles.list(),
    staleTime: 30_000,
  });
  const customRoles = customRolesData?.data ?? [];

  /* Delete custom role mutation */
  const { mutate: deleteCustomRole } = useMutation({
    mutationFn: key => settingsApi.customRoles.remove(key),
    onSuccess: (_, key) => {
      qc.invalidateQueries({ queryKey: ['settings','custom-roles'] });
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      if (selRole === key) setSelRole('admin');
      setToast({ msg: 'Custom role deleted.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Delete failed.', type: 'error' }),
  });

  function confirmDeleteRole(key, label) {
    if (!window.confirm(`Delete the "${label}" role? Users assigned this role will lose access until reassigned.`)) return;
    deleteCustomRole(key);
  }

  /* Hidden system roles — read from school doc */
  const hiddenSystemRoles = schoolData?.data?.hiddenSystemRoles ?? [];
  /* Display-name overrides for built-in roles — read from school doc
     (2026-09). A custom role already has its own real, editable label
     field; this is the equivalent for a built-in one — the machine key
     never changes, only what's shown for it everywhere in the app. */
  const roleLabels = schoolData?.data?.roleLabels ?? {};

  /* Hide a system role (non-destructive — just adds to hiddenSystemRoles list) */
  const { mutate: hideRoleMutate } = useMutation({
    mutationFn: (roleKey) => settingsApi.school.update({
      hiddenSystemRoles: [...new Set([...hiddenSystemRoles, roleKey])],
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      setToast({ msg: 'Role hidden from the invite form.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to hide role.', type: 'error' }),
  });

  /* Restore a hidden system role */
  const { mutate: restoreRoleMutate } = useMutation({
    mutationFn: (roleKey) => settingsApi.school.update({
      hiddenSystemRoles: hiddenSystemRoles.filter(r => r !== roleKey),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      setToast({ msg: 'Role restored.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to restore role.', type: 'error' }),
  });

  function confirmHideRole(roleKey) {
    const label = roleLabel(roleKey, roleLabels);
    if (!window.confirm(`Hide the "${label}" role? It will no longer appear in the invite form. Existing users keep their access.`)) return;
    hideRoleMutate(roleKey);
  }

  /* Rename a built-in role's display name — a plain school-doc field
     update, same shape as hide/restore above. Renaming never touches
     the role's permissions or its machine key. */
  const { mutate: renameRoleMutate, isPending: renamingSaving } = useMutation({
    mutationFn: ({ roleKey, label }) => settingsApi.school.update({
      roleLabels: { ...roleLabels, [roleKey]: label },
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      qc.invalidateQueries({ queryKey: ['settings','users'] }); // refresh role pills
      setToast({ msg: 'Role name updated.', type: 'success' });
      setRenamingRole(null);
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to rename role.', type: 'error' }),
  });

  /* Reset a built-in role back to its default name */
  const { mutate: resetRoleLabelMutate, isPending: resettingLabel } = useMutation({
    mutationFn: (roleKey) => {
      const { [roleKey]: _drop, ...rest } = roleLabels;
      return settingsApi.school.update({ roleLabels: rest });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      qc.invalidateQueries({ queryKey: ['settings','users'] });
      setToast({ msg: 'Role name reset to default.', type: 'success' });
      setRenamingRole(null);
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to reset role name.', type: 'error' }),
  });

  /* Load users for Per-User mode */
  const { data: usersData, isLoading: usersLoading } = useQuery({
    queryKey: ['settings','users'],
    queryFn:  () => settingsApi.users.list(),
    enabled:  mode === 'user',
    staleTime: 60_000,
  });
  const users = usersData?.data ?? [];
  /* Per User search: name, email, or role (its key, or a custom role's label),
     so "principal" or "head" finds everyone holding that role. */
  const roleLabelOf = (key) => customRoles.find(cr => cr.key === key)?.label ?? String(key ?? '').replace(/_/g, ' ');
  const shownUsers = (() => {
    const q = userQuery.trim().toLowerCase();
    if (!q) return users;
    return users.filter(u => {
      const roleKeys = [u.role, ...(Array.isArray(u.roles) ? u.roles : [])].filter(Boolean);
      const hay = [u.name, u.email, ...roleKeys, ...roleKeys.map(roleLabelOf)].filter(Boolean).join(' ').toLowerCase();
      return q.split(/s+/).every(w => hay.includes(w));
    });
  })();

  /* Initialise permission state once school data + module registry arrive */
  useEffect(() => {
    if (!schoolData) return;
    const saved = schoolData.data?.modulePermissions;
    const defaults = _makeDefaultPerms(permModules);
    if (saved) {
      const computed = _mergePerms(defaults, saved);
      setPerms(computed);
      // Detect modules added to the registry after the last explicit Save
      // so we can show the admin a banner prompting them to apply the new defaults.
      const savedKeys = Object.keys(saved.byRole?.admin ?? {});
      const defaultKeys = Object.keys(defaults.byRole?.admin ?? {});
      const hasNew = defaultKeys.some(k => !savedKeys.includes(k));
      setHasNewModules(hasNew);
    } else {
      setPerms(defaults);
    }
  }, [schoolData, permModules]);

  /* Save mutation */
  const { mutate: savePerms, isPending: saving } = useMutation({
    mutationFn: () => settingsApi.school.update({ modulePermissions: perms }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings','school'] });
      setDirty(false);
      setToast({ msg: 'Permissions saved.', type: 'success' });
      // Signal all open tabs to re-fetch permissions immediately
      window.dispatchEvent(new CustomEvent('permissions:changed'));
      try { new BroadcastChannel('msingi:permissions').postMessage('refresh'); } catch { /* ignore */ }
    },
    onError: err => setToast({ msg: err?.message ?? 'Save failed.', type: 'error' }),
  });

  /* Toggle a single V/E/D cell */
  function toggle(permKey, type) {
    if (!canEditPermissions) return;
    setPerms(prev => {
      const next = JSON.parse(JSON.stringify(prev));
      if (mode === 'role') {
        if (!next.byRole[selRole]) next.byRole[selRole] = {};
        const cell = next.byRole[selRole][permKey] ?? { v:false, e:false, d:false };
        cell[type] = !cell[type];
        next.byRole[selRole][permKey] = cell;
      } else {
        /* Per-user: start from current effective value, toggle, store override */
        if (!next.byUser[selUser]) next.byUser[selUser] = {};
        const u        = users.find(x => (x.id ?? x._id) === selUser);
        const roleBase = u ? (next.byRole[u.role]?.[permKey] ?? { v:false,e:false,d:false }) : { v:false,e:false,d:false };
        const override = next.byUser[selUser][permKey];
        const current  = override ? { ...roleBase, ...override } : { ...roleBase };
        current[type]  = !current[type];
        next.byUser[selUser][permKey] = current;
      }
      return next;
    });
    setDirty(true);
  }

  /* Effective permission map for the selected entity */
  const effectiveMap = (() => {
    if (!perms) return {};
    if (mode === 'role') return perms.byRole[selRole] ?? {};
    if (!selUser) return {};
    const u = users.find(x => (x.id ?? x._id) === selUser);
    const base = u ? (perms.byRole[u.role] ?? {}) : {};
    const over = perms.byUser?.[selUser] ?? {};
    return Object.fromEntries(
      Object.entries(base).map(([k,v]) => [k, over[k] ? { ...v, ...over[k] } : v])
    );
  })();

  /* Parents and students never have the strict rows, whatever is ticked (server: utils/family-finance.js). */
  const chosen = users.find(x => (x.id ?? x._id) === selUser);
  const forFamily = (mode === 'role' ? [selRole] : [chosen?.role, ...(chosen?.roles ?? [])].filter(Boolean))
    .every(r => ['parent', 'guardian', 'student'].includes(r));

  if (!perms) return (
    <div className="space-y-3 max-w-4xl">
      {[...Array(5)].map((_,i) => <div key={i} className="h-12 bg-slate-100 rounded-xl animate-pulse" />)}
    </div>
  );

  return (
    <div className="space-y-4 max-w-5xl">
      {/* Toast */}
      <div className="h-8 flex items-center">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>

      {/* Top bar */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 bg-slate-100 rounded-lg p-1">
          {[['role','Global (By Role)'],['user','Per User']].map(([v,label]) => (
            <button key={v} onClick={() => setMode(v)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition ${mode===v ? 'bg-white text-slate-800 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >{label}</button>
          ))}
        </div>
        {canEditPermissions && (
          <button onClick={() => savePerms()} disabled={saving}
            className={`flex items-center gap-1.5 text-sm font-medium px-4 py-2 rounded-lg transition disabled:opacity-50 ${
              dirty
                ? 'bg-slate-900 hover:bg-slate-800 text-white'
                : 'bg-slate-100 hover:bg-slate-200 text-slate-600'
            }`}
          >
            {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            {saving ? 'Saving…' : dirty ? 'Save Permissions' : 'Save Permissions'}
          </button>
        )}
      </div>

      {/* New-module banner — shown when modules were added to the registry after last Save */}
      {hasNewModules && canEditPermissions && (
        <div className="flex items-center justify-between gap-3 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-sm">
          <span className="text-amber-800 font-medium">New modules added to the platform — default permissions have been set. Save to write them to the database.</span>
          <button
            onClick={() => { setDirty(true); savePerms(); }}
            disabled={saving}
            className="shrink-0 text-xs font-semibold px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-lg transition disabled:opacity-50"
          >Apply & Save</button>
        </div>
      )}

      <div className="flex flex-col md:flex-row gap-4 md:items-start">

        {/* ── Left: entity selector ── */}
        <div className="shrink-0 w-full max-h-60 overflow-y-auto p-0.5 md:w-44 md:max-h-none md:overflow-visible md:p-0 space-y-1.5">
          {mode === 'role' ? (
            <>
              {/* Built-in system roles (hidden ones are omitted from the main list) */}
              {SYSTEM_ROLES.filter(r => !hiddenSystemRoles.includes(r)).map(r => {
                const c         = SYSTEM_ROLE_COLORS[r] ?? SYSTEM_ROLE_COLORS.teacher;
                const isProtect = PROTECTED_ROLES.has(r);
                return (
                  <div key={r} className="relative group">
                    <button onClick={() => setSelRole(r)}
                      className={`w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold text-left transition ring-1 ${
                        selRole===r ? c.sel : c.idle
                      } ${canEditPermissions ? (isProtect ? 'pr-7' : 'pr-12') : ''}`}
                    >
                      <ShieldCheck size={12} className="shrink-0" />
                      <span className="flex-1 truncate">{roleLabel(r, roleLabels)}</span>
                    </button>
                    {canEditPermissions && (
                      <div className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 flex items-center gap-0.5">
                        <button
                          onClick={e => { e.stopPropagation(); setRenamingRole(r); }}
                          title="Rename role"
                          className="p-1 rounded text-slate-400 hover:text-violet-600 hover:bg-violet-50 transition"
                        >
                          <Pencil size={11} />
                        </button>
                        {!isProtect && (
                          <button
                            onClick={e => { e.stopPropagation(); confirmHideRole(r); }}
                            title="Hide role from invite form"
                            className="p-1 rounded text-slate-400 hover:text-amber-600 hover:bg-amber-50 transition"
                          >
                            <EyeOff size={11} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {/* Hidden roles restore strip */}
              {hiddenSystemRoles.length > 0 && canEditPermissions && (
                <div className="mt-2 pt-2 border-t border-slate-100">
                  <p className="text-[10px] font-medium text-slate-400 uppercase tracking-wide px-1 mb-1">Hidden</p>
                  {hiddenSystemRoles.map(r => (
                    <div key={r} className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg hover:bg-slate-50 group">
                      <span className="flex-1 text-[11px] text-slate-400 truncate">{roleLabel(r, roleLabels)}</span>
                      <button
                        onClick={() => restoreRoleMutate(r)}
                        title="Restore role"
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-slate-400 hover:text-emerald-600 hover:bg-emerald-50 transition"
                      >
                        <Eye size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Custom roles */}
              {customRoles.map(cr => {
                const isSel = selRole === cr.key;
                return (
                  <div key={cr.key} className="relative group">
                    <button onClick={() => setSelRole(cr.key)}
                      className={`w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-xs font-semibold text-left transition ring-1 ${
                        isSel ? 'text-white ring-transparent' : 'ring-slate-200 bg-white hover:bg-slate-50'
                      }`}
                      style={isSel ? { backgroundColor: cr.color } : {}}
                    >
                      <ShieldCheck size={12} className="shrink-0" style={!isSel ? { color: cr.color } : {}} />
                      <span className="flex-1 truncate" style={!isSel ? { color: cr.color } : {}}>{cr.label}</span>
                    </button>
                    {canEditPermissions && (
                      <div className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 flex items-center gap-0.5">
                        <button
                          onClick={e => { e.stopPropagation(); setEditingRole(cr); }}
                          title="Edit role"
                          className="p-1 rounded text-slate-400 hover:text-violet-600 hover:bg-violet-50 transition"
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          onClick={e => { e.stopPropagation(); confirmDeleteRole(cr.key, cr.label); }}
                          title="Delete role"
                          className="p-1 rounded text-slate-400 hover:text-red-500 hover:bg-red-50 transition"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* New Role button */}
              {canEditPermissions && (
                <button onClick={() => setShowCreateRole(true)}
                  className="w-full flex items-center gap-2 px-3 py-2.5 rounded-xl text-xs font-medium text-slate-500 hover:text-slate-700 hover:bg-slate-50 ring-1 ring-dashed ring-slate-200 transition"
                >
                  <Plus size={12} /> New Role
                </button>
              )}
            </>
          ) : usersLoading ? (
            <div className="space-y-2">{[...Array(4)].map((_,i) => <div key={i} className="h-12 bg-slate-100 rounded-xl animate-pulse" />)}</div>
          ) : users.length === 0 ? (
            <p className="text-xs text-slate-400 px-2 py-4 text-center">No users in school.</p>
          ) : (
            <>
            <div className="relative mb-1">
              <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                value={userQuery}
                onChange={e => setUserQuery(e.target.value)}
                placeholder="Search by name or role…"
                aria-label="Search users by name or role"
                className="w-full pl-8 pr-7 py-2 text-xs rounded-xl ring-1 ring-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10"
              />
              {userQuery && (
                <button onClick={() => setUserQuery('')} title="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-600">
                  <X size={12} />
                </button>
              )}
            </div>
            {userQuery && (
              <p className="text-[10px] text-slate-400 px-1">{shownUsers.length} of {users.length} user{users.length === 1 ? '' : 's'}</p>
            )}
            {shownUsers.length === 0 && (
              <p className="text-xs text-slate-400 px-2 py-4 text-center">No users match “{userQuery}”.</p>
            )}
            {shownUsers.map(u => {
              const uid = u.id ?? u._id;
              const sel = selUser === uid;
              return (
                <button key={uid} onClick={() => setSelUser(uid)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left transition ring-1 ${sel ? 'ring-slate-800 bg-slate-900' : 'ring-slate-200 bg-white hover:bg-slate-50'}`}
                >
                  <div className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${sel ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'}`}>
                    {(u.name ?? u.email ?? '?')[0].toUpperCase()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-medium truncate ${sel ? 'text-white' : 'text-slate-700'}`}>{u.name ?? u.email}</p>
                    <p className={`text-[10px] truncate capitalize ${sel ? 'text-white/60' : 'text-slate-400'}`}>{roleLabelOf(u.role)}</p>
                  </div>
                </button>
              );
            })}
            </>
          )}
        </div>

        {/* ── Right: permission tree ── */}
        <div className="w-full md:flex-1 min-w-0 space-y-2">
          {(mode === 'role' && selRole) || (mode === 'user' && selUser) ? (
            <>
              {/* Legend */}
              <div className="flex flex-wrap items-center gap-4 px-4 py-2.5 bg-slate-50 rounded-xl border border-slate-200 text-[11px]">
                <span className="font-semibold text-slate-600">Legend:</span>
                <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-violet-600 inline-block" /><span className="text-slate-500">V = Visible</span></span>
                <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-amber-500 inline-block" /><span className="text-slate-500">E = Editable</span></span>
                <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-red-500 inline-block" /><span className="text-slate-500">D = Deletable</span></span>
                {!canEditPermissions && <span className="ml-auto font-medium text-amber-600">Read-only — you don't have permission to edit roles</span>}
                {mode === 'user' && selUser && (
                  <span className="ml-auto text-slate-400">Showing inherited role defaults + any user overrides</span>
                )}
              </div>

              {/* Module accordion rows */}
              {permissionCards(permModules).map(mod => {
                const isOpen = expanded[mod.key] !== false; // default open
                return (
                  <div key={mod.key} className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                    {/* Module header */}
                    <button
                      type="button"
                      onClick={() => setExpanded(p => ({ ...p, [mod.key]: !isOpen }))}
                      className="w-full flex items-center justify-between px-4 py-3 hover:bg-slate-50 transition text-left"
                    >
                      <span className="text-sm font-semibold text-slate-800">{mod.label}</span>
                      <div className="flex items-center gap-2 text-slate-400">
                        <span className="text-xs">{mod.rows.length} sub-modules</span>
                        <ChevronDown size={14} className={`transition-transform ${isOpen ? 'rotate-180' : ''}`} />
                      </div>
                    </button>

                    {/* Sub-module rows */}
                    {isOpen && (
                      <div className="border-t border-slate-100">
                        {/* Column headers */}
                        <div className="flex items-center px-4 py-1.5 bg-slate-50/70 border-b border-slate-100">
                          <span className="flex-1 text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Sub-module</span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="w-[18px] text-center text-[10px] font-bold text-violet-600">V</span>
                            <span className="w-[18px] text-center text-[10px] font-bold text-amber-500">E</span>
                            <span className="w-[18px] text-center text-[10px] font-bold text-red-500">D</span>
                          </div>
                        </div>

                        {mod.rows.map(sub => {
                          const pk   = sub.pk;
                          const cell = effectiveMap[pk] ?? { v:false, e:false, d:false };
                          return (
                            <div key={pk} className="flex items-center px-4 py-2.5 border-b border-slate-50 last:border-0 hover:bg-slate-50/50 transition">
                              <span className="flex-1 min-w-0 pr-3 text-sm text-slate-700">
                                {sub.label}
                                {sub.strict && <span className="block text-[11px] text-slate-400">{forFamily ? 'Staff only' : 'Off until ticked'}</span>}
                              </span>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {[['v', 'violet', 'Visible'], ['e', 'amber', 'Editable'], ['d', 'red', 'Deletable']].map(([k, color, name]) => (
                                  // Some rows show only the boxes that do something; strict rows none for families.
                                  (sub.strict && forFamily) || (sub.boxes && !sub.boxes.includes(k.toUpperCase()))
                                    ? <span key={k} className="w-[18px] h-[18px]" aria-hidden="true" />
                                    : <PChk key={k} checked={!!cell[k]} color={color} label={`${sub.label}: ${name}`} onChange={canEditPermissions ? () => toggle(pk, k) : undefined} />
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </>
          ) : (
            <div className="bg-white border border-slate-200 rounded-xl p-12 flex flex-col items-center gap-2">
              <ShieldCheck size={28} className="text-slate-300" />
              <p className="text-sm text-slate-400">Select a user from the list to view and configure their permissions.</p>
            </div>
          )}
        </div>
      </div>

      {/* Edit custom role modal */}
      {editingRole && (
        <EditCustomRoleModal
          role={editingRole}
          onClose={() => setEditingRole(null)}
          onSaved={updated => {
            qc.invalidateQueries({ queryKey: ['settings','custom-roles'] });
            qc.invalidateQueries({ queryKey: ['settings','users'] }); // refresh role pills
            setEditingRole(null);
            setToast({ msg: `Role "${updated?.label}" updated.`, type: 'success' });
          }}
        />
      )}

      {/* Rename system role modal */}
      {renamingRole && (
        <EditSystemRoleLabelModal
          roleKey={renamingRole}
          currentLabel={roleLabel(renamingRole, roleLabels)}
          hasOverride={!!roleLabels[renamingRole]}
          saving={renamingSaving || resettingLabel}
          onSave={label => renameRoleMutate({ roleKey: renamingRole, label })}
          onReset={() => resetRoleLabelMutate(renamingRole)}
          onClose={() => setRenamingRole(null)}
        />
      )}

      {/* Create custom role modal */}
      <AnimatePresence>
        {showCreateRole && (
          <CreateCustomRoleModal
            onClose={() => setShowCreateRole(false)}
            onCreated={newRole => {
              qc.invalidateQueries({ queryKey: ['settings','custom-roles'] });
              setShowCreateRole(false);
              setSelRole(newRole?.key ?? selRole);
              setToast({ msg: `Role "${newRole?.label}" created. Configure its permissions and save.`, type: 'success' });
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   SUBSCRIPTION TAB — pay Msingi platform subscription via M-Pesa
   ══════════════════════════════════════════════════════════════ */
/* Portal tiers — mirrors server/config/pricing.js */
const PORTAL_TIERS_SETTINGS = {
  base:       { label: 'Base',       rate: 250, tagline: 'Admin & teacher portals',   color: 'text-slate-700',  bg: 'bg-slate-50',   border: 'border-slate-300' },
  student:    { label: 'Student',    rate: 300, tagline: 'Base + student portal',      color: 'text-indigo-700', bg: 'bg-indigo-50',  border: 'border-indigo-300', popular: true },
  family:     { label: 'Family',     rate: 350, tagline: 'Student + parent portal',    color: 'text-violet-700', bg: 'bg-violet-50',  border: 'border-violet-300' },
  enterprise: { label: 'Enterprise', rate: null, tagline: 'Full access · custom SLAs', color: 'text-amber-700',  bg: 'bg-amber-50',   border: 'border-amber-200'  },
};
/* Map legacy plan keys → portal tier keys */
const LEGACY_TO_TIER = { core: 'base', standard: 'student', premium: 'family', base: 'base', student: 'student', family: 'family', enterprise: 'enterprise' };

function SubscriptionTab() {
  const school       = useAuthStore(s => s.session?.school);
  const user         = useAuthStore(s => s.session?.user);
  const patchSchool  = useAuthStore(s => s.patchSchool);

  // session.school.plan is a snapshot cached at login — if platform admin
  // changes the plan while this session is already open, it's invisible
  // here until re-login. Since this tab is the one place a mismatch between
  // "what platform set" and "what we're showing" actually matters, always
  // pull the live value on mount rather than trusting the cached session.
  const { data: livePlanResp } = useQuery({
    queryKey:  ['settings', 'school', 'live-plan'],
    queryFn:   () => settingsApi.school.get(),
    staleTime: 0,
  });
  useEffect(() => {
    const live = livePlanResp?.data;
    if (live && (live.plan !== school?.plan || live.planExpiresAt !== school?.planExpiresAt)) {
      patchSchool({ plan: live.plan, planExpiresAt: live.planExpiresAt });
    }
  }, [livePlanResp]); // eslint-disable-line react-hooks/exhaustive-deps

  // The enrolled-student count used to price this payment used to be a
  // free-typed number defaulting to a hardcoded, meaningless 300 — not
  // read from anywhere real, and the server (mpesa.js's /subscription
  // route) trusted whatever the client sent to compute the charge amount,
  // with no cross-check against actual enrollment. Found and fixed
  // directly: this now reads the school's real active student count
  // (same query — status: 'active' — createBillingSnapshot() in
  // billing.js already uses server-side for the aligned "Generate
  // invoice" path below), and the server independently recomputes this
  // same count itself rather than trusting the request body — this field
  // is now display-only, matching what will actually be charged.
  const { data: activeCountResp, isLoading: countLoading } = useQuery({
    queryKey: ['students', 'active-count-for-billing'],
    queryFn:  () => studentsApi.list({ status: 'active', limit: 1 }),
    staleTime: 60_000,
  });
  const activeStudentCount = activeCountResp?.pagination?.total ?? null;

  // "Generate invoice" below used to compute academicYear/term from
  // schoolData.academicYear/termDates — the same legacy, unsynced fields
  // fixed above for the student count. Found directly: a real school
  // managed entirely through Settings → Academic Years has no
  // schools.termDates at all, so this button would tag the invoice with
  // term 1 by default and an empty/stale academicYear label regardless of
  // the school's real current year. Same fix, same source of truth as
  // everywhere else: the live-resolved current period.
  const currentPeriod = useCurrentAcademicPeriod();

  const [phone,        setPhone]        = useState(user?.phone || '');
  const [loading,      setLoading]      = useState(false);
  const [generating,   setGenerating]   = useState(false);
  const [result,       setResult]       = useState(null);
  const [error,        setError]        = useState('');

  const currentTierKey  = LEGACY_TO_TIER[school?.plan] || 'student';
  const currentTierMeta = PORTAL_TIERS_SETTINGS[currentTierKey] ?? PORTAL_TIERS_SETTINGS.student;
  const isEnterprise    = currentTierKey === 'enterprise';
  const expiry          = school?.planExpiresAt
    ? new Date(school.planExpiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    : null;
  const planExpired     = school?.planExpiresAt
    ? new Date(school.planExpiresAt) < new Date()
    : !!school?.planExpired;

  // Fetch current pending invoice
  const { data: invoiceData, refetch: refetchInvoice } = useQuery({
    queryKey:  ['billing-current'],
    queryFn:   () => billingApi.current().catch(() => ({ invoice: null })),
    select: d => d?.invoice ?? null,
  });

  const invoice      = invoiceData;
  // The tier being paid for is always the school's current plan — platform
  // admin is the sole authority over which tier that is (see server-side
  // enforcement in mpesa.js's /subscription route, which derives the tier
  // from schools.plan directly and ignores anything the client sends).
  const selectedRate = currentTierMeta.rate || 0;
  // If there's a pending invoice, use its amount; otherwise calculate from the
  // real active student count (see activeStudentCount above) — never a
  // manually-typed number.
  const termAmount   = invoice ? invoice.totalAmount : selectedRate * Math.max(1, activeStudentCount ?? 0);

  async function handleGenerate() {
    if (!currentPeriod.academicYear || !currentPeriod.termNumber) {
      setError('No current academic year/term configured yet — set one up in Settings → School → Academic Years first.');
      return;
    }
    setGenerating(true); setError(''); setResult(null);
    try {
      const body = {
        academicYear: currentPeriod.academicYear,
        term:         currentPeriod.termNumber,
      };

      const json = await billingApi.generate(body);
      if (!json.success) throw new Error(json.error?.message || 'Failed to generate invoice.');
      await refetchInvoice();
    } catch (err) {
      setError(err.message);
    } finally {
      setGenerating(false);
    }
  }

  async function handlePay() {
    if (!phone.trim())            { setError('Enter the M-Pesa number to charge.'); return; }
    if (!activeStudentCount)      { setError('No active students found — check the Students module before paying.'); return; }
    if (invoice && invoice.totalAmount < 1) {
      setError('This invoice is fully covered by referral credit — no payment is due.');
      return;
    }
    setLoading(true); setError(''); setResult(null);
    try {
      // studentCount is sent for logging/visibility only — the server
      // independently recomputes the real active count and ignores this
      // value when calculating the actual charge (see mpesa.js).
      const json = await mpesaApi.subscription({ phone: phone.trim(), studentCount: activeStudentCount });
      if (!json.success) throw new Error(json.error?.message || 'Payment initiation failed.');
      setResult(json);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      {planExpired && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] text-rose-800">
          <AlertTriangle size={15} className="mt-0.5 shrink-0 text-rose-500" />
          <div>
            <p className="font-semibold">Subscription expired{expiry ? ` on ${expiry}` : ''}</p>
            <p className="mt-0.5 text-rose-700">
              Staff features remain available. Student and parent portal logins pause after the grace period
              until the subscription is renewed. Pay below, or contact your platform administrator to change tier.
            </p>
          </div>
        </div>
      )}
      {/* Current plan status */}
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="flex items-center gap-3 mb-4">
          <div className="w-9 h-9 rounded-lg bg-indigo-50 flex items-center justify-center">
            <CreditCard size={16} className="text-indigo-600" />
          </div>
          <div>
            <h3 className="text-sm font-semibold text-slate-800">Current Plan</h3>
            <p className="text-xs text-slate-400">Msingi platform subscription</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold ${currentTierMeta.bg} ${currentTierMeta.color} border ${currentTierMeta.border}`}>
            <Zap size={12} />
            {currentTierMeta.label}
          </span>
          {expiry && (
            <span className="text-xs text-slate-400">Active until {expiry}</span>
          )}
          {!expiry && isEnterprise && (
            <span className="text-xs text-emerald-600 font-medium">Full access · Bootstrap trial</span>
          )}
          {!expiry && !isEnterprise && (
            <span className="text-xs text-amber-600 font-medium">No active subscription — limited access</span>
          )}
        </div>
      </div>

      {/* Portal tiers — informational only. Changing tier is a platform-admin
          action (Platform Dashboard → Schools → Change Plan), not something a
          school can do here — this pays for the current tier, it doesn't
          select a new one. */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-700">Portal Tiers</h3>
          <p className="text-xs text-slate-400 mt-0.5">All tiers include every ERP module. To change your school's tier, contact your platform administrator.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {Object.entries(PORTAL_TIERS_SETTINGS).filter(([k]) => k !== 'enterprise').map(([key, meta]) => (
            <div
              key={key}
              className={`relative text-left p-4 rounded-xl border-2 ${currentTierKey === key ? `${meta.border} ${meta.bg}` : 'border-slate-200'}`}
            >
              {currentTierKey === key && (
                <span className="absolute -top-2.5 left-3 bg-indigo-600 text-white text-[10px] font-bold px-2 py-0.5 rounded-full">Your Plan</span>
              )}
              <p className={`text-sm font-semibold ${meta.color}`}>{meta.label}</p>
              <p className="text-xl font-bold text-slate-800 mt-1">
                KSh {meta.rate}<span className="text-xs font-normal text-slate-400"> /student/term</span>
              </p>
              <p className="text-xs text-slate-400 mt-1">{meta.tagline}</p>
            </div>
          ))}
        </div>

        {/* Enterprise CTA */}
        <div className="flex items-center gap-3 p-4 rounded-xl bg-amber-50 border border-amber-200">
          <div className="flex-1">
            <p className="text-sm font-semibold text-amber-800">Enterprise</p>
            <p className="text-xs text-amber-600 mt-0.5">Custom SLAs, white-label, dedicated support. Talk to us.</p>
          </div>
          <a href="mailto:sales@msingi.io" className="flex items-center gap-1.5 text-xs font-semibold text-amber-700 hover:text-amber-900 whitespace-nowrap">
            Contact sales <ArrowRight size={12} />
          </a>
        </div>
      </div>

      {/* Payment — pays for the school's current tier only; not shown for
          Enterprise, which has no self-service rate. */}
      {!isEnterprise && (
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2">
          <Smartphone size={14} className="text-emerald-500" />
          <h3 className="text-sm font-semibold text-slate-700">Pay via M-Pesa STK Push</h3>
          <span className="ml-auto text-[10px] font-semibold bg-emerald-50 text-emerald-700 px-2 py-0.5 rounded-full border border-emerald-200">Instant</span>
        </div>
        <p className="text-xs text-slate-400">
          Priced from your school's real active student count — the term amount is
          calculated automatically. An STK push will be sent to your M-Pesa number.
        </p>

        {/* Invoice panel — shows auto-generated invoice or manual fallback */}
        {invoice ? (
          <div className="p-4 rounded-xl bg-indigo-50 border border-indigo-200 space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-xs font-semibold text-indigo-700 uppercase tracking-wide">Current Invoice</p>
                <p className="text-[10px] text-indigo-500 mt-0.5">{invoice.invoiceRef} · {invoice.academicYear} Term {invoice.term}</p>
              </div>
              <div className="text-right">
                <p className="text-2xl font-bold text-indigo-800">KSh {invoice.totalAmount.toLocaleString()}</p>
                <p className="text-[10px] text-indigo-500">{invoice.activeCount} students × KSh {invoice.ratePerStudent}</p>
              </div>
            </div>
            {invoice.referralDiscount && (
              <div className="flex items-center justify-between pt-2 border-t border-indigo-200/60 text-[11px] text-emerald-700">
                <span>
                  Referral credit
                  {invoice.referralDiscount.type === 'percent' ? ` (${invoice.referralDiscount.value}%)` : ''}
                  {invoice.originalAmount ? ` · was KSh ${invoice.originalAmount.toLocaleString()}` : ''}
                </span>
                <span className="font-semibold">- KSh {invoice.referralDiscount.amount.toLocaleString()}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200">
              <div className="flex-1">
                <label className="block text-xs font-medium text-slate-600 mb-1">Active students this term</label>
                <div className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2 bg-slate-100 text-slate-700 flex items-center gap-2">
                  {countLoading ? (
                    <Loader2 size={13} className="animate-spin text-slate-400" />
                  ) : (
                    <span className="font-semibold">{activeStudentCount ?? 0}</span>
                  )}
                </div>
                <p className="text-[10px] text-slate-400 mt-1">Counted live from Students — not editable here.</p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-xs text-slate-400 mb-1">Term total</p>
                <p className="text-xl font-bold text-slate-800">KSh {termAmount.toLocaleString()}</p>
                <p className="text-[10px] text-slate-400">{activeStudentCount ?? 0} × KSh {selectedRate}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={handleGenerate}
              disabled={generating || currentPeriod.isLoading || !currentPeriod.academicYear}
              className="flex items-center gap-2 text-xs font-medium text-slate-500 hover:text-indigo-600 transition-colors disabled:opacity-50"
            >
              {generating ? <Loader2 size={12} className="animate-spin" /> : <RefreshCcw size={12} />}
              Generate invoice from active student count
            </button>
          </div>
        )}

        {error && (
          <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2.5 text-sm text-red-700 flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            {error}
          </div>
        )}

        {result && (
          <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2.5 text-sm text-emerald-700 flex items-start gap-2">
            <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">STK push sent!</p>
              <p className="text-xs mt-0.5">{result.message}</p>
            </div>
          </div>
        )}

        <div className="flex gap-3">
          <div className="flex-1">
            <label className="block text-xs font-medium text-slate-600 mb-1">M-Pesa Number</label>
            <input
              type="tel"
              value={phone}
              onChange={e => { setPhone(e.target.value); setError(''); }}
              placeholder="0712 345 678 or +254..."
              className="w-full text-sm border border-slate-200 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400"
            />
          </div>
          <div className="flex items-end">
            <button
              type="button"
              onClick={handlePay}
              disabled={loading || !phone.trim() || countLoading || !activeStudentCount || (invoice && invoice.totalAmount < 1)}
              className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50 transition-colors"
            >
              {loading ? <Loader2 size={14} className="animate-spin" /> : <Smartphone size={14} />}
              {invoice && invoice.totalAmount < 1 ? 'No payment due' : `Pay KSh ${termAmount.toLocaleString()}`}
            </button>
          </div>
        </div>

        <p className="text-[10px] text-slate-400 flex items-center gap-1">
          <Lock size={10} />
          Payment is processed directly by Safaricom. Msingi does not store M-Pesa PINs.
        </p>
      </div>
      )}

      {/* Billing history */}
      <BillingHistory />

      {/* Referral program — anyone can refer a school; this is the
          in-app entry point for the school's own admin. */}
      <div className="rounded-xl border border-indigo-200 bg-gradient-to-r from-indigo-50 to-violet-50 p-5 flex flex-wrap items-center gap-4">
        <div className="flex-1 min-w-[220px]">
          <h3 className="text-sm font-semibold text-indigo-900">Know a school that should run on Msingi?</h3>
          <p className="mt-1 text-xs text-indigo-700/80">
            Refer them and earn a cash reward after their first subscription payment — no account or limit required.
          </p>
        </div>
        <Link to="/refer" className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-indigo-700">
          Get your referral code <ArrowRight size={13} />
        </Link>
      </div>
    </div>
  );
}

function BillingHistory() {
  const { data: history = [] } = useQuery({
    queryKey: ['billing-history'],
    queryFn: async () => {
      const json = await billingApi.history();
      return json.success ? json.data : [];
    },
  });

  if (!history.length) return null;

  const STATUS_STYLE = {
    pending: 'bg-amber-50 text-amber-700 border-amber-200',
    paid:    'bg-emerald-50 text-emerald-700 border-emerald-200',
    overdue: 'bg-red-50 text-red-700 border-red-200',
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="flex items-center gap-2 mb-4 pb-2 border-b border-slate-100">
        <Clock size={14} className="text-slate-400" />
        <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Billing History</h3>
      </div>
      <div className="space-y-2">
        {history.map(inv => (
          <div key={inv.id} className="flex items-center gap-3 py-2 border-b border-slate-50 last:border-0">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-slate-800">{inv.invoiceRef}</p>
              <p className="text-xs text-slate-400">{inv.academicYear} · Term {inv.term} · {inv.activeCount} students</p>
            </div>
            <div className="text-right shrink-0">
              <p className="text-sm font-semibold text-slate-800">KSh {inv.totalAmount.toLocaleString()}</p>
              {inv.referralDiscount && (
                <p className="text-[10px] text-emerald-600">
                  Referral -KSh {inv.referralDiscount.amount.toLocaleString()}
                </p>
              )}
              {inv.paidAt && <p className="text-[10px] text-slate-400">{new Date(inv.paidAt).toLocaleDateString('en-GB')}</p>}
            </div>
            <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border capitalize ${STATUS_STYLE[inv.status] || 'bg-slate-50 text-slate-600 border-slate-200'}`}>
              {inv.status}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   SYSTEM TAB — system info + data management
   ══════════════════════════════════════════════════════════════ */
function SystemTab() {
  const school = useAuthStore(s => s.session?.school);
  const user   = useAuthStore(s => s.session?.user);
  const [exporting, setExporting] = useState(false);
  // school.academicYear is the legacy free-text label, only ever set at
  // onboarding and never kept in sync with the real Academic Years CRUD —
  // found directly showing a school's PRIOR year here while its actual
  // active year (Settings → School → Academic Years) had already moved on.
  // Same live source of truth as everywhere else in the app.
  const currentPeriod = useCurrentAcademicPeriod();

  const planBadgeColor = {
    free:       'bg-slate-100 text-slate-600',
    starter:    'bg-blue-50 text-blue-700',
    premium:    'bg-violet-50 text-violet-700',
    enterprise: 'bg-amber-50 text-amber-700',
  };

  const plan = school?.plan ?? 'premium';

  async function handleExport() {
    setExporting(true);
    try {
      const { importExport } = await import('@/api/client.js');
      await importExport.exportCSV('students');
    } catch {
      /* silent — the browser will show the download or error */
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-5">

      {/* School info card */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
          <Server size={14} className="text-slate-400" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">System Information</h3>
        </div>
        <div className="grid grid-cols-2 gap-y-3 text-sm">
          {[
            ['School ID',    school?.id ?? school?.slug ?? '—'],
            ['Platform',     'Msingi School ERP'],
            ['Subscription', <span key="plan" className={`inline-flex px-2 py-0.5 text-[11px] font-semibold rounded-full capitalize ${planBadgeColor[plan] ?? planBadgeColor.premium}`}>{plan}</span>],
            ['Version',      'v4.19.0'],
            ['Timezone',     school?.timezone ?? 'Africa/Nairobi'],
            ['Currency',     school?.currency ?? 'KES'],
            ['Academic Year',currentPeriod.academicYear ?? school?.academicYear ?? '—'],
            ['Terms/Year',   school?.termsPerYear ?? 3],
          ].map(([label, value]) => (
            <div key={label} className="space-y-0.5">
              <p className="text-[11px] font-medium text-slate-400 uppercase tracking-wide">{label}</p>
              <p className="text-sm font-medium text-slate-700">{value}</p>
            </div>
          ))}
        </div>
      </div>

      {/* Data management */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
          <Database size={14} className="text-slate-400" />
          <h3 className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Data Management</h3>
        </div>
        <div className="space-y-3">
          <DataAction
            icon={<Download size={15} />}
            title="Export Students"
            desc="Download all active student records as a CSV file"
            buttonLabel={exporting ? 'Exporting…' : 'Export CSV'}
            buttonColor="bg-slate-900 hover:bg-slate-800"
            loading={exporting}
            onClick={handleExport}
          />
          <DataAction
            icon={<Download size={15} />}
            title="Export Teachers"
            desc="Download all teacher records as a CSV file"
            buttonLabel="Export CSV"
            buttonColor="bg-slate-900 hover:bg-slate-800"
            onClick={async () => {
              const { importExport } = await import('@/api/client.js');
              await importExport.exportCSV('teachers');
            }}
          />
          <div className="pt-1">
            <p className="text-xs text-slate-400">
              Import and export are now available directly in each module: Students, Teachers, Classes, Timetable, and Finance.
            </p>
          </div>
        </div>
      </div>

      {/* No "Open Platform Console" card here — it was gated on
          user.role === 'superadmin', a per-school RBAC role every school's
          own admin holds, not a platform credential. Every school's admin
          saw this as if it were a real feature; /api/ops/health and
          /api/ops/certs behind it ran unscoped, platform-wide across every
          school. Now gated on a genuine platform-admin session (which a
          school login never has), so this card would only ever 401 for
          anyone who could see it — removed rather than left as a dead
          link. Platform operators use platform.html for this. */}

      {/* Danger zone */}
      <div className="bg-white border border-red-200 rounded-xl p-5 space-y-4">
        <div className="flex items-center gap-2 pb-2 border-b border-red-100">
          <AlertTriangle size={14} className="text-red-400" />
          <h3 className="text-xs font-semibold text-red-500 uppercase tracking-wider">Danger Zone</h3>
        </div>
        <div className="bg-red-50 rounded-lg px-4 py-3 text-xs text-red-700 space-y-1">
          <p className="font-semibold">Destructive operations are managed by your Msingi account manager.</p>
          <p>To permanently delete school data, reset academic records, or deactivate your account, please contact support at support@msingi.io</p>
        </div>
      </div>
    </div>
  );
}

function DataAction({ icon, title, desc, buttonLabel, buttonColor, loading, onClick }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 border-b border-slate-100 last:border-0">
      <div className="flex items-start gap-3">
        <div className="w-8 h-8 rounded-lg bg-slate-100 flex items-center justify-center text-slate-500 shrink-0 mt-0.5">
          {icon}
        </div>
        <div>
          <p className="text-sm font-medium text-slate-700">{title}</p>
          <p className="text-xs text-slate-400 mt-0.5">{desc}</p>
        </div>
      </div>
      <button
        onClick={onClick}
        disabled={loading}
        className={`shrink-0 flex items-center gap-1.5 ${buttonColor} disabled:opacity-50 text-white text-xs font-medium px-3 py-2 rounded-lg transition`}
      >
        {loading && <Loader2 size={12} className="animate-spin" />}
        {buttonLabel}
      </button>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   NOTIFICATIONS TAB
   Per-event, per-channel notification configuration matrix.
   ══════════════════════════════════════════════════════════════ */

/* ── Event registry — fetched live from GET /api/settings/notifications'
   `registry`/`groups` fields (server/utils/notif-settings.js), never
   hand-copied here. A client-side duplicate of this exact list used to
   exist and had already drifted out of sync with the server (the
   "Coming soon" disabled-toggle bug below was a symptom of exactly that:
   a client-only implemented flag nobody was keeping honest). ── */
const GROUP_ICONS = {
  communication: MessageSquare,
  academic:      BookOpen,
  finance:       CreditCard,
  attendance:    Calendar,
  behaviour:     ShieldCheck,
  account:       Shield,
};

/* registry: { [key]: {label,desc,group,audience,channels,alwaysOn,implemented} }
   → [{ key, ...fields, channels: ['email', ...declared] }]
   `channels` here is the list of channels the event declares, which
   for events with a push delivery path is ['email','inApp','push'].
   A channel that is absent renders as a dimmed placeholder. */
function _eventsFromRegistry(registry) {
  return Object.entries(registry || {}).map(([key, ev]) => ({
    key,
    ...ev,
    channels: Object.keys(ev.channels || {}),
  }));
}

const AUDIENCE_PILL = {
  staff:    'bg-violet-50 text-violet-700 border-violet-200',
  parents:  'bg-emerald-50 text-emerald-700 border-emerald-200',
  students: 'bg-amber-50 text-amber-700 border-amber-200',
};

const CHANNEL_META = {
  email: { label: 'Email', Icon: Mail },
  inApp: { label: 'In-App', Icon: Bell },
  push:  { label: 'Push',  Icon: Smartphone },
};

/* ── Toggle switch primitive ─────────────────────────────── */
/* The switch is only ever named by its caller (aria-label), because
   the icon+text next to it is a separate element screen readers
   cannot unambiguously associate with the control. The label is
   derived from "event label — channel label", which reads correctly
   in a switch-list traversal. */
function Toggle({ checked, onChange, disabled = false, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-emerald-700
        ${disabled
          ? 'cursor-not-allowed bg-slate-200 ring-1 ring-slate-500'
          : 'cursor-pointer ' + (checked ? 'bg-emerald-600' : 'bg-slate-300')}`}
    >
      {/* Off state carries a non-colour cue: a Minus glyph inside the
          knob. Knob position alone is invisible to a screen reader and
          unreliable to a low-vision user at 10px label sizes. */}
      {checked
        ? <span className={`inline-block h-3.5 w-3.5 translate-x-[18px] rounded-full shadow-sm transition-transform duration-200 ${disabled ? 'bg-slate-500' : 'bg-white'}`} />
        : <span className="relative inline-flex h-3.5 w-3.5 translate-x-0.5 items-center justify-center rounded-full bg-white shadow-sm transition-transform duration-200">
            <Minus className="text-slate-500" strokeWidth={3.5} size={10} />
          </span>}
    </button>
  );
}

/* ── Channel toggle column — icon + label + switch ─────── */
/* Rendered by every event row so the three columns are pixel-identical
   whether the channel is enabled, undeclared (dimmed placeholder) or
   locked (alwaysOn). */
function ChannelToggle({ ch, chLabel, ChIcon, hasChannel, isOn, alwaysOn, implemented, accessibleName, onToggle }) {
  if (!hasChannel) {
    return (
      <div className="flex w-[58px] flex-col items-center gap-1 opacity-60 select-none sm:w-[64px]">
        <ChIcon size={13} className="text-slate-500" />
        <span className="text-[10px] font-medium text-slate-600">{chLabel}</span>
        {/* Presentational stand-in for a control that does not exist:
            not a button, and kept out of the a11y tree so it is not
            announced as a switch. */}
        <div className="flex h-5 w-9 items-center justify-center rounded-full bg-slate-200" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="flex w-[58px] flex-col items-center gap-1 sm:w-[64px]">
      <ChIcon size={13} className={isOn ? 'text-slate-600' : 'text-slate-500'} />
      <span className={`text-[10px] font-medium ${isOn ? 'text-slate-700' : 'text-slate-600'}`}>
        {chLabel}
      </span>
      {alwaysOn ? (
        <span
          className="flex h-5 items-center gap-1 text-slate-500"
          aria-label={`${accessibleName}: always on — cannot be disabled`}
          title={`${accessibleName}: always on — cannot be disabled`}
          role="img"
        >
          <span className="inline-block h-3.5 w-3.5 rounded-full bg-slate-800" />
          <Lock size={9} className="text-slate-500" />
        </span>
      ) : (
        <Toggle
          checked={isOn}
          onChange={val => onToggle(ch, val)}
          disabled={!implemented}
          label={accessibleName}
        />
      )}
    </div>
  );
}

function NotificationsTab() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const showT = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3500);
  };

  /* ── Load current settings — data/registry/groups all come from the
     same response, live, so the client never re-derives or hand-copies
     server/utils/notif-settings.js's registry. ──────────────────── */
  const { data, isLoading } = useQuery({
    queryKey: ['settings', 'notifications'],
    queryFn:  () => settingsApi.notifications.get(),
    staleTime: 30_000,
  });

  const NOTIF_EVENTS = useMemo(() => _eventsFromRegistry(data?.registry), [data?.registry]);
  const NOTIF_GROUPS = useMemo(() => (data?.groups ?? []).map(g => ({ ...g, Icon: GROUP_ICONS[g.key] ?? Bell })), [data?.groups]);

  /* ── Local editable state ──────────────────────────────── */
  const [cfg, setCfg] = useState(null);

  // Server's response is already fully merged with defaults (channels +
  // frequency) — the client just adopts it as-is, once.
  const serverCfg = data?.data;
  const [initialised, setInitialised] = useState(false);
  if (serverCfg && !initialised) {
    setCfg(serverCfg);
    setInitialised(true);
  }

  /* ── Save mutation ─────────────────────────────────────── */
  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: () => settingsApi.notifications.update(cfg),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['settings', 'notifications'] });
      showT('Notification settings saved.');
    },
    onError: err => showT(err?.message ?? 'Failed to save settings.', 'error'),
  });

  /* ── Toggle a single channel for an event ──────────────── */
  function toggle(eventKey, channel, val) {
    setCfg(prev => ({
      ...prev,
      [eventKey]: { ...prev[eventKey], [channel]: val },
    }));
  }

  /* ── Immediate vs daily-digest — email channel only ──────── */
  function setFrequency(eventKey, frequency) {
    setCfg(prev => ({
      ...prev,
      [eventKey]: { ...prev[eventKey], frequency },
    }));
  }

  /* ── Dirty check — serverCfg is already fully merged, so a plain
     deep-equal is enough. ─────────────────────────────────────── */
  const isDirty = cfg && serverCfg ? JSON.stringify(cfg) !== JSON.stringify(serverCfg) : false;

  const activeCfg = cfg ?? {};

  return (
    <div className="space-y-6">
      {/* Toast */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
            className={`fixed top-4 right-4 z-50 flex items-center gap-2 px-4 py-3 rounded-xl shadow-lg text-sm font-medium
              ${toast.type === 'error' ? 'bg-red-600 text-white' : 'bg-slate-900 text-white'}`}
          >
            {toast.type === 'error' ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
            {toast.msg}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Page header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Notification Settings</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Control which events trigger notifications and through which channels.
          </p>
        </div>
        <button
          onClick={() => save()}
          disabled={!isDirty || saving || isLoading}
          className="btn-primary btn-sm flex items-center gap-1.5"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </div>

      {/* Channel legend — wraps at narrow widths. The per-channel
          explanation was removed (it repeated "sent directly to users"
          three times and forced ~516px of legend into a 390px card). */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 bg-slate-50 rounded-xl border border-slate-200">
        <p className="text-xs text-slate-500 font-medium">Channels:</p>
        {Object.entries(CHANNEL_META).map(([ch, { label, Icon }]) => (
          <div key={ch} className="flex items-center gap-1.5 text-xs text-slate-600">
            <Icon size={13} className="text-slate-400" />
            <span className="font-medium">{label}</span>
          </div>
        ))}
        <div className="flex items-center gap-1.5 text-xs text-slate-500 sm:ml-auto">
          <Lock size={11} className="text-slate-500" />
          <span>Always on — cannot be disabled</span>
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-4">
          {[1,2,3,4,5].map(i => (
            <div key={i} className="h-32 bg-slate-100 rounded-xl animate-pulse" />
          ))}
        </div>
      ) : (
        NOTIF_GROUPS.map(group => {
          const groupEvents = NOTIF_EVENTS.filter(ev => ev.group === group.key);
          if (!groupEvents.length) return null;
          const { Icon: GIcon } = group;

          return (
            // No overflow-hidden on this card: it clipped the Frequency select's
            // focus ring and its own shadow at narrow widths. The stack is laid
            // out inside the row's padding instead.
            <div key={group.key} className="bg-white rounded-xl border border-slate-200">
              {/* Group header */}
              <div className="flex items-center gap-2.5 px-5 py-3.5 bg-slate-50 border-b border-slate-200">
                <GIcon size={14} className="text-slate-500" />
                <h3 className="text-sm font-semibold text-slate-700">{group.label}</h3>
              </div>

              {/* Events */}
              <div className="divide-y divide-slate-100">
                {groupEvents.map((ev, idx) => {
                  const evCfg = activeCfg[ev.key] ?? {};

                  return (
                    /* Stacked below 640px: the three channel toggles plus the
                       Frequency select (~300px of controls) never fit inside a
                       390px card beside the event label, so the label takes the
                       full first line and the controls sit on their own wrapping
                       line. This also stops the label being squeezed to zero
                       and the Frequency select being clipped by the card's
                       overflow-hidden. */
                    <div
                      key={ev.key}
                      className={`flex flex-col gap-3 px-4 py-4 transition-colors sm:flex-row sm:items-center sm:gap-4 sm:px-5
                        ${ev.alwaysOn ? 'bg-slate-50/40' : 'hover:bg-slate-50/50'}`}
                    >
                      {/* Event info — full width on mobile */}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-sm font-medium text-slate-800">{ev.label}</p>
                          {ev.alwaysOn && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-amber-50 text-amber-700 border-amber-200">
                              <Lock size={9} />
                              Always on
                            </span>
                          )}
                          {!ev.implemented && (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded border bg-sky-50 text-sky-700 border-sky-200">
                              <Clock size={9} />
                              Coming soon
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5">{ev.desc}</p>
                        <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
                          {ev.audience.map(a => (
                            <span
                              key={a}
                              className={`inline-flex text-[10px] font-medium px-1.5 py-0.5 rounded border capitalize ${AUDIENCE_PILL[a] ?? 'bg-slate-100 text-slate-600 border-slate-200'}`}
                            >
                              {a}
                            </span>
                          ))}
                        </div>
                      </div>

                      {/* Channel toggles — own line below 640px, wraps rather than
                          overflow: 3 × 58px + Frequency 100px cannot fit 390px */}
                      <div className="flex flex-wrap items-start gap-x-2 gap-y-3 sm:shrink-0 sm:flex-nowrap sm:items-center sm:gap-x-5">
                        {(['email', 'inApp', 'push']).map(ch => {
                          const { label: chLabel, Icon: ChIcon } = CHANNEL_META[ch];
                          const hasChannel = ev.channels.includes(ch);
                          const isOn = ev.alwaysOn ? (ch === 'email') : (evCfg[ch] ?? false);
                          const accessibleName = `${ev.label} — ${chLabel}`;

                          return (
                            <ChannelToggle
                              key={ch}
                              ch={ch}
                              chLabel={chLabel}
                              ChIcon={ChIcon}
                              hasChannel={hasChannel}
                              isOn={isOn}
                              alwaysOn={ev.alwaysOn}
                              implemented={ev.implemented}
                              accessibleName={accessibleName}
                              onToggle={channel => toggle(ev.key, channel, !isOn)}
                            />
                          );
                        })}

                        {/* Frequency — email channel only, and only once it's actually on */}
                        {ev.channels.includes('email') && !ev.alwaysOn && (evCfg.email ?? false) && (
                          <div className="flex w-[100px] flex-col items-center gap-1">
                            <label
                              htmlFor={`freq-${ev.key}`}
                              className="text-[10px] font-medium text-slate-600"
                            >
                              Frequency
                            </label>
                            <select
                              id={`freq-${ev.key}`}
                              value={evCfg.frequency ?? 'immediate'}
                              onChange={e => setFrequency(ev.key, e.target.value)}
                              disabled={!ev.implemented}
                              className="w-full rounded-md border border-slate-300 bg-white px-1.5 py-1 text-[11px] text-slate-700 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              <option value="immediate">Immediate</option>
                              <option value="daily_digest">Daily digest</option>
                            </select>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}

      {/* Bottom save bar — appears when there are unsaved changes */}
      <AnimatePresence>
        {isDirty && (
          <motion.div
            initial={{ opacity: 0, y: 16 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 16 }}
            className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-5 py-3 bg-slate-900 text-white rounded-2xl shadow-2xl text-sm"
          >
            <span className="text-slate-300">You have unsaved notification changes</span>
            <button
              onClick={() => setCfg(serverCfg)}
              className="text-slate-400 hover:text-white transition text-xs px-2 py-1 rounded-lg hover:bg-slate-800"
            >
              Discard
            </button>
            <button
              onClick={() => save()}
              disabled={saving}
              className="flex items-center gap-1.5 bg-white text-slate-900 hover:bg-slate-100 transition px-3 py-1.5 rounded-lg text-xs font-semibold"
            >
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
              {saving ? 'Saving…' : 'Save'}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   MODULES TAB — admin can toggle and reorder sidebar modules
   Changes saved to school.moduleConfig and apply to all users
   ══════════════════════════════════════════════════════════════ */

const SEC_BADGE = {
  'Academic Management': 'bg-blue-50 text-blue-700 border-blue-200',
  'Student Services':    'bg-amber-50 text-amber-700 border-amber-200',
  Operations:            'bg-violet-50 text-violet-700 border-violet-200',
  Communication:         'bg-cyan-50 text-cyan-700 border-cyan-200',
  Analytics:             'bg-emerald-50 text-emerald-700 border-emerald-200',
};

// Only registry keys that correspond to a real Sidebar nav item are
// genuine on/off toggles — e.g. 'exams'/'assessment'/'report_cards'
// are separate PERMISSION rows in the registry but all fold under a
// single nav entry ('grades' for Exams, 'report_cards' for its own
// page); showing them as their own toggle rows here would do nothing.
// The toggleable set is derived the same way Sidebar derives its own
// nav list (deriveNavModules), so the two can never drift apart.
function initModuleList(registry, savedConfig, toggleableKeys) {
  const cfgMap = buildModuleConfigMap(savedConfig);
  return registry
    .filter(m => toggleableKeys.has(m.key))
    .map((m, i) => ({ key: m.key, label: m.label, section: m.section,
      enabled: cfgMap[m.key]?.enabled ?? true, order: cfgMap[m.key]?.order ?? i }))
    .sort((a, b) => a.order - b.order);
}

function ModulesTab() {
  const patchSchool = useAuthStore(s => s.patchSchool);
  const savedConfig = useAuthStore(s => s.session?.school?.moduleConfig);
  const moduleRegistry = useAuthStore(s => s.session?.moduleRegistry);
  const isAdmin = useAuthStore(s => [s.session?.user?.role, ...(s.session?.user?.roles ?? [])].some(r => r === 'admin' || r === 'superadmin'));
  const toggleableKeys = useMemo(
    () => new Set(deriveNavModules(moduleRegistry).map(m => m.key)),
    [moduleRegistry]
  );

  /* Live module registry from server — single source of truth */
  const { data: registryData } = useQuery({
    queryKey: ['settings','modules'],
    queryFn:  () => settingsApi.modules(),
    staleTime: Infinity,
  });
  const registry = registryData?.data ?? [];

  const [modules, setModules] = useState([]);
  const [toast,   setToast]   = useState(null);

  /* Re-seed list whenever registry or saved config changes */
  useEffect(() => {
    if (registry.length) setModules(initModuleList(registry, savedConfig, toggleableKeys));
  }, [registry, savedConfig, toggleableKeys]);
  const showT = (msg, type = 'success') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3500); };

  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: (cfg) => settingsApi.school.update({ moduleConfig: cfg }),
    onSuccess: (_, cfg) => {
      patchSchool({ moduleConfig: cfg });
      showT('Saved — sidebar updated for all users.');
    },
    onError: err => showT(err?.message ?? 'Failed to save module settings.', 'error'),
  });

  function toggle(key) {
    setModules(prev => prev.map(m => m.key === key ? { ...m, enabled: !m.enabled } : m));
  }

  function move(index, dir) {
    setModules(prev => {
      const next = [...prev];
      const target = index + dir;
      if (target < 0 || target >= next.length) return prev;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function handleSave() {
    const cfg = modules.map((m, i) => ({ key: m.key, enabled: m.enabled, order: i }));
    save(cfg);
  }

  return (
    <div className="space-y-6">
      {/* Header row */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Navigation Modules</h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Use the arrows to reorder or toggle modules on/off. Changes apply to all staff accounts in your school.
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          <AnimatePresence>
            {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
          </AnimatePresence>
          <button
            onClick={handleSave}
            disabled={saving}
            className="flex items-center gap-1.5 px-4 py-2 text-sm font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-700 disabled:opacity-60 transition"
          >
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            Save order
          </button>
        </div>
      </div>

      {/* Fixed modules note */}
      <div className="flex items-start gap-2 px-4 py-3 bg-amber-50 border border-amber-200 rounded-xl text-sm text-amber-800">
        <Info size={14} className="mt-0.5 shrink-0 text-amber-500" />
        <span>
          <strong className="font-semibold">Dashboard · Settings · Changelog · Help Centre</strong>{' '}
          are always visible and cannot be hidden or reordered.
        </span>
      </div>

      {isAdmin && <StaffPerformanceSwitch />}

      {/* Module list */}
      <div className="rounded-xl border border-slate-200 overflow-hidden divide-y divide-slate-100">
        {modules.map((mod, index) => (
          <div
            key={mod.key}
            className={`flex items-center gap-3 px-4 py-3 transition-colors ${
              mod.enabled ? 'bg-white' : 'bg-slate-50'
            }`}
          >
            {/* Up / Down arrows */}
            <div className="flex flex-col shrink-0">
              <button
                onClick={() => move(index, -1)}
                disabled={index === 0}
                className="p-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-20 rounded transition"
                title="Move up"
              >
                <ChevronUp size={14} />
              </button>
              <button
                onClick={() => move(index, 1)}
                disabled={index === modules.length - 1}
                className="p-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-20 rounded transition"
                title="Move down"
              >
                <ChevronDown size={14} />
              </button>
            </div>

            {/* Position badge */}
            <span className="w-5 text-center text-[11px] text-slate-400 font-mono tabular-nums shrink-0">
              {index + 1}
            </span>

            {/* Name */}
            <span className={`flex-1 text-sm font-medium ${mod.enabled ? 'text-slate-800' : 'text-slate-400 line-through'}`}>
              {mod.label}
            </span>

            {/* Section badge */}
            <span className={`hidden sm:inline-flex px-2 py-0.5 text-[10px] font-semibold rounded border ${SEC_BADGE[mod.section] ?? 'bg-slate-100 text-slate-500 border-slate-200'}`}>
              {mod.section}
            </span>

            {/* Toggle switch */}
            <button
              onClick={() => toggle(mod.key)}
              role="switch"
              aria-checked={mod.enabled}
              title={mod.enabled ? 'Disable module' : 'Enable module'}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
                mod.enabled ? 'bg-violet-600' : 'bg-slate-200'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                  mod.enabled ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        ))}
      </div>

      <p className="text-xs text-slate-400 text-center pb-2">
        The sidebar refreshes immediately after saving — no page reload needed.
      </p>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   MAIN PAGE
   ══════════════════════════════════════════════════════════════ */
export default function SettingsPage() {
  const role = useAuthStore(s => s.session?.user?.role ?? '');
  const can  = useAuthStore(s => s.can);
  const isAdmin = ['admin', 'superadmin'].includes(role);
  // Reported directly 2026-10-26 (same audit that found the Report Cards
  // publish-button and Exams Review-tab bugs): every "adminOnly" tab here
  // was gated purely on literal role, with no fallback to an explicit
  // 'settings' grant — so a role given Settings access via Roles &
  // Permissions could never actually reach any of these tabs, including
  // via a direct ?tab= link. Every route behind these tabs (school,
  // subscription, users, modules, notifications, message templates,
  // system, audit log) is gated server-side by the COARSE rbac('settings',
  // action) check (no subKey), so the matching client check is the same
  // coarse grant — RolesTab's own canEditPermissions above stays the
  // stricter, separate check for actually editing permissions.
  // v5.275.0: each tab follows its own Settings row (TABS[].sub), the same check its
  // server routes make; Roles & Permissions and Audit Log need the explicit grant.
  const perms = useAuthStore(st => st.session?.user?.permissions) || {};
  const tabAllowed = (t) => {
    if (isAdmin) return true;
    if (t.adminOnly) return false;
    if (!t.sub) return true;                          // Account
    if (t.strict) {
      const g = perms[`settings__${t.sub}`];
      return Array.isArray(g) && (g.includes('read') || g.includes('update'));
    }
    return can('settings', 'read', t.sub);
  };
  const [searchParams] = useSearchParams();
  // Deep-linkable tabs (/settings?tab=subscription) — the expiry banner's
  // "Renew" link depends on this landing directly on Subscription.
  const [tab, setTab] = useState(() => {
    const requested = searchParams.get('tab');
    const def = TABS.find(t => t.id === requested);
    if (def && tabAllowed(def)) return requested;
    return (TABS.find(t => t.sub && tabAllowed(t)) ?? TABS.find(t => t.id === 'account')).id;
  });

  const visibleTabs = TABS.filter(tabAllowed);

  return (
    <div className="min-h-screen bg-slate-50">
      {/* Header */}
      <div className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-6 py-5">
          <div className="mb-5">
            <h1 className="text-xl font-semibold text-slate-900 tracking-tight">Settings</h1>
            <p className="text-sm text-slate-500 mt-0.5">School profile, team management, permissions and system information</p>
          </div>
          {/* The tab strip WRAPS rather than scrolling sideways: with the app
              shell's sidebar open there isn't room for nine tabs on one line,
              and a horizontal scroll hid the last tab behind a clipped edge
              (no visible affordance that there was more to the right). */}
          <nav className="flex flex-wrap gap-x-1 -mb-px">
            {visibleTabs.map(({ id, label, Icon }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`flex items-center gap-1.5 px-3.5 py-2.5 text-sm font-medium border-b-2 whitespace-nowrap transition ${
                  tab === id
                    ? 'border-slate-900 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:border-slate-300'
                }`}
              >
                <Icon size={13} />
                {label}
              </button>
            ))}
          </nav>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-6 py-6">
        <AnimatePresence mode="wait">
          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.15 }}
          >
            {tab === 'school'         && <SchoolTab />}
            {tab === 'subscription'   && <SubscriptionTab />}
            {tab === 'users'          && <UsersTab />}
            {tab === 'roles'          && <RolesTab />}
            {tab === 'modules'        && <ModulesTab />}
            {tab === 'notifications'  && <NotificationsTab />}
            {tab === 'reminders'      && <SmartRemindersTab />}
            {tab === 'message_templates' && <MessageTemplatesTab />}
            {tab === 'system'         && <SystemTab />}
            {tab === 'audit_log'      && <AuditLogTab />}
            {tab === 'account'        && <AccountTab />}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}

