/* ============================================================
   StaffFormModal — Add / Edit a staff member
   Props:
     mode        'add' | 'edit'
     teacher     null (add) | existing teacher doc (edit)
     departments []
     subjects    []
     isHR        bool — show sensitive HR fields
     onClose     fn
     onSave      fn(formData, { onError }); when editing, only what changed
     saving      bool
   ============================================================ */
import { useEffect, useRef, useState } from 'react';
import { X, Save, Loader2, User, Briefcase, Shield, Lock } from 'lucide-react';
import { BUILTIN_STAFF_RESPONSIBILITIES } from '@/config/staffResponsibilities.js';
import useFocusTrap from '@/hooks/useFocusTrap.js';
import { teachers as teachersApi } from '@/api/client.js';
import { useSafeEdit } from '@/hooks/useSafeEdit.js';
import EditClash from '@/components/ui/EditClash.jsx';
import { STAFF_LABELS, staffText } from '@/utils/staffClash.js';

// staffRoles is passed in from HRPage (built-in roles + school custom roles)
// so the Staff Type dropdown stays in sync with the Roles & Permissions system

const DEFAULT_RESPONSIBILITIES = BUILTIN_STAFF_RESPONSIBILITIES;

const CONTRACT_OPTIONS = [
  { value: 'full_time', label: 'Full Time' },
  { value: 'part_time', label: 'Part Time' },
  { value: 'supply',    label: 'Supply / Relief' },
  { value: 'volunteer', label: 'Volunteer' },
];

const STATUS_OPTIONS = [
  { value: 'active',     label: 'Active' },
  { value: 'on_leave',   label: 'On Leave' },
  { value: 'inactive',   label: 'Inactive' },
  { value: 'terminated', label: 'Terminated' },
];

function Section({ icon: Icon, title, children }) {
  return (
    <div className="border-t border-slate-100 pt-5 mt-5">
      <div className="flex items-center gap-2 mb-4">
        <div className="h-6 w-6 rounded-md bg-violet-50 flex items-center justify-center shrink-0">
          <Icon size={13} className="text-violet-600" />
        </div>
        <h3 className="text-xs font-bold text-slate-600 uppercase tracking-wider">{title}</h3>
      </div>
      {children}
    </div>
  );
}

