/* ============================================================
   server/routes/public-recruitment.js

   Contract that matters:
   • one generic 404 for unknown slug, bad token, closed vacancy,
     past closing date, inactive/non-active school (no enumeration);
   • the GET payload carries job + branding only — never applications,
     counts, internal ids, tokens or paths;
   • applying snapshots answers against the CURRENT requirements and
     auto-shortlists only when every mandatory one is met; the score is
     the share of all requirements met;
   • duplicate email → 409, honeypot/fast submit → 400;
   • resume: PDF/DOC/DOCX only, magic-checked, ≤2 MB, stored in
     job_application_files (scoped to the school), never in the
     application document;
   • the applicant never learns their shortlist result.

   All DB calls are mocked — no MongoDB required.
   ============================================================ */

const SCHOOL_A = 'sch_a';

/* The route builds its limiter at module load; tests submit more than a
   real applicant ever would, so lift the cap rather than skipping it. */
process.env.PUBLIC_RECRUITMENT_RATE_MAX = '1000';

let mockSchool = null;
let mockVacancy = null;
let mockDepartment = null;
let mockApplications = [];
let mockFiles = [];
const mockTenantCalls = [];

function mockChain(finalValue) {
  const c = {
    sort: () => c,
    select: () => c,
    limit: () => c,
    lean: () => Promise.resolve(finalValue),
  };
  return c;
}

jest.mock('../../utils/model', () => ({
  _model: jest.fn((collection) => {
    if (collection === 'schools') {
      return { findOne: (q) => mockChain(mockSchool && (!q.slug || q.slug === mockSchool.slug) ? mockSchool : null) };
    }
    return { findOne: () => mockChain(null), find: () => mockChain([]) };
  }),
}));

jest.mock('../../utils/tenant-model', () => ({
  tenantModel: jest.fn((collection, ctx) => {
    mockTenantCalls.push([collection, ctx]);
    if (collection === 'job_vacancies') {
      return {
        findOne: (q) => ({
          lean: () => Promise.resolve(
            mockVacancy && (!q.publicToken || q.publicToken === mockVacancy.publicToken) ? mockVacancy : null,
          ),
        }),
      };
    }
    if (collection === 'departments') {
      return {
        findOne: (q) => ({
          select: () => ({
            lean: () => Promise.resolve(mockDepartment && mockDepartment.id === q.id ? mockDepartment : null),
          }),
        }),
      };
    }
    if (collection === 'job_applications') {
      return {
        findOne: (q) => ({
          select: () => ({
            lean: () => Promise.resolve(
              mockApplications.find(a => a.vacancyId === q.vacancyId && a.email === q.email) || null,
            ),
          }),
        }),
        create: (doc) => { mockApplications.push({ ...doc, schoolId: ctx.schoolId }); return Promise.resolve(doc); },
      };
    }
    if (collection === 'job_application_files') {
      return {
        create: (doc) => { mockFiles.push(doc); return Promise.resolve(doc); },
      };
    }
    return { create: () => Promise.resolve({}) };
  }),
}));

jest.mock('../../middleware/module-gate', () => ({
  isModuleEnabled: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../utils/email', () => ({
  sendRecruitmentApplicationReceived: jest.fn(async () => true),
}));

const express   = require('express');
const supertest = require('supertest');
const router    = require('../../routes/public-recruitment');
const moduleGate = require('../../middleware/module-gate');
const emailUtil = require('../../utils/email');

function buildApp() {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use('/api/public/jobs', router);
  return app;
}

const TOKEN = 'a'.repeat(24);

function baseVacancy() {
  return {
    id: 'vac_1',
    schoolId: SCHOOL_A,
    publicToken: TOKEN,
    title: 'Mathematics Teacher',
    departmentId: 'dept_1',
    staffType: 'teacher',
    contractType: 'full_time',
    location: 'Nairobi',
    positions: 2,
    closingDate: '2999-12-31',
    description: 'Teach maths.',
    responsibilities: 'Lessons\nMarking',
    requirements: [
      { id: 'req_1', label: 'B.Ed', mandatory: true },
      { id: 'req_2', label: '3 years experience', mandatory: false },
    ],
    status: 'open',
  };
}

