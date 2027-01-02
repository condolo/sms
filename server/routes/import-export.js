/* ============================================================
   Msingi — /api/import-export
   Bulk CSV/JSON import and CSV export for key entities.

   Endpoints:
     GET  /api/import-export/template/:type        Download demo CSV template
     POST /api/import-export/:type                 Import CSV or JSON
     GET  /api/import-export/export/:type          Export all records as CSV

   Supported types: students, teachers

   Import accepts:
     Content-Type: text/csv          — raw CSV text (preferred)
     Content-Type: application/json  — { "rows": [...] } or raw array

   Export returns:
     Content-Type: text/csv; charset=utf-8  with Content-Disposition attachment
   ============================================================ */
const express  = require('express');
const crypto   = require('crypto');
const { v4: uuidv4 } = require('uuid');
const { csvCell } = require('../utils/csv');
const bcrypt   = require('bcryptjs');

const { authMiddleware }      = require('../middleware/auth');
const { canMedical } = require('../utils/medical-access');
const { rbac }                = require('../middleware/rbac');
const { planGate }            = require('../middleware/plan');
const { _model }              = require('../utils/model');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { OPENING_REFERENCE } = require('../utils/payment-rules');
const { stillHere } = require('../utils/student-status');
const { markTimetableChanged } = require('../utils/timetable-publish');
const { loadCurriculum } = require('../utils/curriculum-guard');
const { checkConflicts: checkTimetableConflicts } = require('../utils/timetable-conflicts');
const { MAX_CLASSES, sameSharedLesson, tidyShared } = require('../utils/shared-lessons');
const { getTimetableSettings } = require('../utils/timetable-settings');
const { resolveBellSchedule } = require('./bell-schedule');
const { resolvePrimaryContact, validateGuardianRequirement } = require('../utils/guardian-contact');
const { BUILTIN_EXTRA_ROLE_VALUES } = require('../config/staffResponsibilities');
const { parseCSV } = require('../utils/csv');
const { resolveRequiredFields } = require('../utils/admission-requirements');
const { PURCHASE_ORIGINS } = require('../utils/purchase-origin');
const { DAYS, LEARNING_MODES, learnerTypesEnabled, scheduleProblem, sortSchedule } = require('../utils/learner-type');
const { RATE_BASES, canSetRates, saveRate } = require('../utils/learner-rates');
const {
  reserveFreeAdmissionNumbers,
  reserveStaffIds,
  reserveFreeInvoiceNumbers,
} = require('../utils/counters');
const { ok, fail, E }         = require('../utils/response');
const { provisionIdentityForUser } = require('../utils/provision-identities');
const emailUtil               = require('../utils/email');
const { enqueueBatch }        = require('../utils/email-queue');
const { SYSTEM_ROLES }        = require('../utils/role-validation');
const { resolveAcademicPeriod } = require('../utils/academic-period');
const AuditService            = require('../services/audit');

/* ── Auth helpers (mirrors settings.js — CSPRNG only) ──────── */
function _uid() {
  return Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}