export default function StaffFormModal({ mode, teacher, prefill, departments = [], subjects = [], responsibilities, staffRoles = [], isHR, serverError = null, onClose, onSave, saving }) {
  const roleOptions = (Array.isArray(responsibilities) && responsibilities.length > 0) ? responsibilities : DEFAULT_RESPONSIBILITIES;
  const isEdit = mode === 'edit';
  const dialogRef = useFocusTrap(true);
  const downOnBackdrop = useRef(false);

  useEffect(() => {
    function onKey(e) { if (e.key === 'Escape') onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  // "Activate Existing User" flow (HRPage's unlinked-accounts picker): a
  // NEW staff record (mode:'add'), but the person already has a real
  // login — name/email come pre-filled from that account, and email is
  // locked the same way an edit's is, since POST /teachers auto-links by
  // exact email match and an admin editing it here would silently break
  // that link (creating a second, unlinked login-less record instead).
  const emailLocked = isEdit || !!prefill?.email;

  const [saveError, setSaveError] = useState(null);
  const edit = useSafeEdit({
    record: teacher,
    load: () => teachersApi.get(teacher.id ?? teacher._id),
    keys: { subjects: ['subjectIds', 'subjects'] }, // `subjects` holds names, for display
    toForm: t => ({
      title:          t?.title          ?? '',
      firstName:      t?.firstName      ?? prefill?.firstName ?? '',
      lastName:       t?.lastName       ?? prefill?.lastName  ?? '',
      middleName:     t?.middleName     ?? '',
      email:          t?.email          ?? prefill?.email     ?? '',
      phone:          t?.phone          ?? prefill?.phone     ?? '',
      gender:         t?.gender         ?? '',
      dateOfBirth:    t?.dateOfBirth?.slice(0, 10) ?? '',
      address:        t?.address        ?? '',
      staffType:      t?.staffType      ?? prefill?.staffType      ?? 'teacher',
      contractType:   t?.contractType   ?? prefill?.contractType   ?? 'full_time',
      joinDate:       t?.joinDate?.slice(0, 10) ?? '',
      status:         t?.status         ?? 'active',
      departmentId:   t?.departmentId   ?? prefill?.departmentId   ?? '',
      specialization: t?.specialization ?? '',
      qualifications: t?.qualifications ?? '',
      subjects:       t?.subjectIds ?? t?.subjects ?? [],
      extraRoles:     t?.extraRoles     ?? [],
      formClassId:    t?.formClassId    ?? '',
      nationalId:     t?.nationalId     ?? '',
      nssfNo:         t?.nssfNo         ?? '',
      shaNo:          t?.shaNo          ?? '',
      kraPinNo:       t?.kraPinNo       ?? '',
      nextOfKin: {
        name:         t?.nextOfKin?.name         ?? '',
        phone:        t?.nextOfKin?.phone        ?? '',
        relationship: t?.nextOfKin?.relationship ?? '',
      },
    }),
  });
  const { form, setForm } = edit;
  const clash = edit.rows(STAFF_LABELS, staffText({ departments, subjects, responsibilities: roleOptions, staffRoles }));

  function set(k, v) { setForm(f => ({ ...f, [k]: v })); }
  function setNok(k, v) { setForm(f => ({ ...f, nextOfKin: { ...f.nextOfKin, [k]: v } })); }

  function toggleRole(role) {
    setForm(f => ({
      ...f,
      extraRoles: f.extraRoles.includes(role)
        ? f.extraRoles.filter(r => r !== role)
        : [...f.extraRoles, role],
    }));
  }

  function toggleSubject(subjectId) {
    setForm(f => ({
      ...f,
      subjects: f.subjects.includes(subjectId)
        ? f.subjects.filter(s => s !== subjectId)
        : [...f.subjects, subjectId],
    }));
  }

  const fCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:border-violet-700 focus:ring-2 focus:ring-violet-700 bg-white';
  const lbl  = 'block text-xs font-semibold text-slate-600 mb-1';
  const btnFocus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700';
  const checkFocus = 'accent-violet-700 shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700';

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center p-4 bg-black/40 overflow-y-auto"
      onMouseDown={e => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={e => {
        if (downOnBackdrop.current && e.target === e.currentTarget) onClose();
        downOnBackdrop.current = false;
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="staff-form-heading"
        tabIndex={-1}
        className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl my-8"
      >

        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
          <div>
            <h2 id="staff-form-heading" className="font-bold text-slate-900">
              {isEdit ? `Edit — ${teacher?.firstName} ${teacher?.lastName}` : 'Add Staff Member'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {isEdit ? 'Update profile and employment details' : 'Complete the form to register a new staff member'}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close staff form" className={`text-slate-500 hover:text-slate-800 p-1.5 rounded-lg hover:bg-slate-100 transition ${btnFocus}`}>
            <X size={16} />
          </button>
        </div>

        {(serverError || saveError) && (
          <div role="alert" aria-live="assertive"
            className="mx-6 mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            {serverError || saveError}
          </div>
        )}

        <form
          onSubmit={e => {
            e.preventDefault();
            if (isEdit) {
              if (clash.length) return;
              const payload = edit.payload();
              if (!payload) { onClose(); return; }
              setSaveError(null);
              onSave(payload, { onError: async err => setSaveError(await edit.failed(err, 'Failed to save staff profile.')) });
              return;
            }
            onSave({
              ...form,
              // Coerce empty strings to undefined so the backend doesn't store blanks
              middleName:  form.middleName     || undefined,
              phone:       form.phone          || undefined,
              dateOfBirth: form.dateOfBirth    || undefined,
              address:     form.address        || undefined,
              departmentId:form.departmentId   || undefined,
              formClassId: form.formClassId    || undefined,
              nationalId:  form.nationalId     || undefined,
              nssfNo:      form.nssfNo         || undefined,
              shaNo:       form.shaNo          || undefined,
              kraPinNo:    form.kraPinNo       || undefined,
              nextOfKin:   (form.nextOfKin.name || form.nextOfKin.phone) ? form.nextOfKin : undefined,
            });
          }}
          className="px-6 pb-6"
        >

          {/* ── Personal Details ── */}
          <Section icon={User} title="Personal Details">
            <div className="grid grid-cols-4 gap-3 mb-3">
              <div>
                <label className={lbl}>Title</label>
                <select aria-label="Title" value={form.title} onChange={e => set('title', e.target.value)} className={fCls}>
                  <option value="">—</option>
                  {['Mr.','Mrs.','Ms.','Miss','Dr.','Prof.'].map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div className="col-span-3 grid grid-cols-2 gap-3">
                <div>
                  <label className={lbl}>First Name *</label>
                  <input required aria-label="First Name" data-autofocus value={form.firstName} onChange={e => set('firstName', e.target.value)}
                    className={fCls} placeholder="e.g. Agnes" />
                </div>
                <div>
                  <label className={lbl}>Last Name *</label>
                  <input required aria-label="Last Name" value={form.lastName} onChange={e => set('lastName', e.target.value)}
                    className={fCls} placeholder="e.g. Otieno" />
                </div>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div>
                <label className={lbl}>Gender</label>
                <select aria-label="Gender" value={form.gender} onChange={e => set('gender', e.target.value)} className={fCls}>
                  <option value="">— Not specified —</option>
                  <option value="male">Male</option>
                  <option value="female">Female</option>
                  <option value="other">Other</option>
                  <option value="prefer_not_to_say">Prefer not to say</option>
                </select>
              </div>
              <div>
                <label className={lbl}>Date of Birth</label>
                <input type="date" aria-label="Date of Birth" value={form.dateOfBirth} onChange={e => set('dateOfBirth', e.target.value)} className={fCls} />
              </div>
              <div>
                <label className={lbl}>Phone</label>
                <input type="tel" aria-label="Phone" value={form.phone} onChange={e => set('phone', e.target.value)}
                  className={fCls} placeholder="+254 7xx xxx xxx" />
              </div>
            </div>
            <div>
              <label className={lbl}>Address</label>
              <input aria-label="Address" value={form.address} onChange={e => set('address', e.target.value)}
                className={fCls} placeholder="Physical or postal address" />
            </div>
          </Section>

          {/* ── Employment ── */}
          <Section icon={Briefcase} title="Employment">
            <div className="grid grid-cols-2 gap-3 mb-3">
              <div>
                <label className={lbl}>Email *</label>
                <input required type="email" aria-label="Email" value={form.email} onChange={e => set('email', e.target.value)}
                  readOnly={emailLocked}
                  className={`${fCls} ${emailLocked ? 'bg-slate-50 text-slate-500 cursor-not-allowed' : ''}`}
                  placeholder="staff@school.com" />
                {isEdit && <p className="text-[10px] text-slate-400 mt-0.5">Email cannot be changed here</p>}
                {!isEdit && prefill?.email && <p className="text-[10px] text-slate-400 mt-0.5">Matches their existing login — this is how the two get linked.</p>}
              </div>
              <div>
                <label className={lbl}>Staff Type / Job Title *</label>
                <select required aria-label="Staff Type / Job Title" value={form.staffType} onChange={e => set('staffType', e.target.value)} className={fCls}>
                  <option value="">— Select —</option>
                  {staffRoles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
                </select>
                {/* This list is drawn from the same role names as System
                    Role for convenience, but it's the HR job-title field —
                    changing it does NOT change what this person can access
                    if they already have a login. That's deliberate: an HR
                    edit here used to silently grant system access too,
                    which was a real privilege-escalation risk (see
                    staff-role-separation.test.js) and was fixed. To
                    actually change their portal access, use Settings →
                    Users. */}
                <p className="text-[10px] text-slate-400 mt-1">
                  This is their job title for HR records — it does not change what they can access.
                  {isEdit && teacher?.userId && ' To change their system access, use Settings → Users.'}
                </p>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-3 mb-3">
              <div>
                <label className={lbl}>Contract Type</label>
                <select aria-label="Contract Type" value={form.contractType} onChange={e => set('contractType', e.target.value)} className={fCls}>
                  {CONTRACT_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </div>
              <div>
                <label className={lbl}>Join Date</label>
                <input type="date" aria-label="Join Date" value={form.joinDate} onChange={e => set('joinDate', e.target.value)} className={fCls} />
              </div>
              <div>
                <label className={lbl}>Status</label>
                <select aria-label="Status" value={form.status} onChange={e => set('status', e.target.value)} className={fCls}>
                  {STATUS_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 mb-3">
              <div>
                {(() => {
                  const isHod = form.extraRoles.includes('hod');
                  const needsDept = isHod && !form.departmentId;
                  return (
                    <>
                      <label className={`${lbl} ${needsDept ? 'text-amber-700' : ''}`}>
                        Department{isHod ? ' *' : ''}
                      </label>
                      <select
                        aria-label="Department"
                        value={form.departmentId}
                        onChange={e => set('departmentId', e.target.value)}
                        className={`${fCls} ${needsDept ? 'border-amber-400 ring-1 ring-amber-300 focus:ring-amber-400/40' : ''}`}
                      >
                        <option value="">— No department —</option>
                        {departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                      </select>
                      {needsDept && (
                        <p className="text-[11px] text-amber-600 mt-1 font-medium">
                          HOD must be linked to a department
                        </p>
                      )}
                    </>
                  );
                })()}
              </div>
              <div>
                <label className={lbl}>Specialization</label>
                <input aria-label="Specialization" value={form.specialization} onChange={e => set('specialization', e.target.value)}
                  className={fCls} placeholder="e.g. Mathematics, Sciences" />
              </div>
            </div>
            <div>
              <label className={lbl}>Qualifications</label>
              <textarea rows={2} aria-label="Qualifications" value={form.qualifications} onChange={e => set('qualifications', e.target.value)}
                className={`${fCls} resize-none`} placeholder="e.g. B.Ed Mathematics, PGDE" />
            </div>
          </Section>

          {/* ── Roles ── */}
          <Section icon={Shield} title="Roles & Responsibilities">
            <p className="text-xs text-slate-400 mb-3">Select any additional responsibilities this staff member holds.</p>
            <div className="grid grid-cols-2 gap-2">
              {roleOptions.map(r => (
                <label key={r.value}
                  className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 cursor-pointer transition select-none ${
                    form.extraRoles.includes(r.value) ? 'border-violet-300 bg-violet-50' : 'border-slate-200 hover:bg-slate-50'
                  }`}>
                  <input type="checkbox" checked={form.extraRoles.includes(r.value)} onChange={() => toggleRole(r.value)}
                    className={checkFocus} />
                  <span className="text-sm text-slate-700 font-medium">{r.label}</span>
                </label>
              ))}
            </div>

            {/* Teaching subjects (visible when staffType is teacher) */}
            {form.staffType === 'teacher' && subjects.length > 0 && (
              <div className="mt-4">
                <label className={lbl}>Teaching Subjects</label>
                <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100">
                  {subjects.map(s => (
                    <label key={s.id}
                      className={`flex items-center gap-2.5 px-3 py-2 cursor-pointer transition select-none ${
                        form.subjects.includes(s.id) ? 'bg-violet-50' : 'hover:bg-slate-50'
                      }`}>
                      <input type="checkbox" checked={form.subjects.includes(s.id)} onChange={() => toggleSubject(s.id)}
                        className={checkFocus} />
                      <span className="text-sm text-slate-700">{s.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </Section>

          {/* ── HR Records (HR/Admin only) ── */}
          {isHR && (
            <Section icon={Lock} title="HR Records">
              <div className="rounded-lg bg-amber-50 border border-amber-100 px-3 py-2 mb-4">
                <p className="text-xs text-amber-700 font-medium">🔒 Sensitive — visible to HR and Admin only</p>
              </div>
              <div className="grid grid-cols-2 gap-3 mb-3">
                <div>
                  <label className={lbl}>National ID</label>
                  <input aria-label="National ID" value={form.nationalId} onChange={e => set('nationalId', e.target.value)}
                    className={fCls} placeholder="e.g. 12345678" />
                </div>
                <div>
                  <label className={lbl}>KRA PIN</label>
                  <input aria-label="KRA PIN" value={form.kraPinNo} onChange={e => set('kraPinNo', e.target.value)}
                    className={fCls} placeholder="e.g. A001234567T" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3 mb-5">
                <div>
                  <label className={lbl}>NSSF No.</label>
                  <input aria-label="NSSF No." value={form.nssfNo} onChange={e => set('nssfNo', e.target.value)}
                    className={fCls} placeholder="NSSF member number" />
                </div>
                <div>
                  <label className={lbl}>SHA No.</label>
                  <input aria-label="SHA No." value={form.shaNo} onChange={e => set('shaNo', e.target.value)}
                    className={fCls} placeholder="Social Health Authority No." />
                </div>
              </div>

              {/* Next of Kin */}
              <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Next of Kin</p>
              <div className="grid grid-cols-3 gap-3 bg-slate-50 border border-slate-100 rounded-xl p-3">
                <div>
                  <label className={lbl}>Full Name</label>
                  <input aria-label="Next of Kin — Full Name" value={form.nextOfKin.name} onChange={e => setNok('name', e.target.value)}
                    className={fCls} placeholder="Name" />
                </div>
                <div>
                  <label className={lbl}>Phone</label>
                  <input type="tel" aria-label="Next of Kin — Phone" value={form.nextOfKin.phone} onChange={e => setNok('phone', e.target.value)}
                    className={fCls} placeholder="+254..." />
                </div>
                <div>
                  <label className={lbl}>Relationship</label>
                  <input aria-label="Next of Kin — Relationship" value={form.nextOfKin.relationship} onChange={e => setNok('relationship', e.target.value)}
                    className={fCls} placeholder="e.g. Spouse, Parent" />
                </div>
              </div>
            </Section>
          )}

          {clash.length > 0 && <div className="mt-5"><EditClash rows={clash} what="this staff member" /></div>}

          {/* Footer */}
          <div className="flex justify-end gap-2 pt-5 border-t border-slate-100 mt-5">
            <button type="button" onClick={onClose}
              className={`rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 transition ${btnFocus}`}>
              Cancel
            </button>
            <button type="submit" disabled={saving || clash.length > 0}
              className={`rounded-lg bg-violet-700 px-5 py-2 text-sm font-semibold text-white hover:bg-violet-800 flex items-center gap-1.5 disabled:opacity-50 transition ${btnFocus}`}>
              {saving
                ? <><Loader2 size={13} className="animate-spin" /> Saving…</>
                : <><Save size={13} /> {isEdit ? 'Save Changes' : 'Add Staff Member'}</>}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
