/* ============================================================
   Report Cards — Settings panel (RCE5)

   Four sub-tabs, each wrapping a server capability that already
   existed (RCE1 toggles, RC7 subject-comments toggle, RC8 approval
   chain, RC9 publication policy, RC11 template registry) but had no
   client UI here until now:
     General            -> academicConfig (RCE1 report toggles)
     Comments            -> assessment_config.subjectTeacherCommentsEnabled
                             (RC7) + Comment Bank CRUD (moved from
                             ExamsPage's Configuration tab, not duplicated)
     Workflow             -> report-cards workflow-config (leadership comment slots, v5.315.0)
     Publication Policy   -> report-cards publication-policy (RC9)
     Templates             -> report-card-templates registry (RC11),
                                including per-SECTION defaults (the
                                sectionId scoping resolveTemplate() already
                                supported server-side but this screen never
                                exposed).

   Kindergarten competency-band templates (rc-templates) used to live in
   this panel too — first as its own standalone tab, then folded into
   Templates as a second card, then (2026-10) moved out of Settings
   entirely to its own top-level tab in ReportCardsPage.jsx. Moved AGAIN
   (2026-10-13), out of Report Cards entirely this time, to ExamsPage.jsx's
   own top-level tab alongside Configuration — raised directly: the
   template defines the Markbook's indicator-entry structure, so it
   belongs with assessment configuration, not report-card generation;
   Report Cards only ever consumed it (resolveRcTemplate), never
   configured it. Each move carried its RBAC gate in the same change
   (rc-templates.js's own header has the full history) — see that
   file's own header comment for why that has to happen together, not
   as a follow-up.
   ============================================================ */
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence } from 'framer-motion';
import {
  Loader2, Save, Plus, Trash2, MessageSquare, Search, Tag,
  ListChecks, ShieldCheck, LayoutTemplate, SlidersHorizontal, X, Star,
} from 'lucide-react';
import {
  academicConfig as academicConfigApi,
  assessment as assessmentApi,
  commentBanks as banksApi,
  reportCards as reportCardsApi,
  reportCardTemplates as templatesApi,
  teachers as teachersApi,
  settings as settingsApi,
} from '@/api/client.js';
import { Skeleton, Toast } from '../../grades/components/GradesPrimitives.jsx';
import { AssetUploader } from '../../settings/SettingsPage.jsx';
import { useSections } from '@/hooks/useSections.js';
import { useAccess } from '@/hooks/useAccess.js';

const SUB_TABS = [
  { id: 'general',   label: 'General',            icon: SlidersHorizontal },
  { id: 'comments',  label: 'Comments',            icon: MessageSquare },
  { id: 'workflow',  label: 'Workflow',            icon: ListChecks },
  { id: 'policy',    label: 'Publication Policy',  icon: ShieldCheck },
  { id: 'templates', label: 'Templates',           icon: LayoutTemplate },
];