function _genTempPassword() {
  const alpha = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz';
  const nums  = '23456789';
  let chars = '';
  for (let i = 0; i < 8; i++) chars += alpha[crypto.randomInt(alpha.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += nums[crypto.randomInt(nums.length)];
  chars += '!';
  const arr = chars.split('');
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.join('');
}

const router = express.Router();

/**
 * Convert an array of objects → CSV string.
 */
function toCSV(headers, rows) {
  /* Shared csvCell (utils/csv.js): formula-guarded, always-quoted —
     every export writer produces identical cells (audit finding 7). */
  const esc = csvCell;
  const lines = [
    headers.map(esc).join(','),
    ...rows.map(row => headers.map(h => esc(row[h])).join(','))
  ];
  return '﻿' + lines.join('\n'); // BOM for Excel compatibility
}

/* ── Inline totals calc (mirrors finance.js) ──────────────────── */
function _round(n) { return Math.round((n + Number.EPSILON) * 100) / 100; }
function _lineTotal(lineItems) {
  return _round(lineItems.reduce((s, i) => s + _round((i.unitPrice || 0) * (i.quantity || 1)), 0));
}

/* ── Template definitions ────────────────────────────────────── */
const TEMPLATES = {
  students: {
    plan:    'students',
    rbacRes: 'students',
    headers: [
      'admissionNumber',
      'firstName', 'lastName', 'middleName',
      'dateOfBirth', 'gender',
      'className',    // resolved to classId on import
      'streamName',   // optional — resolved to streamId on import (must match a stream in that class)
      'houseName',    // optional — resolved to houseId on import (must match a house in Settings)
      'allergies',
      // Mother/Father — 2026-09 field update, same shape and derivation as
      // Admissions (server/utils/guardian-contact.js): primaryContact
      // selects which parent's details populate the legacy parentName/
      // parentEmail/parentPhone columns below — the only three fields the
      // parent portal account route and birthday emails actually read.
      'motherName', 'motherEmail', 'motherPhone', 'motherIdNumber',
      'fatherName', 'fatherEmail', 'fatherPhone', 'fatherIdNumber',
      'primaryContact', // mother | father — optional, defaults to whichever parent has a name filled in
      'parentName', 'parentEmail', 'parentPhone', // derived if left blank and Mother/Father are provided instead
      'emergencyContactName', 'emergencyContactPhone', 'emergencyContactRelation',
      'schoolEmail',
      'address', 'enrollmentDate', 'status', 'medicalNotes',
      // Opening fee columns — optional, for migration from another system.
      // This IS the finance/balance/status capability for imported students:
      // each row with an amount creates a real invoice (+ payment record if
      // partially paid), with the same balance/status computation the
      // Finance module itself uses (paid / partial / unpaid). For a
      // student's ONGOING termly fees (not a migration opening balance),
      // use Finance -> Fee Structures -> Generate after import — the same
      // explicit, live mechanism used for every other student, not
      // something bulk student import should silently trigger on its own.
      'openingFeeTitle', 'openingFeeAmount', 'openingFeePaid', 'openingFeeDueDate',
      // Regular / part-time learners (v5.343.0) — only read when the school
      // has them switched on (Settings → School Profile). The rate goes to
      // learner_rates (Finance only), never onto the student record.
      'learnerType', 'learningMode', 'partTimeDays', 'partTimeRate', 'partTimeRateBasis',
    ],
    examples: [
      {
        admissionNumber: '',
        firstName: 'Amara', lastName: 'Osei', middleName: 'Kweku',
        dateOfBirth: '2015-03-14', gender: 'female',
        className: 'Grade 3', streamName: 'A', houseName: 'Baobab',
        allergies: '',
        motherName: 'Adjoa Osei', motherEmail: 'adjoa.osei@example.com', motherPhone: '+254712345678', motherIdNumber: '',
        fatherName: 'Kofi Osei', fatherEmail: 'kofi.osei@example.com', fatherPhone: '+254712345679', fatherIdNumber: '',
        primaryContact: 'mother',
        parentName: '', parentEmail: '', parentPhone: '',
        emergencyContactName: '', emergencyContactPhone: '', emergencyContactRelation: '',
        schoolEmail: 'amara.osei@school.ac.ke',
        address: 'Nairobi, Kenya', enrollmentDate: '2026-01-15', status: 'active', medicalNotes: '',
        openingFeeTitle: 'Term 2 2025 Fees', openingFeeAmount: '45000', openingFeePaid: '20000', openingFeeDueDate: '2025-06-30',
        learnerType: 'regular', learningMode: '', partTimeDays: '', partTimeRate: '', partTimeRateBasis: '',
      },
      {
        admissionNumber: 'MLA-330297',
        firstName: 'Tomas', lastName: 'Muriuki', middleName: '',
        dateOfBirth: '2016-07-22', gender: 'male',
        className: 'Grade 2', streamName: 'B', houseName: '',
        allergies: 'Peanuts',
        motherName: 'Mary Muriuki', motherEmail: 'mary.m@example.com', motherPhone: '+254798765432', motherIdNumber: '',
        fatherName: '', fatherEmail: '', fatherPhone: '', fatherIdNumber: '',
        primaryContact: '',
        parentName: '', parentEmail: '', parentPhone: '',
        emergencyContactName: 'Grace Muriuki', emergencyContactPhone: '+254798765400', emergencyContactRelation: 'Aunt',
        schoolEmail: '',
        address: 'Mombasa, Kenya', enrollmentDate: '2026-01-15', status: 'active', medicalNotes: '',
        openingFeeTitle: '', openingFeeAmount: '', openingFeePaid: '', openingFeeDueDate: '',
        learnerType: 'part_time', learningMode: 'centre', partTimeDays: 'Mon 16:00-18:00; Sat 09:00-12:00', partTimeRate: '1000', partTimeRateBasis: 'hour',
      },
    ],
    notes: [
      '# STUDENT IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   firstName, lastName — always REQUIRED.',
      '#   dateOfBirth, gender, and parent info — see "Your school currently requires" below;',
      '#   these are set per-school at Settings -> School Profile -> Admission Requirements.',
      '#',
      '#REQUIREMENT_NOTES_PLACEHOLDER#',
      '#',
      '#   admissionNumber      — OPTIONAL. Leave blank to auto-generate using your school prefix.',
      '#                          Fill in when migrating from another system to preserve existing numbers.',
      '#                          Never required as input — it is always assigned by Msingi, at the latest',
      '#                          when the student record is created (this import IS that creation step).',
      '#                          If it matches a student who already exists in Msingi, that row is NOT',
      '#                          created or changed — it is reported separately as "already exists", not',
      '#                          as an error. This import never updates an existing student.',
      '#   dateOfBirth          — format YYYY-MM-DD (e.g. 2015-03-14)',
      '#   gender               — male | female | other | prefer_not_to_say',
      '#   className            — exact class name as shown in your Msingi classes list',
      '#   streamName           — optional — stream within that class (e.g. A, B, East). Create streams first.',
      '#   houseName            — optional — exact house name as shown in Settings -> School. Create houses first.',
      '#   allergies            — optional free text (e.g. "Peanuts", or leave blank if none known)',
      '#   motherName/fatherName — each independent, with their own email/phone/ID. Whether at least one',
      '#                           is required, and whether a named parent needs an email, is set per-school —',
      '#                           see "Your school currently requires" above. Email (not phone) is what lets',
      '#                           that parent get their own portal login later.',
      '#   primaryContact        — mother | father. Optional — defaults to whichever parent has a name filled',
      '#                           in. Selects which parent\'s details become this student\'s parentName/Email/',
      '#                           Phone — the fields birthday emails read, and the fallback the parent portal',
      '#                           route uses if you don\'t create Mother\'s/Father\'s own accounts separately.',
      '#                           Leave parentName/Email/Phone blank to have them derived automatically.',
      '#   enrollmentDate       — format YYYY-MM-DD',
      '#   status               — active | inactive | suspended | graduated | transferred | withdrawn (default: active)',
      '#   parentEmail, motherEmail, fatherEmail — must be a valid email if provided',
      '#   schoolEmail          — school-issued email for student portal login (optional)',
      '#',
      '#   Imported students are automatically enrolled in your school\'s CURRENT',
      '#   academic year/term (the same one shown as "current" throughout Msingi) —',
      '#   no column needed for this; it matches what adding a student one at a',
      '#   time already defaults to.',
      '#',
      '# Opening fee columns (all optional — for migration from another system):',
      '#   openingFeeTitle      — label for the fee invoice (default: "Opening Fee Balance")',
      '#   openingFeeAmount     — total fee owed (e.g. 45000). Leave blank to skip invoice creation.',
      '#   openingFeePaid       — amount already paid before joining Msingi (e.g. 20000). Default: 0.',
      '#                          Must be ≤ openingFeeAmount. Creates a payment record on import.',
      '#   openingFeeDueDate    — format YYYY-MM-DD. Leave blank for no due date.',
      '#   For a student\'s regular/ongoing termly fees (not a migration balance),',
      '#   import students first, then use Finance -> Fee Structures -> Generate.',
      '#',
      '# Regular and part-time learners (all optional). Only used if your school has',
      '# "Regular and part-time learners" switched on (Settings -> School Profile);',
      '# otherwise these columns are ignored:',
      '#   learnerType          — regular | part_time. Blank = regular.',
      '#   learningMode         — centre | virtual | homeschool. Optional.',
      '#   partTimeDays         — the days and hours they come, separated by ; e.g.',
      '#                          "Mon 16:00-18:00; Wed 16:00-17:00; Sat 09:00-12:00".',
      '#                          Day as Mon or Monday; 24-hour times. Two times on one day are fine.',
      '#   partTimeRate         — what this learner pays, e.g. 1000. Needs partTimeRateBasis.',
      '#   partTimeRateBasis    — hour | day | week | month | term.',
      '#                          Only someone with Finance access (Create or Edit) can import a rate;',
      '#                          for anyone else, a row with a rate is refused. Rates are kept apart',
      '#                          from the student record, as when they are set one at a time.',
      '#',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 students per import file.',
      '#',
    ],
  },

  teachers: {
    plan:    'teachers',
    rbacRes: 'teachers',
    headers: [
      'firstName', 'lastName', 'middleName',
      'email', 'phone',
      'dateOfBirth', 'gender', 'title',
      'staffType',    // resolved + validated to the real system role on import — see notes below
      'extraRoles',   // optional — comma-separated: hod, class_teacher, timetabler, exam_officer, deputy, principal
      'departmentName', // optional — resolved to departmentId on import (only meaningful with extraRoles containing "hod")
      'qualifications', 'joinDate', 'contractType', 'status'
    ],
    examples: [
      {
        firstName: 'Grace', lastName: 'Akinyi', middleName: 'N.',
        email: 'grace.akinyi@school.example.com', phone: '+254712000001',
        dateOfBirth: '1985-06-10', gender: 'female', title: 'Mrs',
        staffType: 'teacher', extraRoles: 'hod', departmentName: 'Mathematics',
        qualifications: 'B.Ed Mathematics, University of Nairobi',
        joinDate: '2026-01-06', contractType: 'full_time', status: 'active'
      },
      {
        firstName: 'Brian', lastName: 'Kamau', middleName: '',
        email: 'b.kamau@school.example.com', phone: '+254798000002',
        dateOfBirth: '1990-11-25', gender: 'male', title: 'Mr',
        staffType: 'teacher', extraRoles: '', departmentName: '',
        qualifications: 'PGCE Science, Kenyatta University',
        joinDate: '2026-01-06', contractType: 'full_time', status: 'active'
      },
      {
        firstName: 'Wanjiru', lastName: 'Kariuki', middleName: '',
        email: 'wanjiru.k@school.example.com', phone: '+254700000003',
        dateOfBirth: '1988-02-19', gender: 'female', title: 'Mrs',
        staffType: 'finance', extraRoles: '', departmentName: '',
        qualifications: 'B.Com Finance, Strathmore University',
        joinDate: '2026-01-06', contractType: 'full_time', status: 'active'
      }
    ],
    notes: [
      '# STAFF IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   firstName, lastName, email  — REQUIRED',
      '#   email                       — must be unique per school. A login account is',
      '#                                 auto-created for every imported row with a',
      '#                                 temporary password, emailed to them directly.',
      '#   dateOfBirth                 — format YYYY-MM-DD',
      '#   gender                      — male | female | other | prefer_not_to_say',
      '#   title                       — Mr | Mrs | Ms | Dr | Prof (any text)',
      '#   staffType                   — what this person actually does, and what their login',
      '#                                 account can access: teacher | admin | principal |',
      '#                                 deputy_principal | section_head | exams_officer |',
      '#                                 timetabler | admissions_officer | finance | hr |',
      '#                                 discipline_committee — or a custom role your school',
      '#                                 has created in Settings -> Roles & Permissions',
      '#                                 (either its key or its exact name both work, e.g.',
      '#                                 "Kitchen Assistant" or "kitchen_assistant"). Case',
      '#                                 does not matter ("Teacher" and "teacher" both work).',
      '#                                 Leave blank to default to "teacher".',
      '#                                 This is NOT a free-text job title — every staff member',
      '#                                 is a member of staff first (see qualifications/title for',
      '#                                 the descriptive job title); staffType is specifically what',
      '#                                 controls system access, so it must be one of the real',
      '#                                 roles above (or a role you have already created in',
      '#                                 Settings), not any other text.',
      '#   extraRoles                  — optional, comma-separated, on top of staffType:',
      '#                                 hod | class_teacher | timetabler | exam_officer |',
      '#                                 deputy | principal, or a custom responsibility key',
      '#                                 from Settings -> Staff Roles & Responsibilities.',
      '#                                 e.g. a Teacher who ALSO heads a department:',
      '#                                 staffType=teacher, extraRoles=hod.',
      '#   departmentName               — optional, exact department name as shown in',
      '#                                 Settings -> Departments. Only meaningful when',
      '#                                 extraRoles includes "hod" (scopes their HOD',
      '#                                 management rights to that one department).',
      '#   joinDate                    — format YYYY-MM-DD',
      '#   contractType                — full_time | part_time | supply | volunteer',
      '#   status                      — active | inactive | on_leave | terminated (default: active)',
      '#   staffId                     — auto-generated by system, do NOT include',
      '#',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 staff per import file.',
      '#',
    ]
  },

  classes: {
    plan:    'classes',
    rbacRes: 'classes',
    headers: ['name', 'sectionKey', 'year', 'capacity'],
    examples: [
      { name: 'Standard 4A', sectionKey: 'primary',   year: 'Standard 4', capacity: '35' },
      { name: 'Form 1A',     sectionKey: 'secondary', year: 'Form 1',     capacity: '40' },
      { name: 'Form 5A',     sectionKey: 'alevel',    year: 'Form 5',     capacity: '25' },
      { name: 'PP2 Red',     sectionKey: 'kg',        year: 'PP2',        capacity: '20' },
    ],
    notes: [
      '# CLASS IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   name        — REQUIRED, e.g. "Form 3A" or "Grade 5B"',
      '#   sectionKey  — REQUIRED: primary | secondary | alevel | kg',
      '#   year        — optional display label, e.g. "Form 3" or "Grade 5"',
      '#   capacity    — optional max student count',
      '#',
      '#   Classes whose name already exists in Msingi are skipped (not updated).',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 rows per import file.',
      '#',
    ]
  },

  timetable: {
    plan:    'timetable',
    rbacRes: 'timetable',
    headers: ['className', 'streamName', 'day', 'period', 'subject', 'teacherName', 'alsoTeaching', 'room', 'type', 'sharedWith'],
    examples: [
      { className: 'Form 4A', streamName: '',  day: 'monday',    period: '1', subject: 'Mathematics', teacherName: 'Grace Akinyi', room: 'Room 101', type: 'lesson' },
      { className: 'Form 4A', streamName: '',  day: 'monday',    period: '2', subject: 'Physics',     teacherName: 'Brian Kamau',  room: 'Lab 1',    type: 'lesson' },
      { className: 'Form 3B', streamName: '',  day: 'tuesday',   period: '1', subject: 'English',     teacherName: 'Agnes Mwangi', room: 'Room 202', type: 'lesson' },
      { className: 'Form 4A', streamName: '',  day: 'wednesday', period: '3', subject: 'Assembly',    teacherName: '',             room: 'Hall',     type: 'assembly' },
      { className: 'Year 7',  streamName: '7i',  day: 'monday', period: '1', subject: 'Mathematics', teacherName: 'Grace Akinyi', room: 'Room 101', type: 'lesson' },
      { className: 'Year 7',  streamName: '7ii', day: 'monday', period: '1', subject: 'Mathematics', teacherName: 'Brian Kamau',  room: 'Room 102', type: 'lesson' },
      { className: 'Year 7',  streamName: '7i + 7ii', day: 'tuesday', period: '2', subject: 'PE', teacherName: 'Grace Akinyi', alsoTeaching: 'Brian Kamau', room: 'Field', type: 'lesson' },
    ],
    notes: [
      '# TIMETABLE IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   className   — REQUIRED, exact class name as shown in your Classes list',
      '#   streamName  — optional, exact stream name within that class (e.g. 7i, A).',
      '#                 Leave blank for a whole-class slot. Use this when different',
      '#                 streams have different teachers for the same subject/period',
      '#                 (e.g. 7i and 7ii each have their own Maths teacher) — without',
      '#                 it, two rows for the same class/day/period overwrite each',
      '#                 other instead of creating two separate slots.',
      '#                 Streams taught together: join names with +, e.g. 7i + 7ii.',
      '#   day         — REQUIRED: one of the school working days (Timetable → Days & rules)',
      '#   period      — REQUIRED: lesson period number, e.g. 1, 2, 3',
      '#   subject     — subject name, e.g. Mathematics (optional)',
      '#   teacherName — teacher first + last name, e.g. Grace Akinyi (matched to active staff)',
      '#   alsoTeaching — optional co-teachers in the same lesson, separated by ; (each must be a teacher)',
      '#   sharedWith  — optional, the OTHER classes taught in this same lesson, separated by ;',
      '#                 (e.g. Year 13). Give each class its own row at the same time, with the',
      '#                 same subject, teacher and room, each naming the others.',
      '#   room        — room name, e.g. Lab 1 or Room 202 (optional)',
      '#   type        — lesson | assembly | registration | free  (default: lesson)',
      '#',
      '#   period must be a lesson period in that class\'s bell schedule. Start and end times',
      '#   come from that schedule, not from this file. Breaks cannot be used.',
      '#   Existing slots for the same class/stream/day/period are UPDATED (upsert',
      '#   behaviour). Imported into the school\'s current academic year/term.',
      '#   To start fresh: clear your timetable in the Timetable module first, then import.',
      '#   Maximum 500 rows per import file.',
      '#',
    ]
  },

  finance: {
    plan:    'finance',
    rbacRes: 'finance',
    headers: ['admissionNumber', 'title', 'description', 'amount', 'amountPaid', 'dueDate'],
    examples: [
      { admissionNumber: 'ADM-2026-001', title: 'Term 1 Fees', description: 'Tuition Fee', amount: '45000', amountPaid: '20000', dueDate: '2026-03-31' },
      { admissionNumber: 'ADM-2026-002', title: 'Term 1 Fees', description: 'Tuition Fee', amount: '45000', amountPaid: '',      dueDate: '2026-03-31' },
      { admissionNumber: 'ADM-2026-001', title: 'Term 1 Fees', description: 'Transport',   amount: '3000',  amountPaid: '3000',  dueDate: '2026-03-31' },
    ],
    notes: [
      '# FINANCE IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   admissionNumber — REQUIRED, student admission number as shown in Msingi',
      '#   title           — REQUIRED, invoice title e.g. "Term 1 School Fees"',
      '#   description     — REQUIRED, line item description e.g. "Tuition Fee"',
      '#   amount          — REQUIRED, total invoice amount e.g. 45000',
      '#   amountPaid      — OPTIONAL, amount already paid before import (e.g. 20000). Default: 0.',
      '#                     Use this for opening balances when migrating from another system.',
      '#                     Must be ≤ amount. Creates a payment record (method: Other).',
      '#   dueDate         — format YYYY-MM-DD (optional)',
      '#',
      '#   Each row creates ONE invoice with ONE line item for the given student.',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 rows per import file.',
      '#',
    ],
  },

  inventory: {
    plan:    'inventory',
    rbacRes: 'inventory',
    headers: ['itemCode', 'name', 'categoryName', 'quantity', 'unit', 'location', 'status', 'purchaseDate', 'origin', 'supplier', 'purchaseValue'],
    examples: [
      { itemCode: 'ICT-001', name: 'Dell Laptop', categoryName: 'ICT', quantity: '10', unit: 'pcs', location: 'ICT Store Room', status: 'active', purchaseDate: '2026-01-15', origin: 'imported_china', supplier: 'Nairobi Office Supplies Ltd', purchaseValue: '650000' },
      { itemCode: 'LAB-014', name: 'Microscope',  categoryName: 'Laboratory', quantity: '5', unit: 'pcs', location: 'Science Lab', status: 'active', purchaseDate: '', origin: 'local', supplier: '', purchaseValue: '' },
    ],
    notes: [
      '# INVENTORY IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   itemCode      — REQUIRED, unique per school, e.g. "ICT-001"',
      '#   name          — REQUIRED, e.g. "Dell Laptop"',
      '#   categoryName  — REQUIRED, exact category name as shown in Inventory -> Categories. Create it first if missing.',
      '#   quantity      — OPTIONAL opening quantity (whole number). Default: 0.',
      '#   unit          — OPTIONAL, e.g. pcs, boxes, litres. Default: pcs.',
      '#   location      — OPTIONAL store/location reference',
      '#   status        — OPTIONAL: active | inactive | discontinued. Default: active.',
      '#   purchaseDate  — OPTIONAL, format YYYY-MM-DD',
      '#   origin        — OPTIONAL: local | imported_china | imported_other',
      '#   supplier      — OPTIONAL, company/vendor name (free text)',
      '#   purchaseValue — OPTIONAL, what was paid for this item, e.g. 45000',
      '#',
      '#   An itemCode that already exists for this school is skipped, not updated.',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 rows per import file.',
      '#',
    ],
  },

  library: {
    plan:    'library',
    rbacRes: 'library',
    headers: ['title', 'author', 'isbn', 'category', 'publisher', 'publishYear', 'copies', 'location', 'purchaseDate', 'origin', 'supplier', 'purchaseValue'],
    examples: [
      { title: 'Things Fall Apart', author: 'Chinua Achebe', isbn: '9780385474542', category: 'Fiction', publisher: 'Anchor Books', publishYear: '1994', copies: '5', location: 'Shelf F2', purchaseDate: '2026-02-01', origin: 'local', supplier: 'Text Book Centre', purchaseValue: '3500' },
      { title: 'KLB Mathematics Form 3', author: '', isbn: '', category: 'Textbook', publisher: 'KLB', publishYear: '2022', copies: '40', location: 'Shelf T1', purchaseDate: '', origin: '', supplier: '', purchaseValue: '' },
    ],
    notes: [
      '# LIBRARY IMPORT TEMPLATE — Msingi School Management',
      '# Instructions:',
      '#   title         — REQUIRED, e.g. "Things Fall Apart"',
      '#   author        — OPTIONAL',
      '#   isbn          — OPTIONAL',
      '#   category      — OPTIONAL free text, e.g. General | Textbook | Fiction | Reference | Periodical / Magazine',
      '#                   (matches Library -> Settings categories, but any text is accepted — not a hard list)',
      '#   publisher     — OPTIONAL',
      '#   publishYear   — OPTIONAL, 4-digit year',
      '#   copies        — OPTIONAL total copies. Default: 1.',
      '#   location      — OPTIONAL shelf/section reference',
      '#   purchaseDate  — OPTIONAL, format YYYY-MM-DD',
      '#   origin        — OPTIONAL: local | imported_china | imported_other',
      '#   supplier      — OPTIONAL, company/vendor name (free text)',
      '#   purchaseValue — OPTIONAL, what was paid for this book/batch, e.g. 3500',
      '#',
      '#   Every row creates a NEW book record — there is no duplicate-title check',
      '#   (two schools may legitimately own multiple distinct copies catalogued',
      '#   separately, or the same title from different publishers/years).',
      '#   Rows beginning with # are ignored.',
      '#   Maximum 500 rows per import file.',
      '#',
    ],
  },
};

/* ── Middleware to accept raw CSV body ───────────────────────── */
// express.json() is already mounted globally, so we only need text parsing here
const rawText = express.text({ type: 'text/csv', limit: '5mb' });

/* ── Helper: resolve class name → classId ────────────────────── */
async function _buildClassMap(schoolId) {
  const Classes = tenantModel('classes', { schoolId });
  const docs    = await Classes.find({ schoolId }).select('id _id name sectionKey').lean();
  const map     = {};
  for (const c of docs) {
    map[c.name.toLowerCase().trim()] = { id: c.id || c._id?.toString(), name: c.name, sectionKey: c.sectionKey || null };
  }
  return map;
}

/* ── Helper: resolve (classId + streamName) → streamId ─────── */
async function _buildStreamMap(schoolId) {
  const Streams = tenantModel('streams', { schoolId });
  const docs    = await Streams.find({ schoolId }).select('id _id classId name').lean();
  const map     = {};
  for (const s of docs) {
    const key = `${s.classId}::${s.name.toLowerCase().trim()}`;
    map[key] = { id: s.id || s._id?.toString(), name: s.name };
  }
  return map;
}

/* ── Helper: resolve teacher name → { teacherId, teacherName } ── */
async function _buildTeacherMap(schoolId) {
  const docs = await tenantModel('teachers', { schoolId })
    .find({ schoolId, status: 'active' })
    .select('userId id firstName lastName')
    .lean();
  const map = {};
  for (const t of docs) {
    const key = `${t.firstName} ${t.lastName}`.toLowerCase().trim();
    map[key] = {
      // userId ?? id ?? _id — this used to jump straight from userId to
      // the raw Mongo _id, skipping the teacher's own `id`. AddSlotSlideOver/
      // teaching-assignments.js/TimetablePage.jsx's teacherKey() all use
      // this exact chain to store and look up timetable teacherId — a
      // teacher with no linked login account imported here previously got
      // a value matching NONE of those forms, invisible to Teacher View,
      // Cover/Subs, and Emergency Online Mode's meeting-link lookup even
      // though the row imported "successfully" with the right name shown.
      teacherId:   t.userId ?? t.id ?? String(t._id),
      teacherName: `${t.firstName} ${t.lastName}`.trim(),
    };
  }
  return map;
}

/* Renders the "Your school currently requires" block for the students
   template, from this school's ACTUAL resolved settings — found and
   fixed 2026-09-07 alongside the Settings toggles themselves: this
   template's notes previously said "REQUIRED" unconditionally, which
   would have been flatly wrong the moment any school turned one off. */
function _studentRequirementNotes(requiredFields) {
  const label = { dateOfBirth: 'Date of Birth', gender: 'Gender', guardianRequired: 'at least one parent named', guardianEmailRequired: "a named parent's email" };
  const on  = Object.keys(label).filter(k => requiredFields[k]).map(k => label[k]);
  const off = Object.keys(label).filter(k => !requiredFields[k]).map(k => label[k]);
  const lines = [`#   Your school currently REQUIRES: ${on.length ? on.join(', ') : 'none of these'}.`];
  if (off.length) lines.push(`#   Your school does NOT require: ${off.join(', ')}. (Settings -> School Profile -> Admission Requirements)`);
  return lines;
}

/* ─────────────────────────────────────────────────────────────
   GET /api/import-export/template/:type
   Download a demo CSV template with example rows and instructions
   ──────────────────────────────────────────────────────────── */
router.get('/template/:type', authMiddleware, async (req, res) => { // rbac: static blank CSV template, no tenant data — intentionally open
  const tpl = TEMPLATES[req.params.type];
  if (!tpl) return E.notFound(res, `No template for type '${req.params.type}'. Valid types: ${Object.keys(TEMPLATES).join(', ')}`);

  let notes = tpl.notes;
  if (req.params.type === 'students') {
    const schoolDoc      = await _model('schools').findOne({ id: req.jwtUser.schoolId }, { admissionConfig: 1 }).lean();
    const requiredFields = resolveRequiredFields(schoolDoc?.admissionConfig);
    const idx = notes.indexOf('#REQUIREMENT_NOTES_PLACEHOLDER#');
    if (idx !== -1) notes = [...notes.slice(0, idx), ..._studentRequirementNotes(requiredFields), ...notes.slice(idx + 1)];
  }

  const lines = [
    ...notes,
    /* csvCell (audit 2026-12 finding 7): the same spreadsheet-safe writer
       as every export. A template example starting with = or + must not
       become a formula when the file is opened, and the quoted headers
       match the rest of the CSV surface (parseCSV round-trips). */
    tpl.headers.map(csvCell).join(','),
    ...tpl.examples.map(row => tpl.headers.map(h => csvCell(row[h])).join(','))
  ];

  const csv = '﻿' + lines.join('\n'); // BOM for Excel

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="msingi_${req.params.type}_template.csv"`);
  return res.send(csv);
});

/* ─────────────────────────────────────────────────────────────
   POST /api/import-export/:type
   Accepts: text/csv (raw) or application/json { rows: [...] }
   Returns import summary: { created, skipped, errors[] }
   ──────────────────────────────────────────────────────────── */

/* ── Student import handler ───────────────────────── */
/* partTimeDays: "Mon 16:00-18:00; Sat 09:00-12:00" → [{ day, startTime, endTime }].
   Returns { slots } or { error }. Days by full name or first three letters;
   times as H:MM or HH:MM (24-hour). The same rules as the profile form. */
const _DAY_BY_KEY = Object.fromEntries(DAYS.flatMap(d => [[d, d], [d.slice(0, 3), d]]));
function _parsePartTimeDays(text) {
  const slots = [];
  const pad = t => (t.length === 4 ? `0${t}` : t);
  for (const part of String(text).split(/[;|\n]/).map(p => p.trim()).filter(Boolean)) {
    const m = part.match(/^([a-z]+)\.?\s+(\d{1,2}:\d{2})\s*(?:-|–|to)\s*(\d{1,2}:\d{2})$/i);
    const day = m && _DAY_BY_KEY[m[1].toLowerCase()];
    if (!m || !day) return { error: `Can't read "${part}". Write each day like "Mon 16:00-18:00", separated by ;` };
    const startTime = pad(m[2]), endTime = pad(m[3]);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime)) {
      return { error: `"${part}": use 24-hour times such as 08:00 or 16:30.` };
    }
    slots.push({ day, startTime, endTime });
  }
  if (slots.length > 42) return { error: 'At most 42 day-and-time entries per learner.' };
  const problem = scheduleProblem(slots);
  return problem ? { error: problem } : { slots: sortSchedule(slots) };
}

