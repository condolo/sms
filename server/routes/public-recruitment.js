/* ============================================================
   Msingi — Public job application (no auth)

   /api/public/jobs/:schoolSlug/:token

   Backs the standalone `/careers/:schoolSlug/:token` page. A school
   creates a vacancy in HR → Recruitment and shares its public link;
   anyone with the link can read the vacancy and apply.

   Deliberately narrow:
   • one generic 404 for every reason a job is not available (unknown
     slug, bad token, closed vacancy, past closing date, inactive
     school) so neither schools nor vacancies can be enumerated;
   • the response never carries applications, counts, internal ids,
     publicToken or paths;
   • the applicant never sees their own shortlist result, only a
     reference number.

   Abuse control mirrors public-enquiry: per-IP limiter, honeypot,
   minimum fill time. Resume uploads (optional) accept PDF / DOC /
   DOCX, max 2 MB decoded, validated by declared type AND magic bytes;
   the filename extension must also match the declared type.
   ============================================================ */
'use strict';

const express   = require('express');
const crypto    = require('crypto');
const rateLimit = require('express-rate-limit');
const { z }     = require('zod');
const { v4: uuidv4 } = require('uuid');

const { _model }       = require('../utils/model');
const { tenantModel }  = require('../utils/tenant-model');
const { ok, created, E } = require('../utils/response');
const { isModuleEnabled } = require('../middleware/module-gate');
const { resolvePublicEnquiryConfig } = require('../utils/admission-requirements');
const { isDemoSchoolDoc } = require('../utils/demo');
const mailer = require('../utils/email');

const router = express.Router();

const SCHOOL_FIELDS =
  'id slug name shortName logoUrl faviconUrl primaryColor accentColor tagline city country timezone isActive status isDemo admissionConfig systemEmail';

const SLUG_RE  = /^[a-z0-9-]{1,80}$/;
const TOKEN_RE = /^[a-f0-9]{16,64}$/i;

const MAX_RESUME_BYTES = 2 * 1024 * 1024;
const RESUME_TYPES = {
  'application/pdf':                                                          'pdf',
  'application/msword':                                                       'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document':   'docx',
};

const PUBLIC_JOB_UNAVAILABLE = 'Job not available.';

const AnswersSchema = z.union([
  z.record(z.string(), z.boolean()),
  z.array(z.object({ requirementId: z.string().max(60), met: z.boolean() }))
    .superRefine((rows, ctx) => {
      const seen = new Set();
      rows.forEach((row, i) => {
        if (seen.has(row.requirementId)) {
          ctx.addIssue({ code: 'custom', message: 'Duplicate answer for a requirement.', path: [i, 'requirementId'] });
        }
        seen.add(row.requirementId);
      });
    }),
]);

const ResumeSchema = z.object({
  filename:   z.string().max(200).optional().default('resume'),
  mimeType:   z.string().max(120),
  dataBase64: z.string().min(1),
});

const ApplySchema = z.object({
  firstName:   z.string().trim().min(1, 'First name is required').max(80),
  lastName:    z.string().trim().min(1, 'Last name is required').max(80),
  email:       z.string().trim().max(200).email('Enter a valid email address')
    .transform(v => v.toLowerCase()),
  phone:       z.string().trim().min(7, 'Enter a valid phone number').max(30)
    .regex(/^[+()\d\s-]+$/, 'Enter a valid phone number'),
  coverLetter: z.string().max(3000).optional().default(''),
  answers:     AnswersSchema,
  resume:      ResumeSchema.optional().nullable(),
  /* Honeypot + minimum fill time, same contract as public-enquiry.
     startedAt is REQUIRED and the page echoes the server-issued openedAt
     from the GET response, so a bot that omits it or sends a made-up
     client clock is refused. This is bot friction, not tamper-proof: a
     script can still copy the server timestamp and wait. */
  website:     z.string().max(200).optional().default(''),
  startedAt:   z.number().int().positive(),
});

const submitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.PUBLIC_RECRUITMENT_RATE_MAX || 10),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip,
  message: {
    success: false,
    error: { code: 'RATE_LIMIT', message: 'Too many applications — please try again later.' },
  },
});

