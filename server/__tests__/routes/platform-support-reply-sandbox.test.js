/* ============================================================
   POST /api/platform/tickets/:id/messages — the support-reply
   DEMO SANDBOX, and what the operator is told about it.

   The handler resolves the mail-sandbox tri-state
   (DEMO_SANDBOX.ALLOW / SUPPRESS / UNKNOWN) before emailing the
   requester, but it used to act ONLY on the ALLOW verdict. The
   other two fell through to a silent no-op, and the route still
   answered 200 { success: true, ticket }.

   So an operator pressed "Reply", was told it had gone out, and
   the requester was never emailed — and for the UNKNOWN verdict
   nothing was recorded ANYWHERE: no email, no failure row, no log
   a person could find. A refusal that leaves no trace is
   indistinguishable from a send that was never attempted, which
   is exactly the class of silent leak the sandbox exists to stop
   (a demo tenant's fictional address, mailed from the platform
   account).

   What the handler must now do — pinned here:
     ALLOW     -> the requester IS emailed;   emailSent: true
     SUPPRESS  -> NOT emailed (the address is fictional) and NO
                  failure row (a confirmed demo is working as
                  designed, same as the email sandbox);
                  emailSent: false, emailReason: 'demo-sandbox'
     UNKNOWN   -> NOT emailed, fails CLOSED, and the refusal is
                  RECORDED via email._logEmailFailure(
                  { via: 'sandbox-unknown', ... });
                  emailSent: false,
                  emailReason: 'demo-state-unverifiable'
   In every case the ticket message itself is recorded (that is
   the primary action and it stands) and the route still answers
   200 with success: true.

   All DB / mail / demo-state calls are mocked at the module
   boundary — no MongoDB, no SMTP, no network. The ids are fixed
   strings (the route generates its own msg_<uuid>, which these
   assertions never depend on).
   ============================================================ */
'use strict';

/* ── Mocks: the auth middleware, the mail layer, the demo state
      and the model layer. Nothing real is reachable from here. ── */
jest.mock('../../middleware/auth', () => ({
  platformSession: (req, _res, next) => {
    req.platformOperator = mockOperator;
    req.platformOperatorTier = mockOperator.tier;
    next();
  },
  requireOwnerTier: (req, _res, next) => next(),
  requirePlatformCapability: (req, _res, next) => next(),
  invalidateOperatorCache: jest.fn(),
}));
jest.mock('../../middleware/plan', () => ({ invalidatePlanCache: jest.fn() }));
jest.mock('../../middleware/rbac', () => ({ invalidatePermCache: jest.fn() }));
jest.mock('../../utils/token-version', () => ({ revokeUserTokens: jest.fn(), revokeIdentityTokens: jest.fn() }));
jest.mock('../../utils/jwt', () => ({ sign: jest.fn(() => 'signed') }));
jest.mock('../../services/audit', () => ({ log: jest.fn() }));
jest.mock('../../utils/provision-organizations', () => ({ provisionOrganizationForSchool: jest.fn() }));
jest.mock('../../utils/provision-memberships', () => ({ provisionMembershipForUser: jest.fn() }));
jest.mock('../../utils/provision-identities', () => ({ provisionIdentityForUser: jest.fn() }));
jest.mock('bcryptjs', () => ({ hash: jest.fn() }));

/* Email — both outbound functions. The route AWAITS each one and
   .catch()es it, so each mock must return a promise; an undefined
   return would throw inside the route and turn a recorded refusal
   into the generic 'email-notification-failed' reason instead. */
jest.mock('../../utils/email', () => ({
  sendSupportReply: jest.fn(() => Promise.resolve(undefined)),
  _logEmailFailure: jest.fn(() => Promise.resolve(undefined)),
  invalidateSmtpCache: jest.fn(),
}));

/* Demo sandbox — the REAL constants (so the route compares against
   the real 'allow' / 'suppress' / 'unknown'), with the tri-state
   resolver swapped per test. */
jest.mock('../../utils/demo', () => ({
  ...jest.requireActual('../../utils/demo'),
  demoSandboxVerdict: jest.fn(),
}));

/* Model layer — the reply route reads tickets through
   platformModel(), so the in-memory store below is what answers. */
jest.mock('../../utils/tenant-model', () => ({
  tenantModel:   jest.fn(() => mockCollection('__unexpected__')),
  platformModel: jest.fn((col) => mockCollection(col)),
}));
jest.mock('../../utils/model', () => ({ _model: (col) => mockCollection(col) }));