async function _importStudents(rows, schoolId, userId, req) {
  const [classMap, streamMap] = await Promise.all([
    _buildClassMap(schoolId),
    _buildStreamMap(schoolId),
  ]);
  const Students = tenantModel('students', { schoolId });

  // Load school's admission number config + houses once for the whole batch
  const schoolDoc = await _model('schools').findOne({ id: schoolId }, { admissionConfig: 1, houses: 1 }).lean();
  const admCfg    = schoolDoc?.admissionConfig || {};
  // Same per-school toggles the Admissions application form now respects
  // (server/utils/admission-requirements.js) — kept in sync deliberately,
  // not re-implemented, so a school's Settings choice applies identically
  // whether a student arrives via the pipeline or bulk import.
  const requiredFields = resolveRequiredFields(admCfg);
  const houseMap  = {};
  for (const h of (schoolDoc?.houses ?? [])) {
    if (h?.name) houseMap[h.name.toLowerCase().trim()] = h.id ?? h.name;
  }

  // Same current-period resolution the regular Add Student form defaults
  // to client-side — the bulk-import path bypasses that form entirely
  // (builds student docs directly, not through StudentCreateSchema), so
  // without this every imported student silently ended up missing
  // enrollmentAcademicYearId/enrollmentTermId that every other student in
  // the system has. Resolved once for the whole batch, not per row — a
  // school with no academic years configured yet just gets nulls (a
  // brand-new school mid-onboarding), not an error.
  const currentPeriod = await resolveAcademicPeriod(schoolId, { schoolId }, {});

  const VALID_GENDER  = new Set(['male', 'female', 'other', 'prefer_not_to_say']);
  // 'withdrawn' is a real, live status (students.js's own StudentCreateSchema
  // enum, and the default list filter excludes it by name) that this
  // importer's validation was missing — any CSV row using it was rejected
  // as "invalid status" even though it's a legitimate value everywhere else.
  const VALID_STATUS  = new Set(['active', 'inactive', 'suspended', 'graduated', 'transferred', 'withdrawn']);

  // A manually-supplied admissionNumber matching an EXISTING student is
  // reported as its own outcome (2026-09) — not an error, and not a
  // second student silently created under the same number (there was no
  // check for this at all before: students_admission is a lookup index,
  // not a unique one, so a repeat number previously just created a
  // duplicate record with no warning). Deliberately NOT auto-updated —
  // decided with the user: report which admission numbers already
  // exist, alongside the created count, and keep row-level error DETAIL
  // reserved for genuine validation failures.
  const existingStudents = await Students.find({ schoolId }).select('admissionNumber').lean();
  const knownAdmNos = new Set(existingStudents.map(s => s.admissionNumber?.trim()).filter(Boolean));

  const results   = { created: 0, skipped: 0, alreadyExists: 0, errors: [] };
  const validRows = []; // collect valid rows before touching counters

  // Regular / part-time columns (v5.343.0). Off for the school → ignored,
  // with one note so nobody thinks they were saved.
  const learnersOn = learnerTypesEnabled(admCfg);
  const LEARNER_COLS = ['learnerType', 'learningMode', 'partTimeDays', 'partTimeRate', 'partTimeRateBasis'];
  const mayImportRates = learnersOn && rows.some(r => r.partTimeRate?.trim() || r.partTimeRateBasis?.trim()) ? await canSetRates(req) : false;
  let learnerNoteGiven = false;

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    // Skip comment rows
    if (r.firstName?.startsWith('#')) continue;

    // Required fields
    if (!r.firstName?.trim())   { results.errors.push({ row, field: 'firstName',   message: 'First name is required' });    results.skipped++; continue; }
    if (!r.lastName?.trim())    { results.errors.push({ row, field: 'lastName',    message: 'Last name is required' });     results.skipped++; continue; }
    // 2026-09 field update — dateOfBirth/gender are required by default,
    // matching the Admissions application form, but now a per-school
    // Settings toggle (requiredFields, resolved above) rather than a
    // fixed rule — a school that has relaxed either in Settings can
    // import rows missing it.
    if (requiredFields.dateOfBirth && !r.dateOfBirth?.trim()) { results.errors.push({ row, field: 'dateOfBirth', message: 'Date of birth is required' }); results.skipped++; continue; }
    if (requiredFields.gender && !r.gender?.trim())           { results.errors.push({ row, field: 'gender',      message: 'Gender is required' });        results.skipped++; continue; }

    // Field coercions / validations
    const gender = r.gender?.trim().toLowerCase();
    if (gender && !VALID_GENDER.has(gender)) {
      results.errors.push({ row, field: 'gender', message: `Invalid gender '${r.gender}'. Use: male, female, other, prefer_not_to_say` });
      results.skipped++; continue;
    }

    // At least one parent identifiable — EITHER the legacy parentName (+
    // phone or email) columns, OR the newer Mother/Father columns (2026-09
    // field update). Accepting either keeps existing customer CSV files
    // (built before Mother/Father existed) working unchanged, while
    // requiring the same guardian-reachability guarantee Admissions now
    // enforces for anyone using the new columns.
    const hasLegacyParent = !!(r.parentName?.trim() && (r.parentPhone?.trim() || r.parentEmail?.trim()));
    if (!hasLegacyParent) {
      // Propagate the ACTUAL error from the shared validator — not a
      // generic stand-in — so a specific problem (e.g. "motherEmail
      // required because motherName is set") is reported as that
      // specific field, not folded into a vague catch-all message.
      const guardianErrors = validateGuardianRequirement(r, requiredFields);
      if (guardianErrors) {
        results.errors.push({ row, field: guardianErrors[0].field, message: guardianErrors[0].message });
        results.skipped++; continue;
      }
    }

    // Real incident: this regex (and its 4 siblings below/elsewhere in this
    // file) used to allow a trailing comma — [^\s@]+ only excludes
    // whitespace and @, so "name@gmail.com," matched as "valid" and got
    // imported as-is. A real CSV import for one school did exactly that
    // across 8 students' mother/father/parent email columns; the stricter
    // z.string().email() every subsequent edit route validates with then
    // rejected those same values, and since motherEmail/fatherEmail have
    // no edit UI post-admission, the school had no way to self-correct
    // them. Now excludes comma too — every other legal email character is
    // still allowed.
    const motherEmail = r.motherEmail?.trim();
    if (motherEmail && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(motherEmail)) {
      results.errors.push({ row, field: 'motherEmail', message: `Invalid email '${motherEmail}'` });
      results.skipped++; continue;
    }
    const fatherEmail = r.fatherEmail?.trim();
    if (fatherEmail && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(fatherEmail)) {
      results.errors.push({ row, field: 'fatherEmail', message: `Invalid email '${fatherEmail}'` });
      results.skipped++; continue;
    }

    const status = r.status?.trim().toLowerCase() || 'active';
    if (!VALID_STATUS.has(status)) {
      results.errors.push({ row, field: 'status', message: `Invalid status '${r.status}'. Use: active, inactive, suspended, graduated, transferred` });
      results.skipped++; continue;
    }

    // Email validations
    const parentEmail = r.parentEmail?.trim();
    if (parentEmail && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(parentEmail)) {
      results.errors.push({ row, field: 'parentEmail', message: `Invalid email '${parentEmail}'` });
      results.skipped++; continue;
    }

    const schoolEmail = r.schoolEmail?.trim();
    if (schoolEmail && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(schoolEmail)) {
      results.errors.push({ row, field: 'schoolEmail', message: `Invalid school email '${schoolEmail}'` });
      results.skipped++; continue;
    }

    // Class name → id resolution
    let classId   = null;
    let className = null;
    let streamId  = null;
    let streamName = null;
    if (r.className?.trim()) {
      const classEntry = classMap[r.className.trim().toLowerCase()];
      if (!classEntry) {
        results.errors.push({ row, field: 'className', message: `Class '${r.className}' not found. Create it first in Msingi, then re-import.` });
        results.skipped++; continue;
      }
      classId   = classEntry.id;
      className = classEntry.name;
      // Stream name → id resolution (only possible once classId is known)
      if (r.streamName?.trim()) {
        const streamKey   = `${classId}::${r.streamName.trim().toLowerCase()}`;
        const streamEntry = streamMap[streamKey] ?? null;
        if (!streamEntry) {
          results.errors.push({ row, field: 'streamName', message: `Stream '${r.streamName}' not found in class '${r.className}'. Create it first, then re-import.` });
          results.skipped++; continue;
        }
        streamId   = streamEntry.id;
        streamName = streamEntry.name;
      }
    } else if (r.streamName?.trim()) {
      // streamName provided without className — warn but don't block
      results.errors.push({ row, field: 'streamName', message: `streamName '${r.streamName}' ignored — className is required to resolve a stream.` });
    }

    // House name → id resolution — optional, resolved against the same
    // school.houses list the House Cup / behaviour points system reads.
    let houseId = null;
    if (r.houseName?.trim()) {
      houseId = houseMap[r.houseName.trim().toLowerCase()] ?? null;
      if (!houseId) {
        results.errors.push({ row, field: 'houseName', message: `House '${r.houseName}' not found. Create it first in Settings, then re-import.` });
        results.skipped++; continue;
      }
    }

    // Opening fee columns — validate only if amount is provided
    if (r.openingFeeAmount?.trim()) {
      const feeAmt  = parseFloat(r.openingFeeAmount);
      const feePaid = parseFloat(r.openingFeePaid || '0');
      if (isNaN(feeAmt) || feeAmt <= 0) {
        results.errors.push({ row, field: 'openingFeeAmount', message: `openingFeeAmount must be a positive number. Got: '${r.openingFeeAmount}'` });
        results.skipped++; continue;
      }
      if (isNaN(feePaid) || feePaid < 0) {
        results.errors.push({ row, field: 'openingFeePaid', message: `openingFeePaid must be a non-negative number. Got: '${r.openingFeePaid}'` });
        results.skipped++; continue;
      }
      if (feePaid > feeAmt) {
        results.errors.push({ row, field: 'openingFeePaid', message: `openingFeePaid (${feePaid}) cannot exceed openingFeeAmount (${feeAmt})` });
        results.skipped++; continue;
      }
    }

    const manualAdmNo = r.admissionNumber?.trim() || null;
    if (manualAdmNo && knownAdmNos.has(manualAdmNo)) {
      // Already exists — reported separately from results.errors/skipped;
      // see results.alreadyExists comment above.
      results.alreadyExists++;
      continue;
    }
    // Regular / part-time learner columns
    let learner = null;
    if (!learnersOn) {
      if (!learnerNoteGiven && LEARNER_COLS.some(k => r[k]?.trim())) {
        learnerNoteGiven = true;
        results.errors.push({ row, field: 'learnerType', message: 'learnerType, learningMode, partTimeDays and partTimeRate were ignored for every row: switch on "Regular and part-time learners" in Settings -> School Profile first.' });
      }
    } else {
      const typeRaw = r.learnerType?.trim().toLowerCase().replace(/[\s-]+/g, '_');
      const learnerType = !typeRaw ? null : typeRaw === 'parttime' ? 'part_time' : typeRaw;
      if (learnerType && !['regular', 'part_time'].includes(learnerType)) {
        results.errors.push({ row, field: 'learnerType', message: `Invalid learnerType '${r.learnerType}'. Use: regular, part_time` });
        results.skipped++; continue;
      }
      const learningMode = r.learningMode?.trim().toLowerCase() || null;
      if (learningMode && !LEARNING_MODES.includes(learningMode)) {
        results.errors.push({ row, field: 'learningMode', message: `Invalid learningMode '${r.learningMode}'. Use: ${LEARNING_MODES.join(', ')}` });
        results.skipped++; continue;
      }
      let partTimeSchedule = null;
      if (r.partTimeDays?.trim()) {
        const parsed = _parsePartTimeDays(r.partTimeDays);
        if (parsed.error) { results.errors.push({ row, field: 'partTimeDays', message: parsed.error }); results.skipped++; continue; }
        partTimeSchedule = parsed.slots;
      }
      let rate = null;
      const rateRaw = r.partTimeRate?.trim().replace(/,/g, '');
      const basis   = r.partTimeRateBasis?.trim().toLowerCase();
      if (rateRaw || basis) {
        if (!mayImportRates) {
          results.errors.push({ row, field: 'partTimeRate', message: 'Only someone with Finance access can set what a learner pays. Leave partTimeRate blank, or ask Finance to import this file.' });
          results.skipped++; continue;
        }
        const amount = Number(rateRaw);
        if (!rateRaw || !Number.isFinite(amount) || amount < 0 || amount > 100_000_000) {
          results.errors.push({ row, field: 'partTimeRate', message: `partTimeRate must be an amount of 0 or more. Got: '${r.partTimeRate || ''}'` });
          results.skipped++; continue;
        }
        if (!RATE_BASES.includes(basis)) {
          results.errors.push({ row, field: 'partTimeRateBasis', message: `partTimeRateBasis must be one of: ${RATE_BASES.join(', ')}. Got: '${r.partTimeRateBasis || ''}'` });
          results.skipped++; continue;
        }
        rate = { basis, amount };
      }
      learner = { learnerType, learningMode, partTimeSchedule, rate };
    }

    if (manualAdmNo) knownAdmNos.add(manualAdmNo); // prevent within-batch duplicates too

    validRows.push({ r, row, gender, status, parentEmail, schoolEmail, classId, className, streamId, streamName, houseId, manualAdmNo, learner });
  }

  // Reserve admission numbers only for rows that don't supply their own —
  // checked against knownAdmNos (every existing student, plus every
  // manual number already claimed above) so an out-of-sync counter can't
  // hand out a number a manually-imported student already has. See
  // reserveFreeAdmissionNumbers' own comment for the full story.
  const needsAuto = validRows.filter(v => !v.manualAdmNo);
  const autoNos   = needsAuto.length > 0
    ? await reserveFreeAdmissionNumbers(schoolId, needsAuto.length, admCfg, n => knownAdmNos.has(n))
    : [];
  let autoIdx = 0;

  const toInsert = validRows.map(({ r, gender, status, parentEmail, schoolEmail, classId, className, streamId, streamName, houseId, manualAdmNo, learner }) => {
    // Mother/Father → legacy parentName/Email/Phone, same derivation
    // Admissions uses (server/utils/guardian-contact.js). Only overrides
    // the raw parentName/Email/Phone columns when Mother/Father data is
    // actually present — a row using only the old columns (no Mother/
    // Father at all) passes through completely unchanged, so existing
    // customer CSV files built before this field update keep working.
    const derived = resolvePrimaryContact(r);
    const emergencyProvided = r.emergencyContactName?.trim() || r.emergencyContactPhone?.trim() || r.emergencyContactRelation?.trim();
    const allergiesProvided = r.allergies?.trim();

    return {
      id:              uuidv4(),
      schoolId,
      admissionNumber: manualAdmNo || autoNos[autoIdx++],
      firstName:       r.firstName.trim(),
      lastName:        r.lastName.trim(),
      middleName:      r.middleName?.trim() || undefined,
      dateOfBirth:     r.dateOfBirth?.trim() || undefined,
      gender:          gender || undefined,
      classId:         classId    || undefined,
      className:       className  || undefined,
      houseId:         houseId    || undefined,
      enrollmentAcademicYearId: currentPeriod.academicYearId || undefined,
      enrollmentTermId:         currentPeriod.termId || undefined,
      streamId:        streamId   || undefined,
      streamName:      streamName || undefined,
      parentName:      derived?.parentName  || r.parentName?.trim()  || undefined,
      parentEmail:     derived?.parentEmail || parentEmail           || undefined,
      parentPhone:     derived?.parentPhone || r.parentPhone?.trim() || undefined,
      parentRelationship: derived?.parentRelationship || undefined,
      // Raw Mother/Father fields — preserved alongside the derived legacy
      // fields above, same as Admissions, so the detail isn't lost even
      // though only one parent feeds the portal/communications fields.
      motherName:      r.motherName?.trim()   || undefined,
      motherEmail:      r.motherEmail?.trim() ? r.motherEmail.trim() : undefined,
      motherPhone:      r.motherPhone?.trim() || undefined,
      motherIdNumber:   r.motherIdNumber?.trim() || undefined,
      fatherName:       r.fatherName?.trim()   || undefined,
      fatherEmail:       r.fatherEmail?.trim() ? r.fatherEmail.trim() : undefined,
      fatherPhone:       r.fatherPhone?.trim() || undefined,
      fatherIdNumber:    r.fatherIdNumber?.trim() || undefined,
      schoolEmail:     schoolEmail || undefined,
      address:         r.address?.trim() || undefined,
      enrollmentDate:  r.enrollmentDate?.trim() || undefined,
      status,
      medicalNotes:    r.medicalNotes?.trim() || undefined,
      // Allergies/Emergency Contact — nested under `medical`, matching the
      // exact shape the Student Profile's own Medical tab already reads/
      // writes (MedicalInfoSchema, StudentProfile.jsx's onSave({medical:
      // form})) — NOT a new, disconnected top-level field.
      ...((allergiesProvided || emergencyProvided) ? {
        medical: {
          ...(allergiesProvided ? { allergies: r.allergies.trim() } : {}),
          ...(r.emergencyContactName?.trim()     ? { emergencyName:     r.emergencyContactName.trim() }     : {}),
          ...(r.emergencyContactPhone?.trim()    ? { emergencyPhone:    r.emergencyContactPhone.trim() }    : {}),
          ...(r.emergencyContactRelation?.trim() ? { emergencyRelation: r.emergencyContactRelation.trim() } : {}),
        },
      } : {}),
      ...(learner?.learnerType      ? { learnerType: learner.learnerType } : {}),
      ...(learner?.learningMode     ? { learningMode: learner.learningMode } : {}),
      ...(learner?.partTimeSchedule ? { partTimeSchedule: learner.partTimeSchedule } : {}),
      createdBy:       userId,
      updatedBy:       userId,
    };
  });

  // Track which indices failed so we only create invoices for confirmed inserts
  const failedStudentIndices = new Set();

  if (toInsert.length > 0) {
    try {
      await Students.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        err.writeErrors.forEach(we => {
          failedStudentIndices.add(we.index);
          results.errors.push({ row: validRows[we.index]?.row ?? we.index + 1, message: we.errmsg || 'Duplicate record' });
          results.skipped++;
        });
        results.created = toInsert.length - failedStudentIndices.size;
      } else throw err;
    }
  }

  // What each part-timer pays → learner_rates (audited, Finance only), for
  // the students that were actually created.
  const rateRows = validRows.map((vr, idx) => ({ ...vr, idx })).filter(({ idx, learner }) => !failedStudentIndices.has(idx) && learner?.rate);
  for (const { idx, row, learner } of rateRows) {
    try {
      await saveRate(req, { studentId: toInsert[idx].id }, learner.rate);
      results.ratesSaved = (results.ratesSaved || 0) + 1;
    } catch (err) {
      console.error('[import] learner rate:', err.message);
      results.errors.push({ row, field: 'partTimeRate', message: 'The student was created but their rate was not saved. Set it on their profile.' });
    }
  }

  // Create opening fee invoices + payment records for successfully inserted students
  const feeRows = validRows
    .map((vr, idx) => ({ ...vr, idx }))
    .filter(({ idx, r }) => !failedStudentIndices.has(idx) && r.openingFeeAmount?.trim());

  if (feeRows.length > 0) {
    const Invoices    = tenantModel('invoices', { schoolId });
    const Payments    = tenantModel('payments', { schoolId });
    // Opening balances are filed with server-generated numbers but never
    // advance the invoice counter, so the counter can already be sitting
    // behind a number one of these rows would take — the same drift the
    // admission-number walk fixes. Check against every number this school
    // already holds, same as the student rows above.
    const knownInvNos = new Set((await Invoices.find({ schoolId }).select('invoiceNumber').lean())
      .map(i => i.invoiceNumber?.trim()).filter(Boolean));
    const invoiceNums = await reserveFreeInvoiceNumbers(schoolId, feeRows.length, n => knownInvNos.has(n));
    const now         = new Date().toISOString();

    const invoiceDocs = [];
    const paymentDocs = [];

    feeRows.forEach(({ r, idx }, fi) => {
      const total   = _round(parseFloat(r.openingFeeAmount));
      const paid    = _round(parseFloat(r.openingFeePaid || '0'));
      const balance = _round(total - paid);
      const invStatus = balance <= 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid';
      const invId   = uuidv4();
      const student = toInsert[idx];
      const title   = r.openingFeeTitle?.trim() || 'Opening Fee Balance';

      // Cross-module import audit (2026-08) — two DELIBERATE differences
      // from finance.js's own POST /invoices, recorded here so neither
      // reads as an oversight to a future reader comparing the two paths:
      //   1. No academicYearId/termId is resolved/stamped (POST /invoices
      //      live-resolves the current period). An opening/migration
      //      balance usually predates the student's actual Msingi
      //      enrollment, so stamping it with "today's" period could be
      //      actively wrong, not just incomplete — unlike a student's own
      //      enrollment period (fixed above to auto-resolve), there's no
      //      safe default here. If period attribution is ever needed for
      //      these, it should be an explicit import column, not a guess.
      //   2. No _notifyInvoiceCreated call — a real-time "you have a new
      //      invoice" ping for a backdated historical balance would likely
      //      confuse a parent, not inform them. importedOpeningBalance:true
      //      below is what marks these as migration records, not new ones.
      // Decided, not defaulted — see the cross-module import audit.
      invoiceDocs.push({
        id:            invId,
        schoolId,
        invoiceNumber: invoiceNums[fi],
        studentId:     student.id,
        studentName:   `${student.firstName} ${student.lastName}`,
        title,
        lineItems: [{ description: title, quantity: 1, unitPrice: total, total }],
        subtotal:  total,
        discount:  0,
        tax:       0,
        total,
        amountPaid: paid,
        balance,
        status:    invStatus,
        dueDate:   r.openingFeeDueDate?.trim() || undefined,
        importedOpeningBalance: true,
        createdBy: userId,
        updatedBy: userId,
      });

      if (paid > 0) {
        paymentDocs.push({
          id:          uuidv4(),
          schoolId,
          invoiceId:   invId,
          studentId:   student.id,
          studentName: `${student.firstName} ${student.lastName}`,
          amount:      paid,
          method:      'other',
          reference:   OPENING_REFERENCE,
          openingBalance: true, // money from before Msingi, not today's collection
          notes:       'Pre-Msingi payment recorded at student import',
          paidAt:      now,
          createdBy:   userId,
        });
      }
    });

    try {
      await Invoices.insertMany(invoiceDocs, { ordered: false });
      results.invoicesCreated = invoiceDocs.length;
    } catch (invErr) {
      if (invErr.writeErrors) {
        results.invoicesCreated = invoiceDocs.length - invErr.writeErrors.length;
        invErr.writeErrors.forEach(we => {
          results.errors.push({ row: feeRows[we.index]?.row, message: 'Student created but opening fee invoice failed — add manually in Finance' });
        });
      } else throw invErr;
    }

    if (paymentDocs.length > 0) {
      // Non-fatal: if payment records fail, invoice balances are still correct until
      // the next payment is recorded (which would recompute from payments collection).
      await Payments.insertMany(paymentDocs, { ordered: false }).catch(e => {
        console.error('[import/students] Opening balance payment records failed:', e.message);
      });
    }

    // Cross-module import audit (2026-08): finance.js's own POST /invoices
    // and POST /fee-structures/:id/generate both log every invoice-creating
    // action — this path created real invoice/payment documents with none
    // at all. One summary entry per import batch (not one per invoice),
    // matching the same choice bulk_invoices_generated already made for
    // the equivalent bulk case.
    if ((results.invoicesCreated ?? 0) > 0 && req) {
      AuditService.log({
        action: 'finance.invoices_imported', actor: req.jwtUser, schoolId,
        target: { type: 'import', id: null, label: 'Student import — opening fee balances' },
        details: { invoicesCreated: results.invoicesCreated, studentsImported: results.created }, req,
      });
    }
  }

  return results;
}