/* ── Helpers ───────────────────────────────────────────────── */
function _slug(value) {
  const slug = String(value || '').trim().toLowerCase();
  return SLUG_RE.test(slug) ? slug : null;
}
function _token(value) {
  const token = String(value || '').trim();
  return TOKEN_RE.test(token) ? token.toLowerCase() : null;
}

async function _school(slug) {
  const school = await _model('schools').findOne({ slug }).select(SCHOOL_FIELDS).lean();
  if (!school) return null;
  // Demo tenants and the shared demo template are never public, matching
  // /schools/:slug and /schools/:slug/careers (same generic 404 upstream).
  if (isDemoSchoolDoc(school)) return null;
  if (school.isActive === false) return null;
  if (school.status && school.status !== 'active') return null;
  return school;
}

/* Today's date in the school's own timezone, YYYY-MM-DD. A vacancy
   closes at the end of its closing date, wherever the school is. */
function _todayInTz(tz) {
  const fmt = (zone) => new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  try {
    return fmt(tz || 'Africa/Nairobi');
  } catch {
    return fmt('Africa/Nairobi');
  }
}

async function _openVacancy(slug, token) {
  if (!slug || !token) return null;
  const school = await _school(slug);
  if (!school) return null;
  // The public form belongs to the HR module: a school that switched HR off
  // should not expose careers pages either (same posture as public-enquiry
  // checking the admissions module).
  if (!(await isModuleEnabled(school.id, 'hr'))) return null;

  const vacancy = await tenantModel('job_vacancies', { schoolId: school.id })
    .findOne({ publicToken: token })
    .lean();
  if (!vacancy || vacancy.status !== 'open') return null;

  if (vacancy.closingDate) {
    const today = _todayInTz(school.timezone);
    if (vacancy.closingDate < today) return null;
  }
  return { school, vacancy };
}

function _publicRequirement(r) {
  return { id: r.id, label: r.label, mandatory: !!r.mandatory };
}

/* ── GET /:schoolSlug/:token ──────────────────────────────── */
router.get('/:schoolSlug/:token', async (req, res) => {
  try {
    const slug  = _slug(req.params.schoolSlug);
    const token = _token(req.params.token);
    const found = await _openVacancy(slug, token);
    if (!found) return E.notFound(res, PUBLIC_JOB_UNAVAILABLE);

    const { school, vacancy } = found;

    let departmentName = null;
    if (vacancy.departmentId) {
      const dept = await tenantModel('departments', { schoolId: school.id })
        .findOne({ id: vacancy.departmentId })
        .select('name')
        .lean();
      departmentName = dept?.name || null;
    }

    /* The Enquire button in the shared school-site nav only leads to a
       form that actually opens (enquiry opt-in AND admissions on). */
    const enquiryEnabled = resolvePublicEnquiryConfig(school.admissionConfig).enabled
      && (await isModuleEnabled(school.id, 'admissions'));

    return ok(res, {
      /* Server-issued form-open timestamp: the page echoes this back as
         startedAt. Bot friction, not tamper-proof — a bot that omits the
         field or sends a made-up client clock is refused; a script that
         copies this value can still wait out the minimum fill time. */
      openedAt: Date.now(),
      enquiryEnabled,
      job: {
        title:            vacancy.title,
        departmentName,
        staffType:        vacancy.staffType || null,
        contractType:     vacancy.contractType || null,
        location:         vacancy.location || null,
        positions:        vacancy.positions || 1,
        closingDate:      vacancy.closingDate || null,
        description:      vacancy.description || '',
        responsibilities: vacancy.responsibilities || '',
        requirements:     (vacancy.requirements || []).map(_publicRequirement),
      },
      school: {
        slug:         school.slug,
        name:         school.name || 'School',
        shortName:    school.shortName || school.name || 'School',
        logoUrl:      school.logoUrl || null,
        faviconUrl:   school.faviconUrl || null,
        primaryColor: school.primaryColor || '#4f46e5',
        accentColor:  school.accentColor || '#7c3aed',
        tagline:      school.tagline || null,
        city:         school.city || null,
        country:      school.country || null,
      },
    });
  } catch (err) {
    console.error('[public/jobs GET]', err);
    return E.serverError(res);
  }
});