const mockOperator = { id: 'op_dana', name: 'Dana Operator', email: 'dana@msingi.io', tier: 'owner' };

const express   = require('express');
const supertest = require('supertest');

const email = require('../../utils/email');
const { demoSandboxVerdict, DEMO_SANDBOX } = require('../../utils/demo');

/* The one support ticket this suite replies to. */
const TICKET = {
  id: 'tkt_sandbox_1',
  ref: 'SUP-2043',
  subject: 'Cannot sign in',
  schoolId: 'sch_demo_1',
  schoolName: 'Demo Academy',
  requesterName: 'Demo Parent',
  requesterEmail: 'parent@demo-academy.test',
  status: 'open',
  messages: [],
};

/* The live document the mock store hands back — rebuilt per test. */
let mockTicket = null;

/* In-memory collections: findOne answers the existence check;
   findOneAndUpdate reflects $push / $set into the document, so the
   ticket in the HTTP response shows what was actually recorded. */
function mockCollection(col) {
  if (col !== 'tickets') {
    return {
      findOne:          () => ({ lean: () => Promise.resolve(null) }),
      findOneAndUpdate: () => ({ lean: () => Promise.resolve(null) }),
      updateOne:        () => Promise.resolve({}),
      countDocuments:   () => Promise.resolve(0),
    };
  }
  return {
    findOne: () => ({ lean: () => Promise.resolve(mockTicket) }),
    findOneAndUpdate: (_filter, update) => {
      if (update && update.$push && update.$push.messages) {
        mockTicket = {
          ...mockTicket,
          messages: [...(mockTicket.messages || []), update.$push.messages],
        };
      }
      if (update && update.$set) mockTicket = { ...mockTicket, ...update.$set };
      return { lean: () => Promise.resolve(mockTicket) };
    },
  };
}

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/platform', require('../../routes/platform'));
  return a;
}

const REPLY = 'We have reset your password — please try signing in again.';

beforeEach(() => {
  jest.clearAllMocks();
  mockTicket = { ...TICKET, messages: [] };
  /* Re-apply the implementations explicitly: clearAllMocks() keeps
     them, but being explicit keeps this file deterministic no matter
     which Jest reset semantics apply. */
  demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.ALLOW);
  email.sendSupportReply.mockResolvedValue(undefined);
  email._logEmailFailure.mockResolvedValue(undefined);
});