/* ── Teacher import handler ────────────────────────── */
// staffType/role separation audit (2026-08): this handler used to
// hardcode `role: 'teacher'` on every auto-created login account
// regardless of what the imported person actually does — the exact
// "assumed all staff are teachers" mistake fixed everywhere else in the
// app this session, still alive here because bulk import was a fourth,
// previously-missed write path. staffType is now a real column, validated
// against the same SYSTEM_ROLES/custom_roles allowlist and superadmin-
// only admin-role gate every other role-assigning route uses (see
// utils/role-validation.js) — resolved once for the whole batch rather
// than per row, matching this file's existing prefetch pattern
// (classMap/streamMap/teacherMap above).
async function _importTeachers(rows, schoolId, userId, req) {
  const Teachers = tenantModel('teachers', { schoolId });

  const VALID_GENDER     = new Set(['male', 'female', 'other', 'prefer_not_to_say']);
  const VALID_STATUS     = new Set(['active', 'inactive', 'on_leave', 'terminated']);
  const VALID_CONTRACT   = new Set(['full_time', 'part_time', 'supply', 'volunteer']);

  const results   = { created: 0, skipped: 0, errors: [] };
  const validRows = [];

  // Pre-fetch existing emails, valid roles, and departments once for the whole batch
  const existing     = await Teachers.find({ schoolId }).select('email').lean();
  const knownEmails  = new Set(existing.map(t => t.email.toLowerCase()));
  const customRoles  = await tenantModel('custom_roles', { schoolId }).find({ schoolId }).select('key label').lean();
  // staffType lookup (2026-09 fix) — resolves whatever a real CSV
  // actually contains to the canonical role key. Found live: a school
  // filled staffType with the human-readable name shown everywhere else
  // in the UI ("Teacher", "Deputy Principal", "Kitchen Assistant" — the
  // exact label they'd just created in Settings -> Roles & Permissions),
  // and every one of those rows was rejected — the importer only ever
  // matched the exact-case machine key ('teacher', 'deputy_principal',
  // 'kitchen_assistant'), the same string settings.js's custom-role
  // creation derives from a label but never surfaces back to the CSV
  // author. Three forms now resolve to the same canonical key:
  //   1. the machine key itself, any case ('teacher', 'TEACHER')
  //   2. a built-in role's spaced-out human form, any case
  //      ('Deputy Principal' -> deputy_principal) — a deterministic
  //      reversal of the key's own underscore formatting, not a new
  //      alias with its own meaning, so it can't collide with anything
  //   3. a custom role's actual label as shown in Settings, any case
  //      ('Kitchen Assistant' -> kitchen_assistant)
  // A role like "Director" or "Administrator" that isn't a built-in and
  // has no matching custom role yet still correctly fails — it must
  // exist in Settings -> Roles & Permissions first; this only removes
  // the exact-string-match trap for roles that already do exist.
  const roleLookup = new Map();
  for (const k of SYSTEM_ROLES) {
    roleLookup.set(k, k);
    roleLookup.set(k.replace(/_/g, ' '), k);
  }
  for (const cr of customRoles) {
    roleLookup.set(cr.key.toLowerCase(), cr.key);
    if (cr.label) roleLookup.set(cr.label.toLowerCase().trim(), cr.key);
  }
  // extraRoles: the 6 built-ins, plus whatever custom responsibilities this
  // school has defined (Settings → Staff Roles & Responsibilities) — a
  // hardcoded list here rejected every custom one outright, the same gap
  // teachers.js's single-record PUT/POST had (see that file's
  // _validateExtraRoles for the fuller rationale).
  const school = await _model('schools').findOne({ id: schoolId }).select('staffResponsibilities').lean();
  const VALID_EXTRA_ROLE = new Set([
    ...BUILTIN_EXTRA_ROLE_VALUES,
    ...(school?.staffResponsibilities ?? []).map(r => r.value),
  ]);
  const isSuperAdmin = req?.jwtUser?.role === 'superadmin' || (req?.jwtUser?.roles ?? []).includes('superadmin');
  const deptDocs = await tenantModel('departments', { schoolId }).find({ schoolId }).select('id name').lean();
  const deptMap  = {};
  for (const d of deptDocs) deptMap[d.name.toLowerCase().trim()] = d.id;

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.firstName?.startsWith('#')) continue;

    if (!r.firstName?.trim()) { results.errors.push({ row, field: 'firstName', message: 'First name is required' }); results.skipped++; continue; }
    if (!r.lastName?.trim())  { results.errors.push({ row, field: 'lastName',  message: 'Last name is required' });  results.skipped++; continue; }

    const email = r.email?.trim().toLowerCase();
    if (!email) { results.errors.push({ row, field: 'email', message: 'Email is required for teachers' }); results.skipped++; continue; }
    if (!/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email)) { results.errors.push({ row, field: 'email', message: `Invalid email '${email}'` }); results.skipped++; continue; }
    if (knownEmails.has(email)) { results.errors.push({ row, field: 'email', message: `Email '${email}' already exists in this school` }); results.skipped++; continue; }
    knownEmails.add(email);

    const gender = r.gender?.trim().toLowerCase();
    if (gender && !VALID_GENDER.has(gender)) {
      results.errors.push({ row, field: 'gender', message: `Invalid gender '${r.gender}'` });
      results.skipped++; continue;
    }

    const contractType = r.contractType?.trim().toLowerCase();
    if (contractType && !VALID_CONTRACT.has(contractType)) {
      results.errors.push({ row, field: 'contractType', message: `Invalid contractType '${r.contractType}'. Use: full_time, part_time, supply, volunteer` });
      results.skipped++; continue;
    }

    const status = r.status?.trim().toLowerCase() || 'active';
    if (!VALID_STATUS.has(status)) {
      results.errors.push({ row, field: 'status', message: `Invalid status '${r.status}'` });
      results.skipped++; continue;
    }

    // staffType — this is the actual system role, not a free-text job
    // title (see the template's own notes). Rejected outright if it
    // doesn't match a real role, rather than silently defaulting or
    // (as before) blindly hardcoding 'teacher' regardless of what was
    // given — an admin-role row from a non-superadmin caller is rejected
    // the same way every other role-assigning route in the app rejects it.
    const rawStaffType = r.staffType?.trim() || 'teacher';
    const staffType = roleLookup.get(rawStaffType.toLowerCase());
    if (!staffType) {
      results.errors.push({ row, field: 'staffType', message: `Invalid staffType '${rawStaffType}'. Use a real system role or a custom role name from Settings -> Roles & Permissions.` });
      results.skipped++; continue;
    }
    if (staffType === 'admin' && !isSuperAdmin) {
      results.errors.push({ row, field: 'staffType', message: `Only superadmin can grant the admin role. Row skipped.` });
      results.skipped++; continue;
    }

    // extraRoles — optional, comma-separated
    let extraRoles = [];
    if (r.extraRoles?.trim()) {
      const parts = r.extraRoles.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const bad = parts.filter(p => !VALID_EXTRA_ROLE.has(p));
      if (bad.length) {
        results.errors.push({ row, field: 'extraRoles', message: `Invalid extraRoles: ${bad.join(', ')}. Use: hod, class_teacher, timetabler, exam_officer, deputy, principal, or a custom responsibility from Settings -> Staff Roles & Responsibilities.` });
        results.skipped++; continue;
      }
      extraRoles = [...new Set(parts)];
    }

    // departmentName → departmentId resolution — optional
    let departmentId = null;
    if (r.departmentName?.trim()) {
      departmentId = deptMap[r.departmentName.trim().toLowerCase()] ?? null;
      if (!departmentId) {
        results.errors.push({ row, field: 'departmentName', message: `Department '${r.departmentName}' not found. Create it first in Settings -> Departments, then re-import.` });
        results.skipped++; continue;
      }
    }

    validRows.push({ r, row, email, gender, contractType, status, staffType, extraRoles, departmentId });
  }

  // Reserve all staff IDs in one atomic DB call
  const staffIds = validRows.length > 0
    ? await reserveStaffIds(schoolId, validRows.length)
    : [];

  const toInsert = validRows.map(({ r, email, gender, contractType, status, staffType, extraRoles, departmentId }, idx) => ({
    id:             uuidv4(),
    schoolId,
    staffId:        staffIds[idx],
    firstName:      r.firstName.trim(),
    lastName:       r.lastName.trim(),
    middleName:     r.middleName?.trim() || undefined,
    email,
    phone:          r.phone?.trim() || undefined,
    dateOfBirth:    r.dateOfBirth?.trim() || undefined,
    gender:         gender || undefined,
    title:          r.title?.trim() || undefined,
    staffType,
    extraRoles:     extraRoles.length ? extraRoles : undefined,
    departmentId:   departmentId || undefined,
    qualifications: r.qualifications?.trim() || undefined,
    joinDate:       r.joinDate?.trim() || undefined,
    contractType:   contractType || undefined,
    status,
    createdBy:      userId,
    updatedBy:      userId,
  }));

  const failedTeacherIndices = new Set();

  if (toInsert.length > 0) {
    try {
      await Teachers.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        err.writeErrors.forEach(we => {
          failedTeacherIndices.add(we.index);
          results.errors.push({ row: validRows[we.index]?.row ?? we.index + 1, message: we.errmsg || 'Duplicate record' });
          results.skipped++;
        });
        results.created = toInsert.length - failedTeacherIndices.size;
      } else throw err;
    }
  }

  /* ── Auto-create user accounts for successfully imported teachers ── */
  const successfulTeachers = toInsert.filter((_, idx) => !failedTeacherIndices.has(idx));
  results.usersCreated = 0;

  if (successfulTeachers.length > 0) {
    try {
      const Users   = tenantModel('users', { schoolId });
      const Schools = _model('schools');

      // Skip emails that already have login accounts
      const existingUsers  = await Users.find(
        { schoolId, email: { $in: successfulTeachers.map(t => t.email) } }
      ).select('email id').lean();
      const existingEmails = new Set(existingUsers.map(u => u.email.toLowerCase()));

      const school = await Schools.findOne({ id: schoolId }).lean();
      const now    = new Date().toISOString();

      const userDocs    = [];
      const credentials = []; // { email, name, tempPassword } for welcome emails

      for (const teacher of successfulTeachers) {
        if (existingEmails.has(teacher.email.toLowerCase())) continue;

        const tempPassword = _genTempPassword();
        // Cost 10 for batch imports (cost 12 for individual invites is fine;
        // at 12 rounds, 50 teachers would block for ~20s).
        const hash = await bcrypt.hash(tempPassword, 10);

        userDocs.push({
          id:                _uid(),
          schoolId,
          name:              `${teacher.firstName} ${teacher.lastName}`.trim(),
          email:             teacher.email.toLowerCase(),
          // Was hardcoded 'teacher' regardless of who was actually being
          // imported — now the same validated staffType stored on the
          // teacher record itself (validated above against SYSTEM_ROLES/
          // custom_roles, with the same superadmin-only admin-role gate
          // every other role-assigning route enforces).
          role:              teacher.staffType,
          roles:             [teacher.staffType],
          password:          hash,
          passwordChangedAt: now,
          isActive:          true,
          createdAt:         now,
          updatedAt:         now,
        });
        credentials.push({ email: teacher.email, name: `${teacher.firstName} ${teacher.lastName}`.trim(), tempPassword, role: teacher.staffType });
      }

      if (userDocs.length > 0) {
        let insertedEmails = new Set(credentials.map(c => c.email.toLowerCase()));

        try {
          await Users.insertMany(userDocs, { ordered: false });
          results.usersCreated = userDocs.length;
        } catch (bulkErr) {
          if (bulkErr.writeErrors) {
            // ordered:false — some docs succeeded; count the ones that actually made it
            const failedIndexes = new Set(bulkErr.writeErrors.map(e => e.index));
            results.usersCreated = userDocs.length - failedIndexes.size;
            // Only send welcome emails for successfully inserted users
            insertedEmails = new Set(
              credentials.filter((_, i) => !failedIndexes.has(i)).map(c => c.email.toLowerCase())
            );
            console.error(`[import/teachers] ${failedIndexes.size} user account(s) failed to insert:`, bulkErr.writeErrors.map(e => e.errmsg));
          } else {
            results.usersCreated = 0;
            results.userAccountError = bulkErr.message;
            insertedEmails = new Set(); // none were actually inserted
            console.error('[import/teachers] user account creation failed:', bulkErr.message);
          }
        }

        // Write userId back to teacher records — allows imported teachers to log in immediately
        try {
          const emailToUserId = new Map([
            ...existingUsers.map(u => [u.email.toLowerCase(), u.id]),
            ...userDocs.filter(u => insertedEmails.has(u.email.toLowerCase())).map(u => [u.email.toLowerCase(), u.id]),
          ]);
          await Promise.allSettled(
            successfulTeachers.map(t => {
              const uid = emailToUserId.get(t.email.toLowerCase());
              if (!uid) return Promise.resolve();
              return Teachers.updateOne({ id: t.id, schoolId }, { $set: { userId: uid } });
            })
          );
        } catch (writeErr) {
          console.error('[import/teachers] userId write-back failed (non-fatal):', writeErr.message);
        }

        // C8/MR-001 Phase 0 (ADR-0003, Shadow) — non-blocking, self-healing.
        // insertMany doesn't give per-document lifecycle hooks, so this runs
        // as a follow-up loop over the subset that actually inserted
        // (insertMany assigns _id client-side to every doc regardless of
        // write outcome, so userDocs[i]._id is safe to reuse here).
        try {
          const insertedDocs = userDocs.filter(u => insertedEmails.has(u.email.toLowerCase()));
          for (const doc of insertedDocs) {
            await provisionIdentityForUser(doc);
          }
        } catch (identityErr) {
          console.error('[import/teachers] identity provisioning failed (will self-heal at next restart):', identityErr.message);
        }

        // Send welcome emails only for successfully created accounts - non-fatal
        const emailsToSend = credentials.filter(c => insertedEmails.has(c.email.toLowerCase()));
        if (emailsToSend.length > 0) {
          const schoolName  = school?.name  || 'Your School';
          const schoolEmail = school?.systemEmail || school?.email || '';

          /* The batch is AWAITED, bounded by a timeout, and its counts are
             reported. An account without its welcome email is an account
             the teacher cannot log in with, so the operator has to be
             told - and the answer is not "it was queued". The queue
             counts a refused send as a failure (utils/email-queue.js),
             which is what makes this number meaningful: a school whose
             daily platform-sender allowance is exhausted gets a refusal
             for every account past the cap, and the import says so
             instead of reporting a clean success. */
          const summary = await Promise.race([
            enqueueBatch(emailsToSend.map(({ email, name, tempPassword, role }) => () =>
              emailUtil.sendWelcomeCredentials({ email, name, schoolName, schoolEmail, schoolId, tempPassword, role, slug: school?.slug })
            )).catch(e => {
              console.warn('[import/teachers] welcome email batch error:', e.message);
              return { sent: 0, failed: emailsToSend.length, total: emailsToSend.length };
            }),
            /* On the timeout the batch is STILL RUNNING. Reporting every
               email as "failed" would be a lie in the other direction:
               some of them may still be delivered. So the outcome is
               reported as UNKNOWN (sent: null, failed: null), and the
               operator is told the batch is still in flight. */
            new Promise(resolve => setTimeout(
              () => resolve({ sent: null, failed: null, total: emailsToSend.length, timedOut: true }),
              30_000,
            )),
          ]);
          results.welcomeEmails = summary;
          if (summary.timedOut) {
            console.warn(
              `[import/teachers] ${summary.total} welcome emails are still being sent - their delivery outcome is not known yet.`
              + ' Those accounts exist; check the school\'s SMTP failure list if the owner reports no sign-in email.'
            );
          } else if (summary.failed) {
            console.warn(
              `[import/teachers] ${summary.failed}/${summary.total} welcome emails were NOT delivered`
              + ' - those accounts exist but their owner has no sign-in email.'
            );
          }
        }
      }
    } catch (userErr) {
      results.usersCreated = 0;
      results.userAccountError = userErr.message;
      console.error('[import/teachers] user account creation failed (non-fatal):', userErr.message);
    }
  }

  return results;
}