/* ── Resume decoding / validation ─────────────────────────── */
function _decodeBase64Strict(value) {
  if (typeof value !== 'string') return null;
  const s = value.replace(/\s/g, '');
  if (!s || s.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  const buf = Buffer.from(s, 'base64');
  // Round-trip rejects non-canonical padding (e.g. "aaaa===" or junk that
  // Buffer.from would silently skip rather than reject).
  if (buf.toString('base64') !== s) return null;
  return buf;
}

function _magicMatches(kind, buf) {
  if (kind === 'pdf')  return buf.slice(0, 5).toString('latin1') === '%PDF-';
  if (kind === 'doc')  return buf.slice(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  if (kind === 'docx') return buf[0] === 0x50 && buf[1] === 0x4b; // PK
  return false;
}

function _safeFilename(name) {
  // Truncate by codepoints so the 120-char cap never splits an emoji.
  const base = String(name || 'resume')
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim();
  if (!base) return 'resume';
  const chars = Array.from(base);
  if (chars.length <= 120) return base;
  // Keep the extension when truncating so a stored resume still opens
  // (a 120-codepoint name keeps its trailing .pdf/.doc/.docx).
  const dot = base.lastIndexOf('.');
  const hasExt = dot > 0 && dot < base.length - 1;
  const rawExt = hasExt ? Array.from(base.slice(dot)) : [];
  const extChars = rawExt.length && rawExt.length <= 16 ? rawExt : [];
  const stemChars = Array.from(hasExt && extChars.length ? base.slice(0, dot) : base);
  const keepStem = Math.max(1, 120 - extChars.length);
  return stemChars.slice(0, keepStem).join('') + extChars.join('');
}

/* Lower-cased extension of the BASENAME (everything after the last .),
   or '' when the name has no extension. '../../evil/CV.PDF' and
   '  CV.PDF ' both yield 'pdf'; 'cv' and 'cv.' yield ''. */
function _fileExtension(name) {
  const base = String(name || '').split(/[\\/]/).pop().trim();
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/* Returns { error, status? } | { file: { filename, mimeType, size, data } } */
function _validateResume(resume) {
  const kind = RESUME_TYPES[resume.mimeType];
  if (!kind) return { error: 'Upload a PDF, Word (.doc) or (.docx) file.' };
  // A .exe name around PDF bytes is still refused: the extension must
  // match the declared type that the magic bytes also have to match.
  if (_fileExtension(resume.filename) !== kind) {
    return {
      status: 422,
      error: `The file name must end with .${kind} to match the uploaded file type.`,
    };
  }
  const buf = _decodeBase64Strict(resume.dataBase64);
  if (!buf) return { error: 'The uploaded file could not be read. Please choose it again.' };
  if (!buf.length) return { error: 'The uploaded file is empty.' };
  if (buf.length > MAX_RESUME_BYTES) return { error: 'The file is larger than 2 MB.' };
  if (!_magicMatches(kind, buf)) return { error: 'The file does not match its type (PDF, DOC or DOCX).' };
  return {
    file: {
      filename: _safeFilename(resume.filename),
      mimeType: resume.mimeType,
      size:     buf.length,
      data:     buf,
    },
  };
}

/* ── POST /:schoolSlug/:token/apply ───────────────────────── */
router.post('/:schoolSlug/:token/apply', submitLimiter, async (req, res) => {
  try {
    const slug  = _slug(req.params.schoolSlug);
    const token = _token(req.params.token);
    const found = await _openVacancy(slug, token);
    if (!found) return E.notFound(res, PUBLIC_JOB_UNAVAILABLE);
    const { school, vacancy } = found;

    const parsed = ApplySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return E.validation(res, parsed.error.issues.map(i => ({
        field: i.path.join('.'), message: i.message,
      })));
    }
    const data = parsed.data;

    if (data.website) return E.badRequest(res, 'Invalid submission.');
    const elapsed = Date.now() - data.startedAt;
    if (elapsed < 2000) {
      return E.badRequest(res, 'Please take a moment to review your application.');
    }
    if (elapsed > 24 * 60 * 60 * 1000) {
      return E.badRequest(res, 'This application form has expired. Please reload the page and try again.');
    }

    /* Every CURRENT requirement must be answered exactly once, with a
       boolean. Unknown ids and missing ids are both refused rather than
       silently defaulted to "not met" (which would quietly fail an
       applicant who never saw the question). */
    const answerMap = Array.isArray(data.answers)
      ? Object.fromEntries(data.answers.map(a => [a.requirementId, a.met]))
      : data.answers;
    const requirementIds = new Set((vacancy.requirements || []).map(r => r.id));
    const unknown = Object.keys(answerMap).filter(id => !requirementIds.has(id));
    if (unknown.length) {
      return E.badRequest(res, 'Your answers do not match this vacancy. Please reload the page and try again.');
    }
    const missing = [...requirementIds].filter(id => typeof answerMap[id] !== 'boolean');
    if (missing.length) {
      return E.badRequest(res, 'Please answer every requirement before applying.');
    }

    let resumeFile = null;
    if (data.resume) {
      const checked = _validateResume(data.resume);
      if (checked.error) {
        if (checked.status === 422) {
          return E.validation(res, [{ field: 'resume.filename', message: checked.error }]);
        }
        return E.badRequest(res, checked.error);
      }
      resumeFile = checked.file;
    }

    const ctx = { schoolId: school.id };
    const email = data.email;

    /* Friendly duplicate check before insert; the unique index on
       {schoolId,vacancyId,email} is the race backstop (see indexes.js). */
    const duplicate = await tenantModel('job_applications', ctx)
      .findOne({ vacancyId: vacancy.id, email })
      .select('id')
      .lean();
    if (duplicate) return E.conflict(res, 'You have already applied for this vacancy.');

    const answers = (vacancy.requirements || []).map(r => ({
      requirementId: r.id,
      label:         r.label,
      mandatory:     !!r.mandatory,
      met:           answerMap[r.id] === true,
    }));
    const total = answers.length;
    const metCount = answers.filter(a => a.met).length;
    const matchScore = total ? Math.round((metCount / total) * 100) : 100;
    const meetsRequirements = answers.filter(a => a.mandatory).every(a => a.met);

    const year = new Date().getFullYear();
    const reference = `JOB-${year}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const now = new Date().toISOString();
    const applicationId = uuidv4();

    const doc = {
      id: applicationId,
      vacancyId: vacancy.id,
      vacancyTitle: vacancy.title,
      reference,
      firstName: data.firstName,
      lastName:  data.lastName,
      email,
      phone:     data.phone,
      coverLetter: data.coverLetter || '',
      answers,
      matchScore,
      meetsRequirements,
      status: meetsRequirements ? 'shortlisted' : 'not_shortlisted',
      resume: resumeFile
        ? { filename: resumeFile.filename, mimeType: resumeFile.mimeType, size: resumeFile.size }
        : null,
      interviews: [],
      createdAt: now,
      updatedAt: now,
    };

    await tenantModel('job_applications', ctx).create(doc);

    if (resumeFile) {
      /* Kept in its own collection so listing applicants never pulls the
         bytes. Failure here must not lose the application itself. */
      try {
        await tenantModel('job_application_files', ctx).create({
          id: uuidv4(),
          applicationId,
          vacancyId: vacancy.id,
          filename: resumeFile.filename,
          mimeType: resumeFile.mimeType,
          size:     resumeFile.size,
          data:     resumeFile.data,
          createdAt: now,
        });
      } catch (fileErr) {
        console.error('[public/jobs apply] resume store failed:', fileErr.message);
      }
    }

    /* Best-effort receipt email. A send failure (no SMTP configured, a
       provider refusal, the demo sandbox) must never lose the application
       or turn a successful submission into an error. */
    try {
      const fullName = `${data.firstName || ''} ${data.lastName || ''}`.trim();
      await mailer.sendRecruitmentApplicationReceived({
        to: email,
        name: fullName,
        jobTitle: vacancy.title,
        reference,
        schoolName: school.name || '',
        schoolEmail: school.systemEmail || null,
        schoolId: school.id,
      });
    } catch (mailErr) {
      console.error('[public/jobs apply] acknowledgement email failed:', mailErr.message);
    }

    return created(res, { reference, submittedAt: now });
  } catch (err) {
    if (err.code === 11000) return E.conflict(res, 'You have already applied for this vacancy.');
    console.error('[public/jobs POST apply]', err);
    return E.serverError(res);
  }
});

module.exports = router;