function validPayload(overrides = {}) {
  return {
    firstName: 'Jane',
    lastName: 'Wanjiku',
    email: 'jane@example.com',
    phone: '+254 711 000111',
    coverLetter: 'I would love to teach here.',
    answers: { req_1: true, req_2: false },
    startedAt: Date.now() - 5000,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTenantCalls.length = 0;
  mockSchool = {
    id: SCHOOL_A, slug: 'trinitas', name: 'Trinitas International School', shortName: 'Trinitas',
    logoUrl: null, faviconUrl: null, primaryColor: '#4f46e5', accentColor: '#7c3aed', tagline: 'Learn well',
    city: 'Nairobi', country: 'Kenya', timezone: 'Africa/Nairobi', isActive: true, status: 'active',
    admissionConfig: { publicEnquiry: { enabled: true } },
  };
  mockVacancy = baseVacancy();
  mockDepartment = { id: 'dept_1', name: 'Mathematics' };
  mockApplications = [];
  mockFiles = [];
});

/* ── GET ────────────────────────────────────────────────────── */

describe('GET /api/public/jobs/:schoolSlug/:token', () => {
  test('returns the public job fields and branding only', async () => {
    const res = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.data.job).toMatchObject({
      title: 'Mathematics Teacher',
      departmentName: 'Mathematics',
      staffType: 'teacher',
      contractType: 'full_time',
      location: 'Nairobi',
      positions: 2,
      requirements: [
        { id: 'req_1', label: 'B.Ed', mandatory: true },
        { id: 'req_2', label: '3 years experience', mandatory: false },
      ],
    });
    expect(res.body.data.school).toMatchObject({ slug: 'trinitas', name: 'Trinitas International School' });
    // The shared school-site nav's Enquire button flag (enquiry opt-in + admissions on).
    expect(res.body.data.enquiryEnabled).toBe(true);
    // The server-issued form-open time the page echoes back as startedAt.
    expect(typeof res.body.data.openedAt).toBe('number');
    expect(res.body.data.openedAt).toBeLessThanOrEqual(Date.now());

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(TOKEN);
    expect(serialized).not.toContain('sch_a');
    expect(serialized).not.toContain('matchScore');
    expect(serialized).not.toContain('counts');
  });

  test('404s an unknown school and an invalid slug', async () => {
    const unknown = await supertest(buildApp()).get(`/api/public/jobs/no-such-school/${TOKEN}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe('Job not available.');

    const badSlug = await supertest(buildApp()).get(`/api/public/jobs/Not_A_Slug/${TOKEN}`);
    expect(badSlug.status).toBe(404);
  });

  test('404s an invalid or wrong token', async () => {
    const bad = await supertest(buildApp()).get('/api/public/jobs/trinitas/zzz');
    expect(bad.status).toBe(404);
    const wrong = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${'b'.repeat(24)}`);
    expect(wrong.status).toBe(404);
  });

  test('404s a closed vacancy and one past its closing date', async () => {
    mockVacancy = { ...baseVacancy(), status: 'closed' };
    expect((await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`)).status).toBe(404);

    mockVacancy = { ...baseVacancy(), closingDate: '2000-01-01' };
    expect((await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`)).status).toBe(404);
  });

  test('404s an inactive or suspended school exactly like an unknown one', async () => {
    mockSchool = { ...mockSchool, isActive: false };
    expect((await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`)).status).toBe(404);

    mockSchool = { ...mockSchool, isActive: true, status: 'suspended' };
    expect((await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`)).status).toBe(404);
  });

  test('404s when the school has the HR module switched off', async () => {
    moduleGate.isModuleEnabled.mockResolvedValueOnce(false);
    const res = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`);
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('Job not available.');
  });

  test.each([
    ['a demo tenant', { ...{ slug: 'trinitas' }, isDemo: true }],
    ['the shared demo template', { slug: 'demo', isDemo: false }],
  ])('404s %s with the same generic error', async (_label, override) => {
    mockSchool = { ...mockSchool, ...override };
    const path = `/api/public/jobs/${override.slug}/${TOKEN}`;
    const res = await supertest(buildApp()).get(path);
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: 'NOT_FOUND', message: 'Job not available.' });
  });

  test('enquiryEnabled follows the enquiry opt-in and the admissions module', async () => {
    // publicEnquiry off → false even with admissions on
    mockSchool = { ...mockSchool, admissionConfig: { publicEnquiry: { enabled: false } } };
    const optedOut = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`);
    expect(optedOut.status).toBe(200);
    expect(optedOut.body.data.enquiryEnabled).toBe(false);

    // publicEnquiry on but admissions module disabled → false (HR still on)
    mockSchool = { ...mockSchool, admissionConfig: { publicEnquiry: { enabled: true } } };
    moduleGate.isModuleEnabled.mockImplementation((_id, mod) => Promise.resolve(mod !== 'admissions'));
    const noAdmissions = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`);
    expect(noAdmissions.status).toBe(200);
    expect(noAdmissions.body.data.enquiryEnabled).toBe(false);

    // No admissionConfig at all → enquiry defaults off
    mockSchool = { ...mockSchool, admissionConfig: undefined };
    moduleGate.isModuleEnabled.mockResolvedValue(true);
    const missing = await supertest(buildApp()).get(`/api/public/jobs/trinitas/${TOKEN}`);
    expect(missing.status).toBe(200);
    expect(missing.body.data.enquiryEnabled).toBe(false);
  });
});

/* ── POST ───────────────────────────────────────────────────── */

describe('POST /api/public/jobs/:schoolSlug/:token/apply', () => {
  const url = `/api/public/jobs/trinitas/${TOKEN}/apply`;

  test('validates required fields and formats', async () => {
    const noName = await supertest(buildApp()).post(url).send(validPayload({ firstName: '' }));
    expect(noName.status).toBe(422);

    const badEmail = await supertest(buildApp()).post(url).send(validPayload({ email: 'not-an-email' }));
    expect(badEmail.status).toBe(422);

    const badPhone = await supertest(buildApp()).post(url).send(validPayload({ phone: 'abc' }));
    expect(badPhone.status).toBe(422);
    expect(mockApplications).toHaveLength(0);
  });

  test('refuses missing or unknown requirement answers', async () => {
    const missing = await supertest(buildApp()).post(url).send(validPayload({ answers: { req_1: true } }));
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toMatch(/answer every requirement/i);

    const unknown = await supertest(buildApp()).post(url).send(validPayload({ answers: { req_1: true, req_2: false, req_x: true } }));
    expect(unknown.status).toBe(400);
    expect(mockApplications).toHaveLength(0);
  });

  test('startedAt is required and must be a plausible past timestamp', async () => {
    const missing = await supertest(buildApp()).post(url).send(validPayload({ startedAt: undefined }));
    expect(missing.status).toBe(422);

    const zero = await supertest(buildApp()).post(url).send(validPayload({ startedAt: 0 }));
    expect(zero.status).toBe(422);

    const future = await supertest(buildApp()).post(url).send(validPayload({ startedAt: Date.now() + 60 * 60 * 1000 }));
    expect(future.status).toBe(400);

    const tooOld = await supertest(buildApp()).post(url).send(validPayload({ startedAt: Date.now() - 25 * 60 * 60 * 1000 }));
    expect(tooOld.status).toBe(400);
    expect(mockApplications).toHaveLength(0);
  });

  test('rejects duplicate requirement ids in the array answer form', async () => {
    const res = await supertest(buildApp()).post(url).send(validPayload({
      answers: [
        { requirementId: 'req_1', met: true },
        { requirementId: 'req_1', met: false },
        { requirementId: 'req_2', met: true },
      ],
    }));
    expect(res.status).toBe(422);
    expect(mockApplications).toHaveLength(0);
  });

  test('auto-shortlists when every mandatory requirement is met, snapshotting the answers', async () => {
    const res = await supertest(buildApp()).post(url).send(validPayload());
    expect(res.status).toBe(201);
    expect(res.body.data.reference).toMatch(/^JOB-\d{4}-[A-F0-9]{6}$/);
    expect(res.body.data.submittedAt).toBeTruthy();
    // The applicant must not learn their shortlist result.
    expect(res.body.data).not.toHaveProperty('status');
    expect(res.body.data).not.toHaveProperty('matchScore');

    const doc = mockApplications[0];
    expect(doc).toMatchObject({
      schoolId: SCHOOL_A, vacancyId: 'vac_1', email: 'jane@example.com',
      matchScore: 50, meetsRequirements: true, status: 'shortlisted',
    });
    expect(doc.answers).toEqual([
      { requirementId: 'req_1', label: 'B.Ed', mandatory: true, met: true },
      { requirementId: 'req_2', label: '3 years experience', mandatory: false, met: false },
    ]);
  });

  test('sends an application-received acknowledgement without exposing the shortlist result', async () => {
    const res = await supertest(buildApp()).post(url).send(validPayload());
    expect(res.status).toBe(201);
    expect(emailUtil.sendRecruitmentApplicationReceived).toHaveBeenCalledTimes(1);
    const arg = emailUtil.sendRecruitmentApplicationReceived.mock.calls[0][0];
    expect(arg).toMatchObject({
      to: 'jane@example.com',
      name: 'Jane Wanjiku',
      jobTitle: 'Mathematics Teacher',
      reference: res.body.data.reference,
      schoolName: 'Trinitas International School',
      schoolId: SCHOOL_A,
    });
    expect(JSON.stringify(arg)).not.toContain('matchScore');
    expect(JSON.stringify(arg)).not.toContain('shortlisted');
  });

  test('a refused acknowledgement email never loses or fails the application', async () => {
    emailUtil.sendRecruitmentApplicationReceived.mockResolvedValueOnce(false);
    const res = await supertest(buildApp()).post(url).send(validPayload());
    expect(res.status).toBe(201);
    expect(res.body.data.reference).toMatch(/^JOB-/);
    expect(mockApplications).toHaveLength(1);
  });

  test('invalid/failed submissions never send the acknowledgement', async () => {
    const bad = await supertest(buildApp()).post(url).send(validPayload({ email: 'not-an-email' }));
    expect(bad.status).toBe(422);
    expect(emailUtil.sendRecruitmentApplicationReceived).not.toHaveBeenCalled();
  });

  test('a missed mandatory requirement means not_shortlisted even with a high score', async () => {
    mockVacancy = {
      ...baseVacancy(),
      requirements: [
        { id: 'm1', label: 'Mandatory A', mandatory: true },
        { id: 'o1', label: 'Optional B', mandatory: false },
        { id: 'o2', label: 'Optional C', mandatory: false },
      ],
    };
    await supertest(buildApp()).post(url).send(validPayload({ answers: { m1: false, o1: true, o2: true } }));
    expect(mockApplications[0]).toMatchObject({ matchScore: 67, meetsRequirements: false, status: 'not_shortlisted' });
  });

  test('a vacancy with only optional requirements is shortlisted with the right score', async () => {
    mockVacancy = {
      ...baseVacancy(),
      requirements: [
        { id: 'o1', label: 'Optional A', mandatory: false },
        { id: 'o2', label: 'Optional B', mandatory: false },
      ],
    };
    await supertest(buildApp()).post(url).send(validPayload({ answers: { o1: true, o2: false } }));
    expect(mockApplications[0]).toMatchObject({ matchScore: 50, meetsRequirements: true, status: 'shortlisted' });
  });

  test('rejects the honeypot and a submit faster than two seconds', async () => {
    const bot = await supertest(buildApp()).post(url).send(validPayload({ website: 'https://spam.example' }));
    expect(bot.status).toBe(400);

    const fast = await supertest(buildApp()).post(url).send(validPayload({ startedAt: Date.now() }));
    expect(fast.status).toBe(400);
    expect(mockApplications).toHaveLength(0);
  });

  test('duplicate email for the same vacancy is a friendly 409', async () => {
    mockApplications.push({ vacancyId: 'vac_1', email: 'jane@example.com' });
    const res = await supertest(buildApp()).post(url)
      .send(validPayload({ email: 'Jane@Example.COM' }));
    expect(res.status).toBe(409);
    expect(res.body.error.message).toBe('You have already applied for this vacancy.');
  });

  test('normalizes the email to lower case', async () => {
    await supertest(buildApp()).post(url).send(validPayload({ email: 'Jane@Example.COM' }));
    expect(mockApplications[0].email).toBe('jane@example.com');
  });

  test('404s when the vacancy is closed', async () => {
    mockVacancy = { ...baseVacancy(), status: 'closed' };
    const res = await supertest(buildApp()).post(url).send(validPayload());
    expect(res.status).toBe(404);
    expect(mockApplications).toHaveLength(0);
  });

  test('404s a demo tenant and the shared demo template before creating an application', async () => {
    mockSchool = { ...mockSchool, isDemo: true };
    const demo = await supertest(buildApp()).post(url).send(validPayload());
    expect(demo.status).toBe(404);
    expect(demo.body.error).toEqual({ code: 'NOT_FOUND', message: 'Job not available.' });

    mockSchool = { ...mockSchool, isDemo: false, slug: 'demo' };
    const template = await supertest(buildApp()).post(`/api/public/jobs/demo/${TOKEN}/apply`).send(validPayload());
    expect(template.status).toBe(404);
    expect(template.body.error).toEqual({ code: 'NOT_FOUND', message: 'Job not available.' });
    expect(mockApplications).toHaveLength(0);
  });
});

/* ── Resume ────────────────────────────────────────────────── */

describe('resume upload', () => {
  const url = `/api/public/jobs/trinitas/${TOKEN}/apply`;
  const pdf = Buffer.from('%PDF-1.4\nhello').toString('base64');

  test('a PDF is accepted and stored outside the application document', async () => {
    const res = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: '../../evil/cv.pdf', mimeType: 'application/pdf', dataBase64: pdf },
    }));
    expect(res.status).toBe(201);
    expect(mockApplications[0].resume).toEqual({
      filename: 'cv.pdf', mimeType: 'application/pdf', size: Buffer.from('%PDF-1.4\nhello').length,
    });
    expect(mockApplications[0]).not.toHaveProperty('resume.data');
    expect(mockFiles).toHaveLength(1);
    expect(mockFiles[0]).toMatchObject({ applicationId: mockApplications[0].id, filename: 'cv.pdf', mimeType: 'application/pdf' });
    expect(Buffer.isBuffer(mockFiles[0].data)).toBe(true);
    // File bytes are tenant-scoped like everything else.
    expect(mockTenantCalls.filter(([col]) => col === 'job_application_files')
      .every(([, ctx]) => ctx.schoolId === SCHOOL_A)).toBe(true);
  });

  test('DOCX (ZIP magic) is accepted', async () => {
    const docx = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('payload')]).toString('base64');
    const res = await supertest(buildApp()).post(url).send(validPayload({
      resume: {
        filename: 'cv.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        dataBase64: docx,
      },
    }));
    expect(res.status).toBe(201);
  });

  test('accepts an uppercase .PDF / .DOC extension and a path-prefixed basename', async () => {
    const upperPdf = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: '  C:\\Users\\HR\\Resume.PDF  ', mimeType: 'application/pdf', dataBase64: pdf },
    }));
    expect(upperPdf.status).toBe(201);
    expect(mockApplications[0].resume).toMatchObject({ filename: 'Resume.PDF', mimeType: 'application/pdf' });

    const doc = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]).toString('base64');
    const upperDoc = await supertest(buildApp()).post(url).send(validPayload({
      email: 'second@example.com',
      resume: { filename: 'CV.DOC', mimeType: 'application/msword', dataBase64: doc },
    }));
    expect(upperDoc.status).toBe(201);
    expect(mockApplications[1].resume).toMatchObject({ filename: 'CV.DOC', mimeType: 'application/msword' });
  });

  test('rejects a filename whose extension is missing or does not match the declared type', async () => {
    const docx = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('payload')]).toString('base64');
    const doc = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]).toString('base64');
    const badNames = [
      { filename: 'cv.exe', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv.', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: '.pdf', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv.pdf.exe', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv.pdf.docx', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv.docx', mimeType: 'application/pdf', dataBase64: pdf },
      { filename: 'cv.pdf', mimeType: 'application/msword', dataBase64: doc },
      { filename: 'cv.doc', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', dataBase64: docx },
    ];
    for (const resume of badNames) {
      const res = await supertest(buildApp()).post(url).send(validPayload({ resume }));
      expect(res.status).toBe(422);
      expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Validation failed' });
      expect(res.body.error.issues[0].field).toBe('resume.filename');
    }
    expect(mockApplications).toHaveLength(0);
    expect(mockFiles).toHaveLength(0);
  });

  test('rejects a wrong declared type, wrong magic, broken base64 and oversize files', async () => {
    const wrongType = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: 'cv.txt', mimeType: 'text/plain', dataBase64: pdf },
    }));
    expect(wrongType.status).toBe(400);

    const wrongMagic = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: 'cv.pdf', mimeType: 'application/pdf', dataBase64: Buffer.from('not a pdf').toString('base64') },
    }));
    expect(wrongMagic.status).toBe(400);

    const broken = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: 'cv.pdf', mimeType: 'application/pdf', dataBase64: '!!!!' },
    }));
    expect(broken.status).toBe(400);

    const oversized = Buffer.alloc(2 * 1024 * 1024 + 1, 0x25);
    oversized.write('%PDF-', 0, 'latin1');
    const tooBig = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: 'big.pdf', mimeType: 'application/pdf', dataBase64: oversized.toString('base64') },
    }));
    expect(tooBig.status).toBe(400);
    expect(mockApplications).toHaveLength(0);
    expect(mockFiles).toHaveLength(0);
  });

  test('truncating a very long filename keeps its extension', async () => {
    // ≤200 UTF-16 units (schema max) but 164 codepoints (> the 120 cap).
    const longName = `${'a'.repeat(150)}${'😀'.repeat(10)}.PDF`;
    const res = await supertest(buildApp()).post(url).send(validPayload({
      resume: { filename: longName, mimeType: 'application/pdf', dataBase64: pdf },
    }));
    expect(res.status).toBe(201);
    const stored = mockApplications[0].resume.filename;
    expect(Array.from(stored)).toHaveLength(120);
    expect(stored.endsWith('.PDF')).toBe(true);
    expect(mockFiles[0].filename).toBe(stored);
  });

  test('no resume means no file row and a null resume field', async () => {
    const res = await supertest(buildApp()).post(url).send(validPayload());
    expect(res.status).toBe(201);
    expect(mockApplications[0].resume).toBeNull();
    expect(mockFiles).toHaveLength(0);
  });
});