/* ── Classes import handler ────────────────────────────────── */
async function _importClasses(rows, schoolId, userId) {
  const Classes  = tenantModel('classes', { schoolId });
  const existing = await Classes.find({ schoolId }).select('name').lean();
  const knownNames = new Set(existing.map(c => c.name.toLowerCase().trim()));

  const VALID_SECTION = new Set(['primary', 'secondary', 'alevel', 'kg']);

  const results  = { created: 0, skipped: 0, errors: [] };
  const toInsert = [];

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.name?.startsWith('#')) continue;

    if (!r.name?.trim()) {
      results.errors.push({ row, field: 'name', message: 'Class name is required' });
      results.skipped++; continue;
    }

    const sectionKey = r.sectionKey?.trim().toLowerCase();
    if (!sectionKey || !VALID_SECTION.has(sectionKey)) {
      results.errors.push({ row, field: 'sectionKey', message: `sectionKey must be one of: primary, secondary, alevel, kg. Got: '${r.sectionKey || ''}'` });
      results.skipped++; continue;
    }

    const nameKey = r.name.trim().toLowerCase();
    if (knownNames.has(nameKey)) {
      results.skipped++;
      continue; // silent skip for duplicates — expected behaviour
    }
    knownNames.add(nameKey); // prevent within-batch duplicates

    const capacity = r.capacity ? parseInt(r.capacity, 10) : undefined;
    if (r.capacity && (isNaN(capacity) || capacity < 1)) {
      results.errors.push({ row, field: 'capacity', message: `Capacity must be a positive number. Got: '${r.capacity}'` });
      results.skipped++; continue;
    }

    toInsert.push({
      id:         uuidv4(),
      schoolId,
      name:       r.name.trim(),
      sectionKey,
      year:       r.year?.trim() || undefined,
      capacity:   capacity || undefined,
      status:     'active',
      createdBy:  userId,
      updatedBy:  userId,
    });
  }

  if (toInsert.length > 0) {
    try {
      await Classes.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        const failed = err.writeErrors.length;
        results.created = toInsert.length - failed;
        err.writeErrors.forEach(we => {
          results.errors.push({ row: we.index + 1, message: we.errmsg || 'Duplicate or invalid record' });
          results.skipped++;
        });
      } else throw err;
    }
  }

  return results;
}

/* ── Inventory items import handler (2026-09) ────────────────
   Mirrors _importClasses' shape closely — categoryName is the one
   lookup (categoryId, matching how className→classId works for
   students/timetable), everything else is a plain optional field
   straight onto the item, same as ItemSchema itself. ──────────── */
async function _importInventoryItems(rows, schoolId, userId) {
  const Items      = tenantModel('inventory_items', { schoolId });
  const Categories = tenantModel('inventory_categories', { schoolId });

  const [existingItems, categoryDocs] = await Promise.all([
    Items.find({ schoolId }).select('itemCode').lean(),
    Categories.find({ schoolId }).select('id _id name').lean(),
  ]);
  const knownCodes = new Set(existingItems.map(i => i.itemCode?.toLowerCase().trim()).filter(Boolean));
  const categoryMap = {};
  for (const c of categoryDocs) categoryMap[c.name.toLowerCase().trim()] = { id: c.id || c._id?.toString(), name: c.name };

  const results  = { created: 0, skipped: 0, errors: [] };
  const toInsert = [];

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.itemCode?.startsWith('#')) continue;

    if (!r.itemCode?.trim()) { results.errors.push({ row, field: 'itemCode', message: 'itemCode is required' }); results.skipped++; continue; }
    if (!r.name?.trim())     { results.errors.push({ row, field: 'name',     message: 'name is required' });     results.skipped++; continue; }
    if (!r.categoryName?.trim()) { results.errors.push({ row, field: 'categoryName', message: 'categoryName is required' }); results.skipped++; continue; }

    const codeKey = r.itemCode.trim().toLowerCase();
    if (knownCodes.has(codeKey)) {
      results.skipped++; continue; // silent skip for duplicates — same convention as _importClasses
    }
    knownCodes.add(codeKey); // prevent within-batch duplicates

    const category = categoryMap[r.categoryName.trim().toLowerCase()];
    if (!category) { results.errors.push({ row, field: 'categoryName', message: `Category '${r.categoryName}' not found. Create it first in Inventory -> Categories, then re-import.` }); results.skipped++; continue; }

    let quantity;
    if (r.quantity?.trim()) {
      quantity = parseInt(r.quantity, 10);
      if (isNaN(quantity) || quantity < 0) { results.errors.push({ row, field: 'quantity', message: `quantity must be a non-negative whole number. Got: '${r.quantity}'` }); results.skipped++; continue; }
    }

    let purchaseValue;
    if (r.purchaseValue?.trim()) {
      purchaseValue = Number(r.purchaseValue);
      if (isNaN(purchaseValue) || purchaseValue < 0) { results.errors.push({ row, field: 'purchaseValue', message: `purchaseValue must be a non-negative number. Got: '${r.purchaseValue}'` }); results.skipped++; continue; }
    }

    const origin = r.origin?.trim().toLowerCase();
    if (origin && !PURCHASE_ORIGINS.includes(origin)) {
      results.errors.push({ row, field: 'origin', message: `origin must be one of: ${PURCHASE_ORIGINS.join(', ')}. Got: '${r.origin}'` });
      results.skipped++; continue;
    }

    toInsert.push({
      id:            uuidv4(),
      schoolId,
      itemCode:      r.itemCode.trim(),
      name:          r.name.trim(),
      categoryId:    category.id,
      categoryName:  category.name,
      quantity:      quantity ?? 0,
      unit:          r.unit?.trim() || 'pcs',
      location:      r.location?.trim() || undefined,
      status:        r.status?.trim() || 'active',
      purchaseDate:  r.purchaseDate?.trim() || undefined,
      origin:        origin || undefined,
      supplier:      r.supplier?.trim() || undefined,
      purchaseValue: purchaseValue,
      createdBy:     userId,
      updatedBy:     userId,
    });
  }

  if (toInsert.length > 0) {
    try {
      await Items.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        const failed = err.writeErrors.length;
        results.created = toInsert.length - failed;
        err.writeErrors.forEach(we => {
          results.errors.push({ row: we.index + 1, message: we.errmsg || 'Duplicate or invalid record' });
          results.skipped++;
        });
      } else throw err;
    }
  }

  return results;
}