describe('POST /api/platform/tickets/:id/messages — the demo-sandbox tri-state', () => {
  test('a confirmed demo tenant: the reply is recorded, the requester is NOT emailed, and the response says so', async () => {
    demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.SUPPRESS);

    const res = await supertest(app())
      .post('/api/platform/tickets/tkt_sandbox_1/messages')
      .send({ body: REPLY, internal: false });

    /* The route still succeeds — the reply itself stands. */
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    /* The reply was recorded on the ticket, by this operator. */
    expect(res.body.ticket.messages).toHaveLength(1);
    expect(res.body.ticket.messages[0].body).toBe(REPLY);
    expect(res.body.ticket.messages[0].author).toBe('Dana Operator');
    expect(res.body.ticket.messages[0].authorType).toBe('operator');
    /* A public reply answers the requester — wait on them. */
    expect(res.body.ticket.status).toBe('waiting');

    /* ...but the requester was NOT emailed (the address is
       fictional), and the response now says so instead of
       asserting a delivery that never happened. */
    expect(email.sendSupportReply).not.toHaveBeenCalled();
    expect(res.body.emailSent).toBe(false);
    expect(res.body.emailReason).toBe('demo-sandbox');
    /* A CONFIRMED demo is not a failure — it gets no failure row,
       exactly as the email sandbox behaves. */
    expect(email._logEmailFailure).not.toHaveBeenCalled();
    expect(demoSandboxVerdict).toHaveBeenCalledWith('sch_demo_1');
  });

  test('an unverifiable demo status: the reply is recorded, the requester is NOT emailed, AND the refusal is recorded as sandbox-unknown', async () => {
    mockTicket = { ...TICKET, schoolId: 'sch_unreadable' };
    demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.UNKNOWN);

    const res = await supertest(app())
      .post('/api/platform/tickets/tkt_sandbox_1/messages')
      .send({ body: REPLY });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    /* The reply is recorded... */
    expect(res.body.ticket.messages).toHaveLength(1);
    expect(res.body.ticket.messages[0].body).toBe(REPLY);

    /* ...the requester is NOT emailed (fails closed — an
       unverifiable sender must not become a bypass)... */
    expect(email.sendSupportReply).not.toHaveBeenCalled();

    /* ...and the response says so. */
    expect(res.body.emailSent).toBe(false);
    expect(res.body.emailReason).toBe('demo-state-unverifiable');

    /* AND the refusal is RECORDED. Without this row an UNKNOWN
       looks exactly like a send that was never attempted. */
    expect(email._logEmailFailure).toHaveBeenCalledTimes(1);
    const failure = email._logEmailFailure.mock.calls[0][0];
    expect(failure.schoolId).toBe('sch_unreadable');
    expect(failure.to).toBe('parent@demo-academy.test');
    expect(failure.via).toBe('sandbox-unknown');
    expect(failure.subject).toBe('Re: Cannot sign in');
    expect(failure.error).toBeInstanceOf(Error);
    expect(failure.error.message).toContain('could not be verified');
  });

  test('an ordinary school: the requester IS emailed and the response says emailSent: true', async () => {
    mockTicket = {
      ...TICKET,
      schoolId: 'sch_trinitas',
      schoolName: 'Trinitas International School',
      requesterName: 'Amina',
      requesterEmail: 'amina@trinitas.test',
    };
    demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.ALLOW);

    const res = await supertest(app())
      .post('/api/platform/tickets/tkt_sandbox_1/messages')
      .send({ body: REPLY });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.emailSent).toBe(true);
    expect(res.body.emailReason).toBe(null);

    /* The reply went out with the ticket's identifying details. */
    expect(email.sendSupportReply).toHaveBeenCalledTimes(1);
    const payload = email.sendSupportReply.mock.calls[0][0];
    expect(payload.to).toBe('amina@trinitas.test');
    expect(payload.name).toBe('Amina');
    expect(payload.ref).toBe('SUP-2043');
    expect(payload.subject).toBe('Cannot sign in');
    expect(payload.body).toBe(REPLY);
    expect(payload.schoolName).toBe('Trinitas International School');

    /* Nothing was refused, so nothing is recorded as a failure. */
    expect(email._logEmailFailure).not.toHaveBeenCalled();
  });

  test('an internal note is never emailed', async () => {
    /* Internal:true means no outbound mail AT ALL — even for a
       tenant whose sandbox verdict would SUPPRESS anyway. */
    demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.SUPPRESS);

    const res = await supertest(app())
      .post('/api/platform/tickets/tkt_sandbox_1/messages')
      .send({ body: 'Internal note: escalating to the SMTP team.', internal: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    /* The note is recorded, flagged internal... */
    expect(res.body.ticket.messages).toHaveLength(1);
    expect(res.body.ticket.messages[0].body).toBe('Internal note: escalating to the SMTP team.');
    expect(res.body.ticket.messages[0].internal).toBe(true);
    /* ...and an internal note does not wait on the requester. */
    expect(res.body.ticket.status).toBe('open');

    /* ...but no outbound mail of any kind, and the sandbox is not
       even consulted — the mail block is skipped entirely. */
    expect(email.sendSupportReply).not.toHaveBeenCalled();
    expect(email._logEmailFailure).not.toHaveBeenCalled();
    expect(demoSandboxVerdict).not.toHaveBeenCalled();
    expect(res.body.emailSent).toBe(null);
    expect(res.body.emailReason).toBe(null);
  });

  test('a platform-level ticket (no school) is emailed without consulting the demo sandbox', async () => {
    /* A ticket with no school belongs to the platform itself; its
       mail is ALLOW, not UNKNOWN, and no verdict is resolved. */
    mockTicket = { ...TICKET, schoolId: null, requesterEmail: 'prospect@example.test', requesterName: 'Prospect' };
    demoSandboxVerdict.mockResolvedValue(DEMO_SANDBOX.UNKNOWN); // must be ignored entirely

    const res = await supertest(app())
      .post('/api/platform/tickets/tkt_sandbox_1/messages')
      .send({ body: REPLY });

    expect(res.status).toBe(200);
    expect(res.body.emailSent).toBe(true);
    expect(res.body.emailReason).toBe(null);
    expect(email.sendSupportReply).toHaveBeenCalledTimes(1);
    expect(email._logEmailFailure).not.toHaveBeenCalled();
    expect(demoSandboxVerdict).not.toHaveBeenCalled();
  });
});