export default function SettingsPanel({ canWorkflow = true, canPolicy = true }) {
  const [chosen, setSubTab] = useState('general');
  // General, Comments and Templates are school settings: the server asks for "Academic Settings".
  const canGeneral = useAccess().row('settings', 'academics');
  // v5.279.3: Workflow and Publication Policy show only to those allowed to
  // change them (the server checks the same rows).
  const tabs = SUB_TABS.filter(t => (t.id !== 'workflow' || canWorkflow) && (t.id !== 'policy' || canPolicy) && (['workflow', 'policy'].includes(t.id) || canGeneral));
  const subTab = tabs.some(t => t.id === chosen) ? chosen : tabs[0]?.id;
  return (
    <div className="space-y-4">
      <div className="flex gap-1 border-b border-slate-200 overflow-x-auto">
        {tabs.map(t => {
          const Icon = t.icon;
          const active = subTab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setSubTab(t.id)}
              className={`flex items-center gap-1.5 px-3 py-2.5 text-xs font-semibold border-b-2 -mb-px whitespace-nowrap transition ${
                active ? 'border-teal-600 text-teal-700' : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              <Icon size={13} />
              {t.label}
            </button>
          );
        })}
      </div>

      {subTab === 'general'      && (
        <div className="space-y-4">
          <GeneralSection />
          <SignatureBrandingSection />
        </div>
      )}
      {subTab === 'comments'  && <CommentsSection />}
      {subTab === 'workflow'  && canWorkflow && <WorkflowSection />}
      {subTab === 'policy'    && canPolicy && <PublicationPolicySection />}
      {subTab === 'templates' && (
        <div className="space-y-4">
          <TemplatesSection />
        </div>
      )}
    </div>
  );
}

/* ── Shared toggle row ─────────────────────────────────────── */
function ToggleRow({ label, description, checked, onToggle }) {
  return (
    <div className="flex items-start justify-between gap-4 py-3 border-b border-slate-100 last:border-0">
      <div>
        <p className="text-sm font-medium text-slate-800">{label}</p>
        {description && <p className="text-xs text-slate-500 mt-0.5 leading-relaxed">{description}</p>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={onToggle}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-teal-400 cursor-pointer
          ${checked ? 'bg-teal-700' : 'bg-slate-200'}`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform
            ${checked ? 'translate-x-4.5' : 'translate-x-0.5'}`}
        />
      </button>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   General — RCE1's report-card display toggles (academic_config)
   ══════════════════════════════════════════════════════════════ */
const GENERAL_TOGGLES = [
  { key: 'rankingEnabled',        label: 'Class Ranking',                description: 'Compute and rank students within their class by average score.' },
  { key: 'showRankOnReport',      label: 'Show Rank on Report Card',      description: "Display the student's class rank on their report card (only when ranking is enabled)." },
  { key: 'showStudentPhoto',      label: "Show Student's Photo",         description: "Display the student's profile photo on the report card cover." },
  { key: 'showPrincipalSignature', label: "Show Principal's Signature",  description: "Draw the uploaded signature (below) on the principal's sign-off. Turning it off keeps the upload." },
  { key: 'showSchoolStamp',        label: 'Show School Stamp',            description: "Draw the uploaded school stamp (below) beside the principal's sign-off. Turning it off keeps the upload." },
  { key: 'showAttendanceSummary', label: 'Show Attendance Summary',       description: 'Display a Present / Absent / Total Days summary block.' },
  { key: 'showGPA',                label: 'Show GPA',                     description: 'Display a computed GPA alongside the average score.' },
  { key: 'showClassAverage',      label: 'Show Average Score',            description: "Display the student's average score in the summary bar." },
  { key: 'showDeviation',          label: 'Show Term-over-Term Deviation', description: "Display how each subject's score moved compared to the previous term." },
  { key: 'showBehaviour',          label: 'Show Behaviour Summary',       description: 'Display a Merits / Demerits / Net Points block.' },
  { key: 'showClassTeacherRemark', label: "Show Class Teacher's Remark",  description: "Display the class teacher's written remark block." },
  { key: 'showPrincipalRemark',    label: "Show Principal's Comment",     description: "Display the principal's written comment block." },
  { key: 'showObservationRatings', label: 'Class Teacher Observation Ratings', description: 'Add an Excellent / Good / Improve rating grid (e.g. Engaged, Teamwork, Confidence) the class teacher fills in per student. Off by default — most schools\' templates don\'t use this.' },
];

/* Editable list of observation categories (e.g. Engaged, Teamwork,
   Confidence) — not Cambridge-specific, any school can define its own.
   The rating scale itself (Excellent/Good/Improve) is fixed, not
   editable here, to keep the print grid's 3 columns meaningful. */
function ObservationCategoriesEditor({ categories, onChange }) {
  const [newCat, setNewCat] = useState('');

  function addCategory() {
    const trimmed = newCat.trim();
    if (!trimmed || categories.includes(trimmed)) return;
    onChange([...categories, trimmed]);
    setNewCat('');
  }
  function removeCategory(cat) {
    onChange(categories.filter(c => c !== cat));
  }
  function renameCategory(oldCat, newName) {
    onChange(categories.map(c => (c === oldCat ? newName : c)));
  }

  return (
    <div className="border-t border-slate-100 mt-4 pt-4">
      <label className="block text-xs font-medium text-slate-600 mb-1">Observation categories</label>
      <p className="text-[11px] text-slate-400 mb-2">Each is rated Excellent / Good / Improve per student. A category already used on a published report card should be renamed carefully — the name is what's stored, not an id.</p>
      <div className="space-y-1.5">
        {categories.map((cat, i) => (
          <div key={i} className="flex items-center gap-2">
            <input
              type="text" maxLength={50}
              value={cat}
              onChange={e => renameCategory(cat, e.target.value)}
              className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30"
            />
            <button type="button" onClick={() => removeCategory(cat)} className="text-xs text-red-500 hover:text-red-700 px-2">Remove</button>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 mt-2">
        <input
          type="text" maxLength={50}
          value={newCat}
          onChange={e => setNewCat(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addCategory(); } }}
          placeholder="Add a category…"
          className="flex-1 rounded-lg border border-slate-200 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30"
        />
        <button type="button" onClick={addCategory} className="text-xs font-medium text-teal-700 hover:text-teal-800 px-2">Add</button>
      </div>
    </div>
  );
}

function GeneralSection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const [draft, setDraft] = useState({});

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['academic-config'],
    queryFn:  () => academicConfigApi.get(),
    staleTime: 60_000,
  });
  const cfg = data?.data ?? {};
  const active = { ...cfg, ...draft };

  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: () => academicConfigApi.update(draft),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['academic-config'] });
      setDraft({});
      setToast({ msg: 'Settings saved.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save settings.', type: 'error' }),
  });

  if (isLoading) return <div className="space-y-3">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-10" />)}</div>;
  if (isError) return <ErrorCard onRetry={refetch} />;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="h-6 mb-2">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>
      <h3 className="text-sm font-semibold text-slate-800 mb-1">What appears on the report card</h3>
      <p className="text-xs text-slate-400 mb-2">These apply to the new layouts (Subject + Comment Together, Subjects First Comments After). The legacy layout is frozen and ignores them. Signature and Stamp apply to every layout, legacy included. Kindergarten reports follow Student's Photo, both remarks, Signature and Stamp; their score, grade and average columns are set on the Kindergarten template.</p>
      <div>
        {GENERAL_TOGGLES.map(t => (
          <ToggleRow
            key={t.key}
            label={t.label}
            description={t.description}
            checked={active[t.key] !== false}
            onToggle={() => setDraft(d => ({ ...d, [t.key]: !(active[t.key] !== false) }))}
          />
        ))}
      </div>

      {active.showObservationRatings && (
        <ObservationCategoriesEditor
          categories={active.observationCategories ?? []}
          onChange={cats => setDraft(d => ({ ...d, observationCategories: cats }))}
        />
      )}

      <div className="border-t border-slate-100 mt-4 pt-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Principal's signature label</label>
          <input
            type="text" maxLength={100}
            value={active.principalSignatureLabel ?? 'Principal'}
            onChange={e => setDraft(d => ({ ...d, principalSignatureLabel: e.target.value }))}
            placeholder="Principal"
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30"
          />
          <p className="text-[11px] text-slate-400 mt-1">The principal's title on every report card, Kindergarten included: the header row, the comment heading and under the signature. E.g. "Head of School" or "Team Leader".</p>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Class teacher's signature label</label>
          <input
            type="text" maxLength={100}
            value={active.classTeacherSignatureLabel ?? 'Class Teacher'}
            onChange={e => setDraft(d => ({ ...d, classTeacherSignatureLabel: e.target.value }))}
            placeholder="Class Teacher"
            className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30"
          />
        </div>
      </div>

      <div className="flex justify-end mt-4">
        <button
          onClick={() => save()}
          disabled={saving || Object.keys(draft).length === 0}
          className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-5 py-2 rounded-lg transition"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
          {saving ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   Signature & stamp images — the school-profile fields the PDF
   renderer has always been able to draw (_fetchSignatureImages,
   server/routes/report-cards.js) but that had no upload UI anywhere
   in the app. Stored as the data: URI directly on
   principalSignatureUrl/schoolStampUrl (not the separate Base64-field
   + served-by-URL pattern the logo/favicon/login-bg branding assets
   use) — _fetchImageBuf decodes a data: URI with zero network cost
   but can't resolve a relative API path, so that pattern doesn't fit
   here. Capped small server-side (100 KB) since, unlike those public,
   every-page-load branding assets, this is an admin-only, occasional
   settings fetch — the same severity class of bug (v5.140.0) doesn't
   apply at this size.
   ══════════════════════════════════════════════════════════════ */
function SignatureBrandingSection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const [sigUploading, setSigUploading] = useState(false);
  const [stampUploading, setStampUploading] = useState(false);
  const [nameDraft, setNameDraft] = useState(null); // null = not yet edited this session
  const [savingName, setSavingName] = useState(false);
  const [watermarkToggling, setWatermarkToggling] = useState(false);
  const [opacityDraft, setOpacityDraft] = useState(null); // null = not yet edited this session; otherwise a percentage string
  const [savingOpacity, setSavingOpacity] = useState(false);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['academic-config', 'school-profile'],
    queryFn:  () => academicConfigApi.schoolProfile.get(),
    staleTime: 60_000,
  });
  const profile = data?.data ?? {};

  async function saveName() {
    setSavingName(true);
    try {
      await academicConfigApi.schoolProfile.update({ principalName: nameDraft?.trim() || null });
      qc.invalidateQueries({ queryKey: ['academic-config', 'school-profile'] });
      setNameDraft(null);
      setToast({ msg: 'Saved.', type: 'success' });
    } catch (err) {
      setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' });
    } finally {
      setSavingName(false);
    }
  }

  // Watermark enabled defaults true (same as the hardcoded always-on
  // behaviour before this setting existed), opacity defaults 0.07 (7%)
  // — the same value it was fixed at. Stored server-side as a 0.02–0.3
  // fraction; shown here as a whole-number percentage, friendlier to
  // type than "0.07".
  const watermarkEnabled = profile.reportCardWatermarkEnabled !== false;
  const watermarkOpacityPct = Math.round((profile.reportCardWatermarkOpacity ?? 0.07) * 100);

  async function toggleWatermark() {
    setWatermarkToggling(true);
    try {
      await academicConfigApi.schoolProfile.update({ reportCardWatermarkEnabled: !watermarkEnabled });
      qc.invalidateQueries({ queryKey: ['academic-config', 'school-profile'] });
      setToast({ msg: 'Saved.', type: 'success' });
    } catch (err) {
      setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' });
    } finally {
      setWatermarkToggling(false);
    }
  }

  async function saveWatermarkOpacity() {
    const pct = Number(opacityDraft);
    if (!Number.isFinite(pct) || pct < 2 || pct > 30) {
      setToast({ msg: 'Opacity must be between 2% and 30%.', type: 'error' });
      return;
    }
    setSavingOpacity(true);
    try {
      await academicConfigApi.schoolProfile.update({ reportCardWatermarkOpacity: pct / 100 });
      qc.invalidateQueries({ queryKey: ['academic-config', 'school-profile'] });
      setOpacityDraft(null);
      setToast({ msg: 'Saved.', type: 'success' });
    } catch (err) {
      setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' });
    } finally {
      setSavingOpacity(false);
    }
  }

  async function handleUpload(field, setUploading, b64) {
    setUploading(true);
    try {
      await academicConfigApi.schoolProfile.update({ [field]: b64 });
      qc.invalidateQueries({ queryKey: ['academic-config', 'school-profile'] });
      setToast({ msg: 'Saved.', type: 'success' });
    } catch (err) {
      setToast({ msg: err?.message ?? 'Failed to save image.', type: 'error' });
    } finally {
      setUploading(false);
    }
  }

  async function handleDelete(field, setUploading) {
    setUploading(true);
    try {
      await academicConfigApi.schoolProfile.update({ [field]: null });
      qc.invalidateQueries({ queryKey: ['academic-config', 'school-profile'] });
      setToast({ msg: 'Removed.', type: 'success' });
    } finally {
      setUploading(false);
    }
  }

  if (isLoading) return <Skeleton className="h-24" />;
  if (isError) return <ErrorCard onRetry={refetch} />;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="h-6">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>
      <div>
        <h3 className="text-sm font-semibold text-slate-800">Principal's Name</h3>
        <p className="text-xs text-slate-400 mt-0.5">
          Reported directly: the system should already know who the principal is, rather than retyping it on every
          student's report every term. This is the school-wide default; a name typed for one specific report (Comments
          tab) still overrides it just for that report.
        </p>
        <div className="flex gap-2 mt-2">
          <input
            type="text" maxLength={150}
            value={nameDraft ?? profile.principalName ?? ''}
            onChange={e => setNameDraft(e.target.value)}
            placeholder="e.g. Dr. Jane Mwangi"
            className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30"
          />
          <button
            onClick={saveName}
            disabled={savingName || nameDraft === null}
            className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition"
          >
            {savingName ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
            Save
          </button>
        </div>
      </div>

      <div>
        <h3 className="text-sm font-semibold text-slate-800">Sign-off images</h3>
        <p className="text-xs text-slate-400 mt-0.5">Drawn onto every generated report card PDF, next to the labels above. Small images work best — a signature is a line drawing, not a photo.</p>
      </div>

      <AssetUploader
        label="Principal's Signature"
        hint="PNG with a transparent background recommended. Max 100 KB."
        currentUrl={profile.principalSignatureUrl}
        accept="image/png,image/jpeg,image/webp"
        onUpload={b64 => handleUpload('principalSignatureUrl', setSigUploading, b64)}
        onDelete={() => handleDelete('principalSignatureUrl', setSigUploading)}
        uploading={sigUploading}
        square={false}
        resize={{ maxW: 500, maxH: 200, format: 'png' }}
      />

      {/* Faint school-logo watermark (2026-10-25) — reported directly:
          the fixed 7%-opacity watermark read as "too loud" for one
          school's own logo. Every school now decides for itself whether
          it shows at all, and how faint, instead of one universal value. */}
      <div className="border-t border-slate-100 pt-4">
        <ToggleRow
          label="Faint logo watermark on report cards"
          description="A faint, centered copy of the school logo shown behind every report card's content — on by default. Turn off if your logo makes the page hard to read even at its lowest opacity."
          checked={watermarkEnabled}
          onToggle={toggleWatermark}
        />
        {watermarkToggling && <p className="text-[11px] text-slate-400 mt-1">Saving…</p>}

        {watermarkEnabled && (
          <div className="mt-3">
            <label className="block text-xs font-medium text-slate-600 mb-1">Watermark opacity</label>
            <div className="flex items-center gap-2">
              <input
                type="range" min={2} max={30} step={1}
                value={opacityDraft ?? watermarkOpacityPct}
                onChange={e => setOpacityDraft(e.target.value)}
                className="flex-1"
              />
              <span className="text-xs font-mono text-slate-600 w-10 text-right">{opacityDraft ?? watermarkOpacityPct}%</span>
              <button
                onClick={saveWatermarkOpacity}
                disabled={savingOpacity || opacityDraft === null || Number(opacityDraft) === watermarkOpacityPct}
                className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium px-3 py-1.5 rounded-lg transition shrink-0"
              >
                {savingOpacity ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                Save
              </button>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">2% is barely visible; 30% starts competing with the report's own text. The default (7%) suits most logos.</p>
          </div>
        )}
      </div>

      <div className="border-t border-slate-100 pt-4">
        <AssetUploader
          label="School Stamp"
          hint="PNG with a transparent background recommended. Max 100 KB."
          currentUrl={profile.schoolStampUrl}
          accept="image/png,image/jpeg,image/webp"
          onUpload={b64 => handleUpload('schoolStampUrl', setStampUploading, b64)}
          onDelete={() => handleDelete('schoolStampUrl', setStampUploading)}
          uploading={stampUploading}
          square={true}
          resize={{ maxW: 300, maxH: 300, format: 'png' }}
        />
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   Comments — RC7 Subject Teacher Comments toggle (moved from
   ExamsPage's Configuration tab) + Comment Bank CRUD (moved, not
   duplicated).
   ══════════════════════════════════════════════════════════════ */
function CommentsSection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['assessment', 'config'],
    queryFn:  () => assessmentApi.getConfig(),
    staleTime: 60_000,
  });
  const cfg = data?.data ?? {};
  const enabled = cfg.subjectTeacherCommentsEnabled !== false;

  const { mutate: toggle, isPending: saving } = useMutation({
    mutationFn: (next) => assessmentApi.updateConfig({ subjectTeacherCommentsEnabled: next }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['assessment', 'config'] });
      setToast({ msg: 'Setting saved.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' }),
  });

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="h-6 mb-1">
          <AnimatePresence>
            {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
          </AnimatePresence>
        </div>
        {isLoading ? (
          <Skeleton className="h-10" />
        ) : isError ? (
          <ErrorCard onRetry={refetch} />
        ) : (
          <ToggleRow
            label="Subject Teacher Comments"
            description="When enabled, teachers can write a per-subject comment during Mark Entry, and it appears on the report card. Disabling it removes the field from Mark Entry entirely and hides the section from every report card — no placeholder, no trace."
            checked={enabled}
            onToggle={() => !saving && toggle(!enabled)}
          />
        )}
      </div>

      <CommentBankSection />
    </div>
  );
}

const COMMENT_CATEGORIES = [
  { key: 'academic',   label: 'Academic' },
  { key: 'behaviour',  label: 'Behaviour' },
  { key: 'general',    label: 'General' },
  { key: 'subject',    label: 'Subject-specific' },
];

const iCls = () => 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-teal-400/30';

function CommentBankSection() {
  const qc = useQueryClient();
  const [search,   setSearch]   = useState('');
  const [catFilter,setCatFilter] = useState('');
  const [newText,  setNewText]  = useState('');
  const [newCat,   setNewCat]   = useState('general');
  const [adding,   setAdding]   = useState(false);
  const [toast,    setToast]    = useState(null);

  const { data, isLoading } = useQuery({
    queryKey: ['comment-banks', { category: catFilter, q: search }],
    queryFn:  () => banksApi.list({ category: catFilter || undefined, q: search || undefined }),
    staleTime: 60_000,
  });
  const comments = data?.data ?? [];

  const { mutate: createComment, isPending: creating } = useMutation({
    mutationFn: () => banksApi.create({ text: newText.trim(), category: newCat }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['comment-banks'] });
      setNewText('');
      setAdding(false);
      setToast({ msg: 'Comment added.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to add comment.', type: 'error' }),
  });

  const { mutate: deleteComment } = useMutation({
    mutationFn: (id) => banksApi.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['comment-banks'] });
      setToast({ msg: 'Comment deleted.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to delete.', type: 'error' }),
  });

  const catColorMap = {
    academic:  'bg-blue-50 text-blue-700 border-blue-200',
    behaviour: 'bg-amber-50 text-amber-700 border-amber-200',
    general:   'bg-slate-100 text-slate-600 border-slate-200',
    subject:   'bg-emerald-50 text-emerald-700 border-emerald-200',
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <AnimatePresence>
        {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
      </AnimatePresence>

      <div className="flex items-start justify-between mb-4">
        <div>
          <div className="flex items-center gap-2">
            <MessageSquare size={15} className="text-slate-500" />
            <p className="text-sm font-semibold text-slate-800">Comment Bank</p>
          </div>
          <p className="text-xs text-slate-400 mt-0.5">Pre-written remarks teachers can insert into report cards</p>
        </div>
        <button
          onClick={() => setAdding(a => !a)}
          className="flex items-center gap-1.5 border border-slate-200 hover:border-slate-400 text-slate-600 hover:text-slate-900 text-xs font-medium px-3 py-1.5 rounded-lg transition"
        >
          <Plus size={12} /> Add comment
        </button>
      </div>

      {adding && (
        <div className="mb-4 p-4 rounded-xl bg-slate-50 border border-slate-100 space-y-3">
          <div className="flex gap-2">
            <div className="flex-1">
              <label className="text-xs font-medium text-slate-600 block mb-1">Comment text</label>
              <textarea
                value={newText}
                onChange={e => setNewText(e.target.value)}
                maxLength={500}
                rows={3}
                placeholder="e.g. shows excellent understanding of concepts and works diligently…"
                className={`${iCls()} resize-none`}
              />
              <span className="text-[10px] text-slate-400">{newText.length}/500</span>
            </div>
            <div className="w-36">
              <label className="text-xs font-medium text-slate-600 block mb-1">Category</label>
              <select value={newCat} onChange={e => setNewCat(e.target.value)} className={iCls()}>
                {COMMENT_CATEGORIES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
              </select>
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <button onClick={() => { setAdding(false); setNewText(''); }}
              className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg transition">
              Cancel
            </button>
            <button
              onClick={() => createComment()}
              disabled={creating || !newText.trim()}
              className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium px-4 py-1.5 rounded-lg transition"
            >
              {creating ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
              {creating ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}

      <div className="flex gap-2 mb-3">
        <div className="relative flex-1">
          <Search size={12} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input type="text" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search comments…" className={`${iCls()} pl-8 text-xs`} />
        </div>
        <select value={catFilter} onChange={e => setCatFilter(e.target.value)} className={`${iCls()} w-40 text-xs`}>
          <option value="">All categories</option>
          {COMMENT_CATEGORIES.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
      </div>

      {isLoading ? (
        <div className="space-y-2">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-10" />)}</div>
      ) : comments.length === 0 ? (
        <div className="py-8 text-center text-sm text-slate-400 flex flex-col items-center gap-2">
          <MessageSquare size={20} className="text-slate-200" />
          {search || catFilter ? 'No comments match your search.' : 'No comments yet — add one above.'}
        </div>
      ) : (
        <div className="divide-y divide-slate-100">
          {comments.map(c => (
            <div key={c.id} className="flex items-start justify-between gap-3 py-2.5 group">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-slate-700 leading-snug">{c.text}</p>
                <div className="flex items-center gap-1.5 mt-1">
                  <span className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded border ${catColorMap[c.category] ?? catColorMap.general}`}>
                    <Tag size={8} />{COMMENT_CATEGORIES.find(x => x.key === c.category)?.label ?? c.category}
                  </span>
                </div>
              </div>
              <button onClick={() => deleteComment(c.id)}
                className="shrink-0 p-1 text-slate-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition opacity-0 group-hover:opacity-100"
                title="Delete">
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   Workflow — Leadership comment slots (v5.315.0). Replaced the RC8
   "Report Comment Approval Chain", which had no screen to write in and,
   when set up, printed instead of the Class Teacher / Principal comments.
   Each slot is an extra comment on the report: a name the school
   chooses (e.g. "Academic Coordinator") and who writes it (a role or one
   person; Admin always can). Up to 6, or none. Same storage as the chain
   (report-cards.js COMMENT_SLOT_*).
   ══════════════════════════════════════════════════════════════ */
const MAX_COMMENT_SLOTS = 6;
const SLOT_LABEL_MAX = 60;
const BUILT_IN_STAFF_ROLES = [
  { key: 'admin',              label: 'Admin' },
  { key: 'deputy_principal',   label: 'Deputy Principal' },
  { key: 'section_head',       label: 'Section Head' },
  { key: 'teacher',            label: 'Teacher' },
  { key: 'exams_officer',      label: 'Exams Officer' },
  { key: 'class_teacher',      label: 'Class Teacher' },
];

function emptySlot() { return { label: '', assigneeType: 'role', assigneeValue: '' }; }

function AssigneePicker({ value, customRoles, teachers, onChange }) {
  const [kind, val] = value.assigneeValue ? [value.assigneeType, value.assigneeValue] : [value.assigneeType, ''];
  const fCls = 'rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-teal-400/40';
  return (
    <div className="flex gap-2 flex-1">
      <select value={kind} onChange={e => onChange({ ...value, assigneeType: e.target.value, assigneeValue: '' })} className={fCls}>
        <option value="role">Role</option>
        <option value="user">Specific person</option>
      </select>
      {kind === 'role' ? (
        <select value={val} onChange={e => onChange({ ...value, assigneeValue: e.target.value })} className={`${fCls} flex-1`}>
          <option value="">Select a role…</option>
          {BUILT_IN_STAFF_ROLES.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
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

function WorkflowSection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const [editing, setEditing] = useState(false);

  const { data: cfgData, isLoading, isError, refetch } = useQuery({
    queryKey: ['reportCards', 'workflow-config'],
    queryFn:  () => reportCardsApi.workflowConfig.get(),
  });
  const savedSlots = cfgData?.data?.steps ?? [];

  const { data: teachersData } = useQuery({ queryKey: ['teachers'], queryFn: () => teachersApi.list({ limit: 100 }) });
  const teachers = teachersData?.data ?? [];

  const { data: customRolesData } = useQuery({ queryKey: ['settings', 'custom-roles'], queryFn: () => settingsApi.customRoles.list() });
  const customRoles = customRolesData?.data ?? (Array.isArray(customRolesData) ? customRolesData : []);

  const [slots, setSlots] = useState([]);

  function startEditing() {
    setSlots(savedSlots.length ? savedSlots.map(s => ({ ...s })) : [emptySlot()]);
    setEditing(true);
  }
  function updateSlot(i, next) { setSlots(s => s.map((st, idx) => idx === i ? next : st)); }
  function addSlot() { setSlots(s => [...s, emptySlot()]); }
  function removeSlot(i) { setSlots(s => s.filter((_, idx) => idx !== i)); }

  const { mutate: save, isPending: saving } = useMutation({
    mutationFn: () => reportCardsApi.workflowConfig.save({
      // id kept so comments already written stay with their slot.
      steps: slots.map(s => ({ id: s.id, label: s.label.trim(), assigneeType: s.assigneeType, assigneeValue: s.assigneeValue, fallback: s.fallback ?? null })),
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['reportCards', 'workflow-config'] });
      qc.invalidateQueries({ queryKey: ['reportCards', 'comment-slots'] });
      setEditing(false);
      setToast({ msg: 'Leadership comments saved.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' }),
  });

  const labels = slots.map(s => s.label.trim().toLowerCase());
  const incomplete = slots.some(s => !s.label.trim() || !s.assigneeValue)
    || new Set(labels).size !== labels.length;

  const whoLabel = (s) => s.assigneeType === 'role'
    ? (BUILT_IN_STAFF_ROLES.find(r => r.key === s.assigneeValue)?.label ?? customRoles.find(r => r.key === s.assigneeValue)?.label ?? s.assigneeValue)
    : (teachers.find(t => (t.userId ?? t.id ?? t._id) === s.assigneeValue)?.name ?? 'One person');

  if (isLoading) return <div className="space-y-3">{[...Array(2)].map((_, i) => <Skeleton key={i} className="h-14" />)}</div>;
  if (isError) return <ErrorCard onRetry={refetch} />;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="h-6 mb-1">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>
      <div className="flex items-start justify-between gap-4 mb-1">
        <div>
          <h3 className="text-sm font-semibold text-slate-800 mb-1">Leadership Comments</h3>
          <p className="text-xs text-slate-500 leading-relaxed max-w-xl">
            Extra comments on every report card, after the Class Teacher&apos;s and Principal&apos;s — for example
            an Academic Coordinator or Head of Section. Name each one and choose who writes it: a role, or one
            person. Admins can write all of them. They write it on each student&apos;s report card (Report Cards →
            the class → the student → Comments), and it prints on every layout, Kindergarten included. Whoever
            you choose needs access to Report Cards. Up to {MAX_COMMENT_SLOTS}.
          </p>
        </div>
        {!editing && (
          <button onClick={startEditing}
            className="shrink-0 flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50">
            {savedSlots.length ? 'Edit' : 'Add a comment'}
          </button>
        )}
      </div>

      {!editing ? (
        savedSlots.length ? (
          <ul className="mt-3 space-y-1.5">
            {savedSlots.map(s => (
              <li key={s.id} className="flex items-center gap-2 text-xs">
                <span className="font-semibold text-slate-800">{s.label}</span>
                <span className="text-slate-400">— written by</span>
                <span className="inline-flex items-center rounded-full bg-teal-50 text-teal-700 border border-teal-200 px-2 py-0.5 font-medium">{whoLabel(s)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-slate-400 mt-3">None — reports show the Class Teacher&apos;s and Principal&apos;s comments only.</p>
        )
      ) : (
        <div className="mt-3 space-y-2">
          {slots.map((slot, i) => (
            <div key={slot.id ?? `new-${i}`} className="flex flex-wrap items-center gap-2 bg-slate-50 rounded-lg p-2.5">
              <input
                value={slot.label}
                onChange={e => updateSlot(i, { ...slot, label: e.target.value })}
                maxLength={SLOT_LABEL_MAX}
                placeholder="Name, e.g. Academic Coordinator"
                className="w-56 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-teal-400/40"
              />
              <span className="text-[11px] text-slate-400">written by</span>
              <AssigneePicker value={slot} customRoles={customRoles} teachers={teachers} onChange={next => updateSlot(i, { ...next, label: slot.label, id: slot.id })} />
              <button onClick={() => removeSlot(i)} title="Remove"
                className="text-slate-400 hover:text-red-600 p-1 shrink-0"><Trash2 size={14} /></button>
            </div>
          ))}
          {slots.length < MAX_COMMENT_SLOTS && (
            <button onClick={addSlot} className="text-xs font-semibold text-teal-700 hover:underline flex items-center gap-1">
              <Plus size={12} /> Add a comment
            </button>
          )}
          {slots.some(s => s.id) && (
            <p className="text-[11px] text-slate-500">
              Removing a comment takes it off reports published from now on. Reports already published keep it.
            </p>
          )}
          {new Set(labels).size !== labels.length && (
            <p className="text-[11px] text-red-600">Two comments have the same name — give each its own.</p>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <button onClick={() => setEditing(false)} className="rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
              <X size={13} className="inline mr-1" /> Cancel
            </button>
            <button onClick={() => save()} disabled={incomplete || saving}
              className="flex items-center gap-1.5 bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition">
              {saving ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />}
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   Publication Policy — RC9's 3-checkbox completeness gate on
   POST /publish. Numeric (CA/HW/MT/ET) report cards only — neither
   toggle is read by /kg/publish, which has no completeness gate at
   all (Kindergarten report cards have no per-subject comment
   concept in the first place; see comment-scope.js's header).
   ══════════════════════════════════════════════════════════════ */
const POLICY_FIELDS = [
  { key: 'require_subject_comments_complete', label: 'Require subject comments to be complete',  description: 'Numeric report cards only. Block publishing until every subject on the report has a teacher comment (only enforced when Subject Teacher Comments is enabled).' },
  { key: 'require_report_remarks_complete',   label: 'Require report-level remarks to be complete', description: "Numeric and Kindergarten report cards. Block publishing a student's report until the Class Teacher's Remark, the Principal's Comment (each only if shown on the report) and every Leadership Comment are written. The rest of the class still publishes; the publish result lists who was held back and what is missing." },
];

function PublicationPolicySection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['reportCards', 'publication-policy'],
    queryFn:  () => reportCardsApi.publicationPolicy.get(),
  });
  const policy = data?.data ?? {};

  const { mutate: toggle, isPending: saving } = useMutation({
    mutationFn: (patch) => reportCardsApi.publicationPolicy.update(patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['reportCards', 'publication-policy'] });
      setToast({ msg: 'Publication policy saved.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to save.', type: 'error' }),
  });

  if (isLoading) return <div className="space-y-3">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-10" />)}</div>;
  if (isError) return <ErrorCard onRetry={refetch} />;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="h-6 mb-1">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>
      <h3 className="text-sm font-semibold text-slate-800 mb-1">What must be complete before publishing</h3>
      <p className="text-xs text-slate-400 mb-2">Enforced server-side on every POST /publish — a batch that fails a required gate is rejected with the specific reason.</p>
      <div>
        {POLICY_FIELDS.map(f => (
          <ToggleRow
            key={f.key}
            label={f.label}
            description={f.description}
            checked={policy[f.key] === true}
            onToggle={() => !saving && toggle({ [f.key]: !(policy[f.key] === true) })}
          />
        ))}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   Templates — RC11 report_card_templates registry. A radio-style
   default picker + basic CRUD over the 3 built layouts, now with
   per-section scoping (sectionId — see the "Applies to" picker in the
   create form and resolveTemplate()'s own section→school→built-in
   chain); kindergarten is shown disabled because no PDF/HTML renderer
   exists for it yet (per the Template Engine plan's explicit decision
   to ship the two data-only layouts first) — its band/subject/
   indicator definitions are managed in the Report Cards module's own
   "Kindergarten Templates" tab (ReportCardsPage.jsx, not this Settings
   panel), this disabled entry is only about the missing rendering
   layout, not missing templates.
   ══════════════════════════════════════════════════════════════ */
const LAYOUT_OPTIONS = [
  { key: 'legacy_tabular',       label: 'Legacy Tabular',                    disabled: true,  hint: 'Frozen — never offered for a new default.' },
  { key: 'subject_paired',       label: 'Subject + Comment Together',        disabled: false, hint: "Each subject's comment sits directly beneath its marks row." },
  { key: 'marks_then_comments',  label: 'Subjects First, Comments After',    disabled: false, hint: 'A clean marks grid, comments together afterward.' },
  { key: 'kindergarten',         label: 'Kindergarten (competency bands)',   disabled: true,  hint: 'Managed in the Kindergarten Templates tab, not here — publishing uses its own dedicated flow, not this registry’s default picker.' },
];

function TemplatesSection() {
  const qc = useQueryClient();
  const [toast, setToast] = useState(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newLayout, setNewLayout] = useState('subject_paired');
  // Raised directly: "I didn't see section templates, its a default for
  // whole school" — resolveTemplate() (report-card-templates.js) already
  // resolves section → school → built-in, and the schema already has
  // sectionId, but this screen never surfaced it: every template landed
  // in the single school-wide bucket with no way to scope one to, say,
  // just Kindergarten while Primary/Secondary keep their own.
  const [newSectionId, setNewSectionId] = useState('');

  const { sections: sectionList } = useSections();
  const sectionName = (id) => sectionList.find(x => x.id === id)?.name ?? null;

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['reportCardTemplates'],
    queryFn:  () => templatesApi.list(),
  });
  const templates = data?.data ?? [];

  const { mutate: create, isPending: savingNew } = useMutation({
    mutationFn: () => {
      const sectionId = newSectionId || null;
      // First template in its own scope (section-specific, or the
      // school-wide bucket) becomes that scope's default automatically —
      // same convention as ConfigTab.jsx's grading-scale creation, so a
      // school's very first template doesn't need a separate "set
      // default" click to actually take effect.
      const inScope = templates.filter(t => (t.sectionId || null) === sectionId);
      return templatesApi.create({ name: newName.trim(), layoutKey: newLayout, sectionId, isDefault: inScope.length === 0 });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['reportCardTemplates'] });
      setCreating(false);
      setNewName('');
      setNewSectionId('');
      setToast({ msg: 'Template created.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to create template.', type: 'error' }),
  });

  const { mutate: setDefault } = useMutation({
    mutationFn: (id) => templatesApi.update(id, { isDefault: true }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['reportCardTemplates'] });
      setToast({ msg: 'Default template updated.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Failed to set default.', type: 'error' }),
  });

  const { mutate: remove } = useMutation({
    mutationFn: (id) => templatesApi.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['reportCardTemplates'] });
      setToast({ msg: 'Template deleted.', type: 'success' });
    },
    onError: err => setToast({ msg: err?.message ?? 'Cannot delete this template.', type: 'error' }),
  });

  if (isLoading) return <div className="space-y-3">{[...Array(2)].map((_, i) => <Skeleton key={i} className="h-16" />)}</div>;
  if (isError) return <ErrorCard onRetry={refetch} />;

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="h-6 mb-1">
        <AnimatePresence>
          {toast && <Toast msg={toast.msg} type={toast.type} onDismiss={() => setToast(null)} />}
        </AnimatePresence>
      </div>
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-800 mb-1">Report Card Templates</h3>
          <p className="text-xs text-slate-500">Which layout renders a school's report cards. Scope one to a section (e.g. Kindergarten) to override the whole-school default just for it — a class resolves its own section's default first, falling back to the whole-school one. New publishes use whichever resolves; a published report keeps the layout it was published with, forever.</p>
        </div>
        <button onClick={() => setCreating(c => !c)}
          className="shrink-0 flex items-center gap-1.5 border border-slate-200 hover:border-slate-400 text-slate-600 hover:text-slate-900 text-xs font-medium px-3 py-1.5 rounded-lg transition">
          <Plus size={12} /> New template
        </button>
      </div>

      {creating && (
        <div className="mb-4 p-4 rounded-xl bg-slate-50 border border-slate-100 space-y-3">
          <div className="flex gap-3">
            <div className="flex-1">
              <label className="text-xs font-medium text-slate-600 block mb-1">Name</label>
              <input type="text" value={newName} onChange={e => setNewName(e.target.value)}
                placeholder="e.g. Term Report — Secondary" className={iCls()} />
            </div>
            <div className="w-44 shrink-0">
              <label className="text-xs font-medium text-slate-600 block mb-1">Applies to</label>
              <select value={newSectionId} onChange={e => setNewSectionId(e.target.value)} className={iCls()}>
                <option value="">Whole school</option>
                {sectionList.map(sec => <option key={sec.id} value={sec.id}>{sec.name}</option>)}
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 block mb-1">Layout</label>
            <div className="grid sm:grid-cols-2 gap-2">
              {LAYOUT_OPTIONS.map(o => (
                <button key={o.key} type="button" disabled={o.disabled}
                  onClick={() => setNewLayout(o.key)}
                  className={`text-left rounded-lg border p-2.5 transition text-xs ${
                    o.disabled ? 'opacity-40 cursor-not-allowed border-slate-200'
                    : newLayout === o.key ? 'border-teal-600 bg-teal-50' : 'border-slate-200 hover:border-slate-300'
                  }`}>
                  <p className="font-semibold text-slate-800">{o.label}{o.disabled && <span className="ml-1 text-slate-400 font-normal">(coming soon)</span>}</p>
                  <p className="text-slate-500 mt-0.5">{o.hint}</p>
                </button>
              ))}
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <button onClick={() => { setCreating(false); setNewName(''); setNewSectionId(''); }} className="text-xs text-slate-500 hover:text-slate-700 px-3 py-1.5 rounded-lg transition">Cancel</button>
            <button onClick={() => create()} disabled={savingNew || !newName.trim()}
              className="flex items-center gap-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white text-xs font-medium px-4 py-1.5 rounded-lg transition">
              {savingNew ? <Loader2 size={11} className="animate-spin" /> : <Save size={11} />}
              {savingNew ? 'Saving…' : 'Create'}
            </button>
          </div>
        </div>
      )}

      {templates.length === 0 ? (
        <p className="text-sm text-slate-400 text-center py-8">
          No templates yet — new reports fall back to the built-in default ("Subject + Comment Together").
        </p>
      ) : (
        <div className="divide-y divide-slate-100">
          {templates.map(t => {
            const layout = LAYOUT_OPTIONS.find(o => o.key === t.layoutKey);
            return (
              <div key={t.id} className="flex items-center justify-between gap-3 py-3">
                <div className="flex items-center gap-3 min-w-0">
                  <button onClick={() => !t.isDefault && setDefault(t.id)} disabled={t.isDefault}
                    title={t.isDefault ? 'Default template' : 'Set as default'}
                    className={`shrink-0 ${t.isDefault ? 'text-amber-500' : 'text-slate-300 hover:text-amber-400'}`}>
                    <Star size={16} fill={t.isDefault ? 'currentColor' : 'none'} />
                  </button>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-medium text-slate-800 truncate">{t.name}</p>
                      {t.sectionId && (
                        <span className="shrink-0 text-[10px] text-slate-500 bg-slate-100 border border-slate-200 rounded px-1.5 py-0.5">{sectionName(t.sectionId) ?? t.sectionId}</span>
                      )}
                    </div>
                    <p className="text-xs text-slate-400">{layout?.label ?? t.layoutKey}{t.isDefault && (t.sectionId ? ' · Default for section' : ' · Default for whole school')}</p>
                  </div>
                </div>
                <button onClick={() => remove(t.id)} disabled={t.isDefault}
                  title={t.isDefault ? 'Set another template as default first' : 'Delete'}
                  className="shrink-0 p-1.5 text-slate-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition disabled:opacity-30 disabled:cursor-not-allowed">
                  <Trash2 size={14} />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ── Shared error card ─────────────────────────────────────── */
function ErrorCard({ onRetry }) {
  return (
    <div className="bg-white border border-red-200 rounded-xl p-6 flex flex-col items-center gap-2">
      <p className="text-sm text-slate-600">Failed to load.</p>
      <button onClick={onRetry} className="text-xs font-medium text-slate-700 underline">Retry</button>
    </div>
  );
}