/* ── Library books import handler (2026-09) ──────────────────
   No lookup — category is free text on a book (see BookSchema's own
   comment), and there is deliberately no duplicate-title check: two
   schools may legitimately catalogue multiple distinct copies of the
   same title, or the same title from a different publisher/year. ── */
async function _importLibraryBooks(rows, schoolId, userId) {
  const Books = tenantModel('library_books', { schoolId });

  const results  = { created: 0, skipped: 0, errors: [] };
  const toInsert = [];

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.title?.startsWith('#')) continue;
    if (!r.title?.trim()) { results.errors.push({ row, field: 'title', message: 'title is required' }); results.skipped++; continue; }

    let publishYear;
    if (r.publishYear?.trim()) {
      publishYear = parseInt(r.publishYear, 10);
      if (isNaN(publishYear) || publishYear < 1000 || publishYear > new Date().getFullYear() + 1) {
        results.errors.push({ row, field: 'publishYear', message: `publishYear must be a valid 4-digit year. Got: '${r.publishYear}'` });
        results.skipped++; continue;
      }
    }

    let copies = 1;
    if (r.copies?.trim()) {
      copies = parseInt(r.copies, 10);
      if (isNaN(copies) || copies < 1) { results.errors.push({ row, field: 'copies', message: `copies must be a positive whole number. Got: '${r.copies}'` }); results.skipped++; continue; }
    }

    let purchaseValue;
    if (r.purchaseValue?.trim()) {
      purchaseValue = Number(r.purchaseValue);
      if (isNaN(purchaseValue) || purchaseValue < 0) { results.errors.push({ row, field: 'purchaseValue', message: `purchaseValue must be a non-negative number. Got: '${r.purchaseValue}'` }); results.skipped++; continue; }
    }

    const origin = r.origin?.trim().toLowerCase();
    if (origin && !PURCHASE_ORIGINS.includes(origin)) {
      results.errors.push({ row, field: 'origin', message: `origin must be one of: ${PURCHASE_ORIGINS.join(', ')}. Got: '${r.origin}'` });
      results.skipped++; continue;
    }

    toInsert.push({
      id:            uuidv4(),
      schoolId,
      title:         r.title.trim(),
      author:        r.author?.trim() || undefined,
      isbn:          r.isbn?.trim() || undefined,
      category:      r.category?.trim() || 'General',
      publisher:     r.publisher?.trim() || undefined,
      publishYear:   publishYear,
      copies,
      available:     copies, // all copies available on creation — same as POST /books
      location:      r.location?.trim() || undefined,
      purchaseDate:  r.purchaseDate?.trim() || undefined,
      origin:        origin || undefined,
      supplier:      r.supplier?.trim() || undefined,
      purchaseValue: purchaseValue,
      createdBy:     userId,
      createdAt:     new Date().toISOString(),
      updatedAt:     new Date().toISOString(),
    });
  }

  if (toInsert.length > 0) {
    try {
      await Books.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        const failed = err.writeErrors.length;
        results.created = toInsert.length - failed;
        err.writeErrors.forEach(we => {
          results.errors.push({ row: we.index + 1, message: we.errmsg || 'Invalid record' });
          results.skipped++;
        });
      } else throw err;
    }
  }

  return results;
}

/* ── Timetable import handler ──────────────────────────────── */
async function _importTimetable(rows, schoolId, userId) {
  const [classMap, teacherMap, streamMap] = await Promise.all([
    _buildClassMap(schoolId),
    _buildTeacherMap(schoolId),
    _buildStreamMap(schoolId),
  ]);

  // Same current-period resolution _importStudents already does for
  // enrollmentAcademicYearId/enrollmentTermId, for the identical reason:
  // the bulk-import path bypasses POST /timetable entirely (writes docs
  // directly), so without this every imported slot silently ended up
  // missing the academicYearId/termId every other slot in the system has
  // had since the Academic Year & Term Dependency Map fix (commit
  // e99ec43) — meaning imported slots weren't correctly year-scoped for
  // conflict detection or archival locking. Resolved once for the whole
  // batch, not per row; a school with no academic years configured yet,
  // or whose current year happens to be archived, just gets nulls rather
  // than blocking the whole import.
  const currentPeriod = await resolveAcademicPeriod(schoolId, { schoolId }, {});

  // Each class runs its own bell schedule. A lesson's start and end come from the schedule of its class,
  // so the imported times are the times the class actually runs at. Resolved once per class.
  const scheduleByClass = new Map();
  async function scheduleFor(classEntry) {
    if (!scheduleByClass.has(classEntry.id)) {
      scheduleByClass.set(classEntry.id, await resolveBellSchedule(schoolId, classEntry.sectionKey || 'all', classEntry.id));
    }
    return scheduleByClass.get(classEntry.id);
  }

  const Timetable  = tenantModel('timetable', { schoolId });
  const curriculum = await loadCurriculum({ schoolId }, schoolId, Object.values(classMap).map(c => c.id));
  // Lessons go only on the school's working days (Timetable → Days; default Monday–Friday).
  const { workingDays } = await getTimetableSettings(schoolId);
  const VALID_DAYS = new Set(workingDays);
  const VALID_TYPE = new Set(['lesson', 'assembly', 'registration', 'free']);

  const results = { created: 0, skipped: 0, errors: [] };
  let upserted  = 0;
  let inserted  = 0;
  const waiting   = [];          // rows naming sharedWith whose other class had no matching lesson yet
  const leftShared = new Set();  // shared lessons a row left; one left with a single class is tidied

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.className?.startsWith('#')) continue;

    // Required fields
    if (!r.className?.trim()) { results.errors.push({ row, field: 'className', message: 'className is required' }); results.skipped++; continue; }
    if (!r.day?.trim())       { results.errors.push({ row, field: 'day',       message: 'day is required' });       results.skipped++; continue; }
    if (!r.period?.trim())    { results.errors.push({ row, field: 'period',    message: 'period is required' });    results.skipped++; continue; }

    const day = r.day.trim().toLowerCase();
    if (!VALID_DAYS.has(day)) {
      results.errors.push({ row, field: 'day', message: `day must be one of the school's working days (${workingDays.join(', ')}). Got: '${r.day}'` });
      results.skipped++; continue;
    }

    const period = String(parseInt(r.period, 10));
    if (isNaN(Number(period)) || Number(period) < 1) {
      results.errors.push({ row, field: 'period', message: `period must be a positive integer. Got: '${r.period}'` });
      results.skipped++; continue;
    }

    const classEntry = classMap[r.className.trim().toLowerCase()];
    const classId    = classEntry?.id;
    if (!classId) {
      results.errors.push({ row, field: 'className', message: `Class '${r.className}' not found. Create it first in Classes, then re-import.` });
      results.skipped++; continue;
    }

    // The period must be a lesson period in this class's bell schedule. Without one, the lesson would have no time.
    const schedule = await scheduleFor(classEntry);
    const slotTime = schedule.periods.find(pp => String(pp.p) === period && !pp.isBreak);
    if (!slotTime) {
      results.errors.push({ row, field: 'period', message: `Period ${period} is not a lesson period in ${classEntry.name}'s bell schedule ("${schedule.name ?? schedule.section}"). Use one of its periods, or add this period to the schedule first.` });
      results.skipped++; continue;
    }

    // Resolve stream name → FK, optional — same {classId}::{name} convention
    // _importStudents already uses. Deliberately part of the upsert FILTER
    // below (not just $set): without it, importing 7i's Monday P1 and then
    // 7ii's Monday P1 as two separate CSV rows for the same class/day/
    // period would upsert onto the SAME document — the second row silently
    // overwriting the first's teacher/subject/room instead of creating a
    // second, stream-specific slot (exactly the multi-stream case this
    // module's stream-scoping work exists to support — see teaching-
    // assignments.js).
    // "A + B" = streams taught together (v5.270.0) → streamIds; one name → streamId.
    let streamId = null;
    let streamIds = null;
    if (r.streamName?.trim()) {
      const names = r.streamName.split('+').map(x => x.trim()).filter(Boolean);
      const ids = [];
      let bad = null;
      for (const nm of names) {
        const entry = streamMap[`${classId}::${nm.toLowerCase()}`];
        if (!entry) { bad = nm; break; }
        ids.push(entry.id);
      }
      if (bad) {
        results.errors.push({ row, field: 'streamName', message: `Stream '${bad}' not found in class '${r.className}'. Create it first, then re-import.` });
        results.skipped++; continue;
      }
      const uniq = [...new Set(ids)].sort();
      if (uniq.length === 1) streamId = uniq[0];
      else streamIds = uniq;
    }

    const type = r.type?.trim().toLowerCase() || 'lesson';
    if (!VALID_TYPE.has(type)) {
      results.errors.push({ row, field: 'type', message: `type must be: lesson, assembly, registration, or free. Got: '${r.type}'` });
      results.skipped++; continue;
    }

    // Resolve teacher name → FK (best-effort; not required). userId ??
    // id ?? _id — same fallback chain AddSlotSlideOver/teaching-
    // assignments.js/TimetablePage.jsx's own teacherKey() all use; this one
    // used to skip straight from userId to the raw Mongo _id, so a teacher
    // with no linked login account imported here got a teacherId matching
    // NONE of those forms — invisible to Teacher View, Cover/Subs, and
    // Emergency Online Mode's meeting-link lookup despite the row importing
    // "successfully" with the right name displayed.
    let teacherId   = undefined;
    let teacherName = r.teacherName?.trim() || undefined;
    if (teacherName) {
      const match = teacherMap[teacherName.toLowerCase()];
      if (match) {
        teacherId   = match.teacherId;
        teacherName = match.teacherName;
      }
      // If no match — keep the raw name string so data is not silently lost
    }

    // Co-teachers (v5.270.0): "alsoTeaching" names, separated by ";" or ",".
    // They are clash-checked like the main teacher, so each must be a real
    // teacher — an unknown name skips the row with the reason.
    let coTeacherIds = [];
    let coTeacherNames = [];
    if (r.alsoTeaching?.trim()) {
      const names = r.alsoTeaching.split(/[;,]/).map(x => x.trim()).filter(Boolean);
      const unknown = names.filter(nm => !teacherMap[nm.toLowerCase()]?.teacherId);
      if (unknown.length) {
        results.errors.push({ row, field: 'alsoTeaching', message: `Teacher '${unknown[0]}' (alsoTeaching) not found. Check the name, then re-import.` });
        results.skipped++; continue;
      }
      for (const nm of names) {
        const m = teacherMap[nm.toLowerCase()];
        if (m.teacherId === teacherId || coTeacherIds.includes(m.teacherId)) continue;
        coTeacherIds.push(m.teacherId);
        coTeacherNames.push(m.teacherName);
      }
    }

    // One lesson for several classes (v5.321.0): "sharedWith" names the other classes.
    const partnerClassIds = [];
    if (r.sharedWith?.trim()) {
      const names = r.sharedWith.split(';').map(x => x.trim()).filter(Boolean);
      const unknown = names.find(nm => !classMap[nm.toLowerCase()]);
      if (unknown) {
        results.errors.push({ row, field: 'sharedWith', message: `Class '${unknown}' (sharedWith) not found. Check the name, then re-import.` });
        results.skipped++; continue;
      }
      for (const nm of names) { const id = classMap[nm.toLowerCase()].id; if (id !== classId && !partnerClassIds.includes(id)) partnerClassIds.push(id); }
      if (partnerClassIds.length + 1 > MAX_CLASSES) {
        results.errors.push({ row, field: 'sharedWith', message: `A lesson can be shared by at most ${MAX_CLASSES} classes.` });
        results.skipped++; continue;
      }
    }

    try {
      // The cell a row writes to: this class/day/period and this audience
      // (whole class, one stream, or exactly these streams together).
      const filter = {
        schoolId, classId, day, period,
        streamId:       streamId || null,
        academicYearId: currentPeriod.academicYearId || null,
        ...(streamIds
          ? { streamIds }
          : { $or: [{ streamIds: { $exists: false } }, { streamIds: null }, { streamIds: { $size: 0 } }] }),
      };

      // A row updates the lesson already in this cell, if any. A locked lesson is never
      // overwritten, and the row must pass the same clash checks as adding a lesson by hand
      // (v5.265.0 — before, an import could put a teacher or room in two places at once).
      const existing = await Timetable.findOne(filter).select('id locked subject teacherId coTeacherIds room sharedLessonId').lean();
      if (existing?.locked) {
        results.errors.push({ row, message: `${classEntry.name} ${day} period ${period} is locked. Unlock it in the Timetable first.` });
        results.skipped++; continue;
      }
      // Only a subject the class takes (v5.326.0). A lesson already there with this subject may still be updated.
      const lesson = { classId, subject: r.subject?.trim() };
      if (String(existing?.subject || '').trim().toLowerCase() !== String(lesson.subject || '').toLowerCase() && !(await curriculum.allows(lesson))) {
        results.errors.push({ row, field: 'subject', message: curriculum.refusal(lesson) });
        results.skipped++; continue;
      }
      // The same lesson in another class: same time, subject, teachers and room.
      const same = l => String(l.subject || '').trim().toLowerCase() === String(r.subject || '').trim().toLowerCase()
        && String(l.teacherId || '') === String(teacherId || '')
        && [...(l.coTeacherIds || [])].map(String).sort().join() === [...coTeacherIds].map(String).sort().join()
        && String(l.room || '').trim().toLowerCase() === String(r.room || '').trim().toLowerCase();
      let partners = [];
      if (partnerClassIds.length) {
        partners = (await Timetable.find({
          schoolId, isActive: true, classId: { $in: partnerClassIds }, day,
          startTime: slotTime.start, endTime: slotTime.end, academicYearId: currentPeriod.academicYearId || null,
        }).lean()).filter(same);
      } else if (existing?.sharedLessonId) {
        // The file doesn't say it is shared (an older file, or no sharedWith column). Unchanged: it stays
        // shared. Changed: refuse, rather than guess whether the other classes change too.
        if (!same(existing)) {
          results.errors.push({ row, field: 'sharedWith', message: `${classEntry.name} ${day} period ${period} is shared with another class. Change it in the Timetable, or name the other classes in sharedWith.` });
          results.skipped++; continue;
        }
        partners = (await Timetable.find({ schoolId, isActive: true, sharedLessonId: existing.sharedLessonId }).lean())
          .filter(l => l.classId !== classId);
      }
      const sharedLessonId = partners.length ? (partners.find(l => l.sharedLessonId)?.sharedLessonId || existing?.sharedLessonId || uuidv4()) : null;
      partners = partners.filter(l => !l.sharedLessonId || l.sharedLessonId === sharedLessonId);
      const ownId = existing ? (existing.id || String(existing._id)) : null;

      const clash = await checkTimetableConflicts(schoolId, {
        classId, streamId: streamId || undefined, streamIds: streamIds || undefined, day, period,
        teacherId, coTeacherIds, room: r.room?.trim() || undefined,
        startTime: slotTime.start, endTime: slotTime.end,
        academicYearId: currentPeriod.academicYearId || null,
      }, partners.length ? [ownId, ...partners.map(l => l.id || String(l._id))].filter(Boolean) : ownId);
      if (clash) {
        results.errors.push({ row, message: clash });
        results.skipped++; continue;
      }
      const update = {
        $set: {
          subject:        r.subject?.trim() || undefined,
          teacherId:      teacherId   || undefined,
          teacherName:    teacherName || undefined,
          coTeacherIds,
          coTeacherNames,
          room:           r.room?.trim() || undefined,
          type,
          streamId:       streamId || null,
          streamIds:      streamIds || [],
          academicYearId: currentPeriod.academicYearId || undefined,
          termId:         currentPeriod.termId         || undefined,
          isActive:       true,
          updatedBy:      userId,
          startTime:      slotTime.start,
          endTime:        slotTime.end,
          bellScheduleId: schedule.id ?? null,
          scheduleStale:  false,
          sharedLessonId,
          ...(partners.some(l => l.locked) ? { locked: true } : {}),   // a lock is for the whole shared lesson
        },
        $setOnInsert: {
          id:        uuidv4(),
          createdBy: userId,
        },
      };
      const result = await Timetable.findOneAndUpdate(filter, update, {
        upsert: true,
        new:    true,
        rawResult: true,
      });
      const unlinked = partners.filter(l => !l.sharedLessonId).map(l => l._id);
      if (unlinked.length) await Timetable.updateMany({ schoolId, _id: { $in: unlinked } }, { $set: { sharedLessonId } });
      if (existing?.sharedLessonId && existing.sharedLessonId !== sharedLessonId) leftShared.add(existing.sharedLessonId);
      if (partnerClassIds.length) waiting.push({ row, classId, day, slotTime, partnerClassIds, name: classEntry.name });
      if (result.lastErrorObject?.updatedExisting) {
        upserted++;
      } else {
        inserted++;
      }
    } catch (err) {
      results.errors.push({ row, message: err.message || 'Failed to upsert slot' });
      results.skipped++;
    }
  }

  // Say so when a class named in sharedWith never got a matching lesson, so nothing looks shared that isn't.
  const nameOfClass = Object.fromEntries(Object.values(classMap).map(c => [c.id, c.name]));
  for (const w of waiting) {
    const at = { schoolId, isActive: true, day: w.day, startTime: w.slotTime.start, endTime: w.slotTime.end, academicYearId: currentPeriod.academicYearId || null };
    const mine = await Timetable.findOne({ ...at, classId: w.classId, sharedLessonId: { $ne: null } }).select('sharedLessonId').lean();
    const joined = mine ? (await Timetable.find({ ...at, sharedLessonId: mine.sharedLessonId }).select('classId').lean()).map(l => l.classId) : [];
    const absent = w.partnerClassIds.filter(id => !joined.includes(id)).map(id => nameOfClass[id] || id);
    if (absent.length) {
      results.errors.push({ row: w.row, field: 'sharedWith', message: `${w.name}'s lesson was imported, but not as shared with ${absent.join(', ')}: that class has no lesson at ${w.slotTime.start}–${w.slotTime.end} with the same subject, teacher and room.` });
    }
  }
  if (leftShared.size) await tidyShared({ schoolId }, schoolId, [...leftShared]);

  results.created = inserted + upserted; // total written (both new and updated)
  // Imported lessons are draft changes: the timetabler must publish them before anyone sees them.
  if (inserted + upserted > 0) await markTimetableChanged(schoolId);
  return { ...results, inserted, updated: upserted };
}

/* ── Finance import handler ────────────────────────────────── */
async function _importFinance(rows, schoolId, userId, req) {
  const Students = tenantModel('students', { schoolId });
  const Invoices = tenantModel('invoices', { schoolId });
  const Payments = tenantModel('payments', { schoolId });

  // Build admission number → studentId map
  const studentDocs = await Students.find({ schoolId }).select('id admissionNumber firstName lastName').lean();
  const studentMap  = {};
  for (const s of studentDocs) {
    if (s.admissionNumber) {
      studentMap[s.admissionNumber.trim().toLowerCase()] = {
        studentId:   s.id,
        studentName: `${s.firstName} ${s.lastName}`.trim(),
      };
    }
  }

  const results   = { created: 0, skipped: 0, errors: [], paymentsCreated: 0 };
  const validRows = [];

  for (let i = 0; i < rows.length; i++) {
    const r   = rows[i];
    const row = i + 1;

    if (r.admissionNumber?.startsWith('#')) continue;

    if (!r.admissionNumber?.trim()) { results.errors.push({ row, field: 'admissionNumber', message: 'admissionNumber is required' }); results.skipped++; continue; }
    if (!r.title?.trim())           { results.errors.push({ row, field: 'title',           message: 'title is required' });           results.skipped++; continue; }
    if (!r.description?.trim())     { results.errors.push({ row, field: 'description',     message: 'description is required' });     results.skipped++; continue; }
    if (!r.amount?.trim())          { results.errors.push({ row, field: 'amount',           message: 'amount is required' });          results.skipped++; continue; }

    const amount = parseFloat(r.amount);
    if (isNaN(amount) || amount < 0) {
      results.errors.push({ row, field: 'amount', message: `amount must be a positive number. Got: '${r.amount}'` });
      results.skipped++; continue;
    }

    // amountPaid is optional — default 0
    let paidAmount = 0;
    if (r.amountPaid?.trim()) {
      paidAmount = parseFloat(r.amountPaid);
      if (isNaN(paidAmount) || paidAmount < 0) {
        results.errors.push({ row, field: 'amountPaid', message: `amountPaid must be a non-negative number. Got: '${r.amountPaid}'` });
        results.skipped++; continue;
      }
      if (paidAmount > amount) {
        results.errors.push({ row, field: 'amountPaid', message: `amountPaid (${paidAmount}) cannot exceed amount (${amount})` });
        results.skipped++; continue;
      }
    }

    const student = studentMap[r.admissionNumber.trim().toLowerCase()];
    if (!student) {
      results.errors.push({ row, field: 'admissionNumber', message: `Student '${r.admissionNumber}' not found in this school` });
      results.skipped++; continue;
    }

    validRows.push({ r, row, unitPrice: _round(amount), paidAmount: _round(paidAmount), student });
  }

  // Reserve all invoice numbers in one atomic DB call, skipping any this
  // school already holds — imported historical balances never advanced the
  // counter, so it can be pointing at a number a real invoice is using.
  const knownInvNos = new Set((await Invoices.find({ schoolId }).select('invoiceNumber').lean())
    .map(i => i.invoiceNumber?.trim()).filter(Boolean));
  const invoiceNumbers = validRows.length > 0
    ? await reserveFreeInvoiceNumbers(schoolId, validRows.length,
        n => knownInvNos.has(n))
    : [];

  // Cross-module import audit (2026-08) — same two deliberate differences
  // as the Students importer's opening-fee invoices (see that block's
  // comment for the full reasoning): no academicYearId/termId is
  // resolved/stamped (this is migration data — no safe "current period"
  // default exists), and no _notifyInvoiceCreated call (a real-time "new
  // invoice" ping for a backdated historical balance would confuse, not
  // inform). Decided, not defaulted.
  const toInsert = validRows.map(({ r, unitPrice, paidAmount, student }, idx) => {
    const balance   = _round(unitPrice - paidAmount);
    const invStatus = balance <= 0 ? 'paid' : paidAmount > 0 ? 'partial' : 'unpaid';
    return {
      id:            uuidv4(),
      schoolId,
      invoiceNumber: invoiceNumbers[idx],
      studentId:     student.studentId,
      studentName:   student.studentName,
      title:         r.title.trim(),
      lineItems: [{
        description: r.description.trim(),
        quantity:    1,
        unitPrice,
        total:       unitPrice,
      }],
      subtotal:    unitPrice,
      discount:    0,
      tax:         0,
      total:       unitPrice,
      amountPaid:  paidAmount,
      balance,
      status:      invStatus,
      dueDate:     r.dueDate?.trim() || undefined,
      createdBy:   userId,
      updatedBy:   userId,
    };
  });

  const failedInvoiceIndices = new Set();

  if (toInsert.length > 0) {
    try {
      await Invoices.insertMany(toInsert, { ordered: false });
      results.created = toInsert.length;
    } catch (err) {
      if (err.writeErrors) {
        err.writeErrors.forEach(we => {
          failedInvoiceIndices.add(we.index);
          results.errors.push({ row: validRows[we.index]?.row ?? we.index + 1, message: we.errmsg || 'Failed to create invoice' });
          results.skipped++;
        });
        results.created = toInsert.length - failedInvoiceIndices.size;
      } else throw err;
    }
  }

  // Create payment records for invoices with amountPaid > 0
  const now          = new Date().toISOString();
  const paymentDocs  = toInsert
    .map((inv, idx) => ({ inv, idx }))
    .filter(({ idx, inv }) => !failedInvoiceIndices.has(idx) && inv.amountPaid > 0)
    .map(({ inv }) => ({
      id:          uuidv4(),
      schoolId,
      invoiceId:   inv.id,
      studentId:   inv.studentId,
      studentName: inv.studentName,
      amount:      inv.amountPaid,
      method:      'other',
      reference:   OPENING_REFERENCE,
      openingBalance: true, // money from before Msingi, not today's collection
      notes:       'Pre-import payment recorded via finance import',
      paidAt:      now,
      createdBy:   userId,
    }));

  if (paymentDocs.length > 0) {
    try {
      await Payments.insertMany(paymentDocs, { ordered: false });
      results.paymentsCreated = paymentDocs.length;
    } catch (payErr) {
      if (payErr.writeErrors) {
        results.paymentsCreated = paymentDocs.length - payErr.writeErrors.length;
      }
      // Non-fatal: invoice balances are still correct; log but don't fail the request
      console.error('[import/finance] Some opening balance payment records failed:', payErr.message);
    }
  }

  // Cross-module import audit (2026-08): finance.js's own POST /invoices
  // and POST /fee-structures/:id/generate both log every invoice-creating
  // action — this path created real invoice/payment documents with none
  // at all. One summary entry per import batch, matching the same choice
  // bulk_invoices_generated already made for the equivalent bulk case.
  if (results.created > 0 && req) {
    AuditService.log({
      action: 'finance.invoices_imported', actor: req.jwtUser, schoolId,
      target: { type: 'import', id: null, label: 'Finance import' },
      details: { invoicesCreated: results.created, paymentsCreated: results.paymentsCreated }, req,
    });
  }

  return results;
}

/* ── POST /api/import-export/:type ──────────────────────────── */
/* The row an import follows: an Import row, or the row whose right is to add such records. */
const IMPORT_ROW = {
  students: 'import', teachers: 'import', classes: 'import', timetable: 'import', finance: 'import',
  inventory: 'manage', library: 'manage',
};

router.post('/:type', authMiddleware, rawText, /* rbac: dynamic — checked via tpl.rbacRes inside handler */ async (req, res) => {
  const { type }              = req.params;
  const { schoolId, userId }  = req.jwtUser;
  const tpl                   = TEMPLATES[type];

  if (!tpl) return E.notFound(res, `Unsupported import type '${type}'. Valid types: ${Object.keys(TEMPLATES).join(', ')}`);

  /* Check plan */
  const planOk = await new Promise(resolve => {
    planGate(tpl.plan)(req, res, () => resolve(true));
  }).catch(() => false);
  if (!planOk) return; // planGate already sent the 403

  /* Check RBAC — the module's own Import row, where it has one (v5.355.0) */
  const rbacOk = await new Promise(resolve => {
    rbac(tpl.rbacRes, 'create', IMPORT_ROW[type])(req, res, () => resolve(true));
  }).catch(() => false);
  if (!rbacOk) return; // rbac already sent the 403

  /* Parse the incoming body */
  let rows = [];
  const ct = req.headers['content-type'] || '';

  if (ct.includes('text/csv')) {
    const { rows: parsed, error } = parseCSV(req.body);
    if (error) return E.badRequest(res, error);
    rows = parsed;
  } else {
    // JSON: accept { rows: [...] } or raw array
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    rows = Array.isArray(body) ? body : (body?.rows || body?.data || []);
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return E.badRequest(res, 'No data rows found. Upload a CSV or send { "rows": [...] }');
  }
  if (rows.length > 500) {
    return E.badRequest(res, 'Maximum 500 rows per import. Split your file into smaller batches.');
  }

  try {
    let results;
    if (type === 'students')  results = await _importStudents(rows, schoolId, userId, req);
    if (type === 'teachers')  results = await _importTeachers(rows, schoolId, userId, req);
    if (type === 'classes')   results = await _importClasses(rows, schoolId, userId);
    if (type === 'timetable') results = await _importTimetable(rows, schoolId, userId);
    if (type === 'finance')   results = await _importFinance(rows, schoolId, userId, req);
    if (type === 'inventory') results = await _importInventoryItems(rows, schoolId, userId);
    if (type === 'library')   results = await _importLibraryBooks(rows, schoolId, userId);

    if (!results) return E.notFound(res, `No handler for type '${type}'`);

    const status = results.errors.length > 0 && results.created === 0 ? 422
      : results.errors.length > 0 ? 207  // partial success
      : 201;

    return res.status(status).json({
      // A batch where every row already existed (created: 0, but nothing
      // failed either) is still a success — not "0 records imported".
      success: results.created > 0 || (results.alreadyExists ?? 0) > 0,
      data: {
        created:  results.created,
        skipped:  results.skipped,
        total:    rows.length,
        errors:   results.errors,
        // timetable-specific: break down new vs updated
        ...(type === 'timetable' ? { inserted: results.inserted, updated: results.updated } : {}),
        // students: rows whose admission number already belonged to an
        // existing student — reported as their own outcome, not an error
        // (see _importStudents' own comment for the reasoning)
        ...(type === 'students' && results.alreadyExists ? { alreadyExists: results.alreadyExists } : {}),
        ...(type === 'students' && results.ratesSaved ? { ratesSaved: results.ratesSaved } : {}),
        // students: opening fee invoices created alongside new student records
        ...(type === 'students' && results.invoicesCreated ? { invoicesCreated: results.invoicesCreated } : {}),
        // finance: opening balance payment records created
        ...(type === 'finance' && results.paymentsCreated ? { paymentsCreated: results.paymentsCreated } : {}),
        // teachers: login accounts auto-created
        ...(type === 'teachers' && results.usersCreated != null ? { usersCreated: results.usersCreated } : {}),
        ...(type === 'teachers' && results.userAccountError ? { userAccountError: results.userAccountError } : {}),
        // teachers: how many welcome (sign-in credential) emails were
        // actually delivered. An account whose email was NOT delivered
        // exists but cannot be logged into, so the count is part of the
        // import's outcome, not a side detail.
        ...(type === 'teachers' && results.welcomeEmails ? { welcomeEmails: results.welcomeEmails } : {}),
      }
    });
  } catch (err) {
    console.error(`[import-export POST /${type}]`, err);
    return E.serverError(res);
  }
});

/* ─────────────────────────────────────────────────────────────
   GET /api/import-export/export/:type
   Export all records as a downloadable CSV
   ──────────────────────────────────────────────────────────── */
/* Module map for export rbac — export requires read permission on the
   entity's module by default. payroll checks the dedicated 'payroll_export'
   sub-permission (server/config/moduleRegistry.js's hr.payroll_export row)
   via rbac's subKey support, since exporting payroll figures is a materially
   more sensitive action than viewing them on-screen — a school may want HR
   staff to see payroll but not bulk-download it. Falls back to plain hr:read
   until a school explicitly narrows it via Settings → Roles & Permissions
   (rbac()'s subKey fallback rule), so this isn't blocked for everyone by
   default the way a standalone action string with no seeded grant would be. */
const EXPORT_MODULE = {
  // Each has its own Export row (v5.355.0).
  students:  { module: 'students',  action: 'read', subKey: 'export' },
  teachers:  { module: 'teachers',  action: 'read', subKey: 'export' },
  classes:   { module: 'classes',   action: 'read', subKey: 'export' },
  timetable: { module: 'timetable', action: 'read', subKey: 'export' },
  finance:   'finance',
  payroll:   { module: 'hr', action: 'read', subKey: 'payroll_export' },
  inventory: 'inventory',
  library:   'library',
};

router.get('/export/:type', authMiddleware, /* rbac: dynamic — checked via EXPORT_MODULE map inside handler */ async (req, res) => {
  const { type }     = req.params;
  const { schoolId } = req.jwtUser;

  /* Check RBAC — export requires read permission on the module (or the
     type's own explicit {module,action,subKey} override, e.g. payroll above) */
  const exportSpec = EXPORT_MODULE[type];
  if (exportSpec) {
    const { module: rbacModule, action: rbacAction, subKey: rbacSubKey } =
      typeof exportSpec === 'string' ? { module: exportSpec, action: 'read' } : exportSpec;
    const rbacOk = await new Promise(resolve => {
      rbac(rbacModule, rbacAction, rbacSubKey)(req, res, () => resolve(true));
    }).catch(() => false);
    if (!rbacOk) return;
  }

  try {
    let csv;

    if (type === 'students') {
      const { strParam } = require('../utils/response');
      const Students = tenantModel('students', tenantContext(req));
      const Classes  = tenantModel('classes', tenantContext(req));
      const Streams  = tenantModel('streams', tenantContext(req));

      // Build student filter from query params (mirrors students list route)
      const filter = { schoolId };

      const statusParam = strParam(req.query.status);
      if (statusParam && statusParam !== 'all') {
        filter.status = statusParam;
      } else if (!statusParam) {
        filter.status = stillHere();   // the same default as the Students page
      }

      const qClassId       = strParam(req.query.classId);
      const qStreamId      = strParam(req.query.streamId);
      const qSectionKey    = strParam(req.query.sectionKey);
      const qGender        = strParam(req.query.gender);
      const qEnrollYear    = strParam(req.query.enrollmentYear);

      if (qStreamId) filter.streamId = qStreamId;
      if (qGender)   filter.gender   = qGender;

      if (qSectionKey) {
        const sectionClassIds = await Classes
          .find({ schoolId, sectionKey: qSectionKey }).select('id').lean()
          .then(docs => docs.map(d => d.id).filter(Boolean));
        if (sectionClassIds.length === 0) {
          csv = toCSV([], []);
        } else if (qClassId) {
          filter.classId = sectionClassIds.includes(qClassId) ? qClassId : '__no_match__';
        } else {
          filter.classId = { $in: sectionClassIds };
        }
      } else if (qClassId) {
        filter.classId = qClassId;
      }

      if (qEnrollYear && /^\d{4}$/.test(qEnrollYear)) {
        filter.enrollmentDate = { $gte: `${qEnrollYear}-01-01`, $lte: `${qEnrollYear}-12-31` };
      }

      // Each word matched independently, ALL required (2026-09 fix — see
      // the identical bug/fix in students.js GET /): a single regex
      // built from "John Doe" could never match firstName ("John") or
      // lastName ("Doe") alone, so exporting a full-name search silently
      // exported nothing no matter how exactly the name was typed.
      if (req.query.search?.trim()) {
        const terms = req.query.search.trim().split(/\s+/)
          .map(t => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
        filter.$and = terms.map(rx => ({
          $or: [{ firstName: rx }, { lastName: rx }, { admissionNumber: rx }],
        }));
      }

      const [docs, classes, streams, school] = await Promise.all([
        Students.find(filter).sort({ lastName: 1, firstName: 1 }).lean(),
        Classes.find({ schoolId }).select('id name sectionKey').lean(),
        Streams.find({ schoolId }).select('id name').lean(),
        _model('schools').findOne({ id: schoolId }).select('houses').lean(),
      ]);

      const classById  = {};
      const sectionByClassId = {};
      for (const c of classes) {
        classById[c.id] = c.name;
        if (c.sectionKey) sectionByClassId[c.id] = c.sectionKey;
      }
      const streamById = {};
      for (const s of streams) streamById[s.id] = s.name;

      const headers = [
        'admissionNumber', 'firstName', 'lastName', 'middleName',
        'dateOfBirth', 'gender',
        'section', 'className', 'streamName', 'houseName',
        'allergies',
        'motherName', 'motherEmail', 'motherPhone', 'motherIdNumber',
        'fatherName', 'fatherEmail', 'fatherPhone', 'fatherIdNumber',
        'primaryContact', 'parentName', 'parentEmail', 'parentPhone',
        'emergencyContactName', 'emergencyContactPhone', 'emergencyContactRelation',
        'schoolEmail', 'address', 'enrollmentDate', 'status', 'medicalNotes', 'createdAt',
      ];

      // Same house lookup shape the import side already builds (houseMap
      // in _importStudents) — export needs the reverse direction, id -> name.
      const houseNameById = {};
      for (const h of (school?.houses ?? [])) {
        if (h?.id) houseNameById[h.id] = h.name;
        if (h?.name) houseNameById[h.name] = h.name; // legacy docs stored the name itself as the "id"
      }

      // Medical columns stay blank without Medical Centre → Student Medical Profile (v5.285.0).
      const seesMedical = await canMedical(req, 'profile', 'read');

      const rows = docs.map(d => ({
        admissionNumber: d.admissionNumber || '',
        firstName:       d.firstName || '',
        lastName:        d.lastName  || '',
        middleName:      d.middleName || '',
        dateOfBirth:     d.dateOfBirth || '',
        gender:          d.gender || '',
        section:         d.classId ? (sectionByClassId[d.classId] || '') : '',
        className:       d.classId ? (classById[d.classId] || '') : '',
        streamName:      d.streamId ? (streamById[d.streamId] || '') : '',
        houseName:       d.houseId ? (houseNameById[d.houseId] || '') : '',
        allergies:       (seesMedical && d.medical?.allergies) || '',
        motherName:      d.motherName || '',
        motherEmail:     d.motherEmail || '',
        motherPhone:     d.motherPhone || '',
        motherIdNumber:  d.motherIdNumber || '',
        fatherName:      d.fatherName || '',
        fatherEmail:     d.fatherEmail || '',
        fatherPhone:     d.fatherPhone || '',
        fatherIdNumber:  d.fatherIdNumber || '',
        primaryContact:  d.primaryContact || '',
        parentName:      d.parentName || '',
        parentEmail:     d.parentEmail || '',
        parentPhone:     d.parentPhone || '',
        emergencyContactName:     d.medical?.emergencyName     || '',
        emergencyContactPhone:    d.medical?.emergencyPhone    || '',
        emergencyContactRelation: d.medical?.emergencyRelation || '',
        schoolEmail:     d.schoolEmail || '',
        address:         d.address || '',
        enrollmentDate:  d.enrollmentDate || '',
        status:          d.status || '',
        medicalNotes:    (seesMedical && d.medicalNotes) || '',
        createdAt:       d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : '',
      }));

      // Build a descriptive filename when filters are active
      const parts = ['msingi', 'students'];
      if (qSectionKey)  parts.push(qSectionKey);
      if (qClassId && classById[qClassId]) parts.push(classById[qClassId].replace(/\s+/g, '_'));
      if (qStreamId && streamById[qStreamId]) parts.push(`stream_${streamById[qStreamId]}`);
      if (qGender)      parts.push(qGender);
      if (qEnrollYear)  parts.push(qEnrollYear);
      parts.push(_dateStamp());

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="${parts.join('_')}.csv"`);

    } else if (type === 'teachers') {
      const Teachers = tenantModel('teachers', tenantContext(req));
      const docs     = await Teachers.find({ schoolId }).sort({ lastName: 1, firstName: 1 }).lean();

      const headers = [
        'staffId', 'firstName', 'lastName', 'middleName',
        'email', 'phone', 'dateOfBirth', 'gender', 'title',
        'qualifications', 'joinDate', 'contractType', 'status', 'createdAt'
      ];

      const rows = docs.map(d => ({
        staffId:        d.staffId || '',
        firstName:      d.firstName || '',
        lastName:       d.lastName  || '',
        middleName:     d.middleName || '',
        email:          d.email || '',
        phone:          d.phone || '',
        dateOfBirth:    d.dateOfBirth || '',
        gender:         d.gender || '',
        title:          d.title || '',
        qualifications: d.qualifications || '',
        joinDate:       d.joinDate || '',
        contractType:   d.contractType || '',
        status:         d.status || '',
        createdAt:      d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : ''
      }));

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_teachers_${_dateStamp()}.csv"`);

    } else if (type === 'classes') {
      const Classes = tenantModel('classes', tenantContext(req));
      const docs    = await Classes.find({ schoolId }).sort({ name: 1 }).lean();

      // Was 'section'/'keyStage' — neither exists on a class document at
      // all (the real field is sectionKey; keyStage isn't a class field
      // anywhere in the schema, only a student one). Both columns were
      // permanently blank, and the exported header row didn't match what
      // the Classes import template/importer actually expects (sectionKey,
      // year), so an exported file could never be re-imported as-is.
      const headers = ['name', 'sectionKey', 'year', 'capacity', 'status', 'createdAt'];
      const rows    = docs.map(d => ({
        name:       d.name || '',
        sectionKey: d.sectionKey || '',
        year:       d.year || '',
        capacity:   d.capacity ?? '',
        status:     d.status || '',
        createdAt:  d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : ''
      }));

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_classes_${_dateStamp()}.csv"`);

    } else if (type === 'timetable') {
      const [slots, classes] = await Promise.all([
        tenantModel('timetable', tenantContext(req)).find({ schoolId, isActive: true }).sort({ classId: 1, day: 1, period: 1 }).lean(),
        tenantModel('classes', tenantContext(req)).find({ schoolId }).select('id name').lean()
      ]);

      const classById = {};
      for (const c of classes) { if (c.id) classById[c.id] = c.name; if (c._id) classById[String(c._id)] = c.name; }
      // Streams by id, so the file says which stream a lesson is for. Before
      // v5.270.0 the export had no stream column, so re-importing an exported
      // file turned every stream lesson into a whole-class lesson.
      const streamDocs = await tenantModel('streams', tenantContext(req)).find({ schoolId }).select('id name').lean();
      const streamById = Object.fromEntries(streamDocs.map(s => [s.id, s.name]));

      // Same columns the importer reads: streamName ("A + B" = streams taught
      // together) and alsoTeaching (co-teachers, separated by ";").
      const headers = ['className', 'streamName', 'day', 'period', 'subject', 'teacherName', 'alsoTeaching', 'room', 'type', 'sharedWith'];
      const rows    = slots.map(s => {
        const st = s.streamIds && s.streamIds.length ? s.streamIds : (s.streamId ? [s.streamId] : []);
        return {
          className:    s.classId ? (classById[s.classId] || s.classId) : '',
          streamName:   st.map(id => streamById[id] || id).join(' + '),
          day:          s.day || '',
          period:       s.period || '',
          subject:      s.subject || '',
          teacherName:  s.teacherName || '',
          alsoTeaching: (s.coTeacherNames || []).filter(Boolean).join('; '),
          room:         s.room || '',
          type:         s.type || 'lesson',
          // The other classes in the same lesson (v5.321.0).
          sharedWith:   s.sharedLessonId ? slots.filter(o => o !== s && sameSharedLesson(o, s)).map(o => classById[o.classId] || o.classId).join('; ') : '',
        };
      });

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_timetable_${_dateStamp()}.csv"`);

    } else if (type === 'finance') {
      const Invoices = tenantModel('invoices', tenantContext(req));
      const docs     = await Invoices.find({ schoolId }).sort({ createdAt: -1 }).lean();

      const headers = ['invoiceNumber', 'studentName', 'title', 'description', 'amount', 'total', 'amountPaid', 'balance', 'status', 'dueDate', 'createdAt'];
      const rows    = docs.map(d => {
        const firstLine = d.lineItems?.[0] || {};
        return {
          invoiceNumber: d.invoiceNumber || '',
          studentName:   d.studentName || '',
          title:         d.title || '',
          description:   firstLine.description || '',
          amount:        firstLine.unitPrice ?? '',
          total:         d.total ?? '',
          amountPaid:    d.amountPaid ?? '',
          balance:       d.balance ?? '',
          status:        d.status || '',
          dueDate:       d.dueDate || '',
          createdAt:     d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : '',
        };
      });

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_finance_${_dateStamp()}.csv"`);

    } else if (type === 'payroll') {
      const { strParam } = require('../utils/response');
      const Payroll = tenantModel('payroll', tenantContext(req));

      const filter = { schoolId };
      const period = strParam(req.query.period);
      if (period) filter.payPeriod = period;

      const docs = await Payroll.find(filter).sort({ payPeriod: -1, staffName: 1 }).lean();

      const headers = [
        'staffId', 'staffName', 'payPeriod', 'basicSalary', 'allowances',
        'deductions', 'paye', 'nssf', 'shif', 'housingLevy', 'totalDeductions',
        'grossSalary', 'netSalary', 'currency', 'status', 'updatedAt',
      ];
      const rows = docs.map(d => ({
        staffId:         d.staffId || '',
        staffName:       d.staffName || '',
        payPeriod:       d.payPeriod || '',
        basicSalary:     d.basicSalary ?? '',
        allowances:      d.allowances ?? '',
        deductions:      d.deductions ?? '',
        paye:            d.statutoryDeductions?.paye ?? '',
        nssf:            d.statutoryDeductions?.nssf ?? '',
        shif:            d.statutoryDeductions?.shif ?? '',
        housingLevy:     d.statutoryDeductions?.housingLevy ?? '',
        totalDeductions: d.totalDeductions ?? '',
        grossSalary:     d.grossSalary ?? '',
        netSalary:       d.netSalary ?? '',
        currency:        d.currency || '',
        status:          d.status || '',
        updatedAt:       d.updatedAt ? new Date(d.updatedAt).toISOString().slice(0, 10) : '',
      }));

      const parts = ['msingi', 'payroll'];
      if (period) parts.push(period);
      parts.push(_dateStamp());

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="${parts.join('_')}.csv"`);

    } else if (type === 'inventory') {
      const Items = tenantModel('inventory_items', tenantContext(req));
      const docs  = await Items.find({ schoolId }).sort({ name: 1 }).lean();

      const headers = [
        'itemCode', 'name', 'categoryName', 'quantity', 'unit', 'location', 'status',
        'purchaseDate', 'origin', 'supplier', 'purchaseValue', 'createdAt',
      ];
      const rows = docs.map(d => ({
        itemCode:      d.itemCode || '',
        name:          d.name || '',
        categoryName:  d.categoryName || '',
        quantity:      d.quantity ?? '',
        unit:          d.unit || '',
        location:      d.location || '',
        status:        d.status || '',
        purchaseDate:  d.purchaseDate || '',
        origin:        d.origin || '',
        supplier:      d.supplier || '',
        purchaseValue: d.purchaseValue ?? '',
        createdAt:     d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : '',
      }));

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_inventory_${_dateStamp()}.csv"`);

    } else if (type === 'library') {
      const Books = tenantModel('library_books', tenantContext(req));
      const docs  = await Books.find({ schoolId }).sort({ title: 1 }).lean();

      const headers = [
        'title', 'author', 'isbn', 'category', 'publisher', 'publishYear', 'copies', 'location',
        'purchaseDate', 'origin', 'supplier', 'purchaseValue', 'createdAt',
      ];
      const rows = docs.map(d => ({
        title:         d.title || '',
        author:        d.author || '',
        isbn:          d.isbn || '',
        category:      d.category || '',
        publisher:     d.publisher || '',
        publishYear:   d.publishYear ?? '',
        copies:        d.copies ?? '',
        location:      d.location || '',
        purchaseDate:  d.purchaseDate || '',
        origin:        d.origin || '',
        supplier:      d.supplier || '',
        purchaseValue: d.purchaseValue ?? '',
        createdAt:     d.createdAt ? new Date(d.createdAt).toISOString().slice(0, 10) : '',
      }));

      csv = toCSV(headers, rows);
      res.setHeader('Content-Disposition', `attachment; filename="msingi_library_${_dateStamp()}.csv"`);

    } else {
      return E.notFound(res, `Unsupported export type '${type}'. Valid types: students, teachers, classes, timetable, finance, payroll, inventory, library`);
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.send(csv);

  } catch (err) {
    console.error(`[import-export GET /export/${type}]`, err);
    return E.serverError(res);
  }
});

function _dateStamp() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, '');
}

module.exports = router;

// Exposed for tests only (server/__tests__/routes/timetable-clash-lock-days.test.js).
module.exports._importTimetable = _importTimetable;
