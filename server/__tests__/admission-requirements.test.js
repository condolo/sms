/* ============================================================
   server/utils/admission-requirements.js (2026-09)

   Per-school admission field requirements — dateOfBirth, gender, and
   the guardian rules become Settings toggles instead of a fixed rule,
   defaulting to the previous hardcoded behaviour (all required) so no
   existing school's admissions process changes unless they explicitly
   open Settings and relax something.

   Pure unit tests — no Express app, no DB mocks needed.
   ============================================================ */
'use strict';

const {
  DEFAULT_REQUIRED_FIELDS,
  resolveRequiredFields,
  validateRequiredAdmissionFields,
  resolvePublicEnquiryConfig,
  normalizePublicEnquiryConfig,
  DEFAULT_PUBLIC_ENQUIRY_HEADING,
  DEFAULT_PUBLIC_ENQUIRY_INTRO,
  PUBLIC_ENQUIRY_HEADING_MAX,
  PUBLIC_ENQUIRY_INTRO_MAX,
  resolvePublicProfileConfig,
} = require('../utils/admission-requirements');

describe('resolveRequiredFields', () => {
  test('undefined admissionConfig resolves to all-required (unchanged behaviour)', () => {
    expect(resolveRequiredFields(undefined)).toEqual(DEFAULT_REQUIRED_FIELDS);
  });

  test('admissionConfig with no requiredFields key resolves to all-required', () => {
    expect(resolveRequiredFields({ prefix: 'ADM-' })).toEqual(DEFAULT_REQUIRED_FIELDS);
  });

  test('an explicit false relaxes just that one field, others stay required', () => {
    const resolved = resolveRequiredFields({ requiredFields: { dateOfBirth: false } });
    expect(resolved).toEqual({
      dateOfBirth: false,
      gender: true,
      guardianRequired: true,
      guardianEmailRequired: true,
    });
  });

  test('all four can be turned off independently', () => {
    const resolved = resolveRequiredFields({
      requiredFields: { dateOfBirth: false, gender: false, guardianRequired: false, guardianEmailRequired: false },
    });
    expect(resolved).toEqual({
      dateOfBirth: false, gender: false, guardianRequired: false, guardianEmailRequired: false,
    });
  });

  test('an explicit true is indistinguishable from absent (still required)', () => {
    expect(resolveRequiredFields({ requiredFields: { dateOfBirth: true } }).dateOfBirth).toBe(true);
  });
});

describe('validateRequiredAdmissionFields', () => {
  test('missing dateOfBirth and gender both rejected when required (default)', () => {
    const errors = validateRequiredAdmissionFields({}, DEFAULT_REQUIRED_FIELDS);
    expect(errors.map(e => e.field).sort()).toEqual(['dateOfBirth', 'gender']);
  });

  test('missing dateOfBirth is accepted when the school has turned it off', () => {
    const requiredFields = resolveRequiredFields({ requiredFields: { dateOfBirth: false } });
    const errors = validateRequiredAdmissionFields({ gender: 'male' }, requiredFields);
    expect(errors).toBeNull();
  });

  test('missing gender is accepted when the school has turned it off', () => {
    const requiredFields = resolveRequiredFields({ requiredFields: { gender: false } });
    const errors = validateRequiredAdmissionFields({ dateOfBirth: '2015-01-01' }, requiredFields);
    expect(errors).toBeNull();
  });

  test('both present passes regardless of configuration', () => {
    expect(validateRequiredAdmissionFields({ dateOfBirth: '2015-01-01', gender: 'male' }, DEFAULT_REQUIRED_FIELDS)).toBeNull();
  });

  test('both turned off — an empty row passes', () => {
    const requiredFields = resolveRequiredFields({ requiredFields: { dateOfBirth: false, gender: false } });
    expect(validateRequiredAdmissionFields({}, requiredFields)).toBeNull();
  });
});

describe('resolvePublicEnquiryConfig', () => {
  test('opt-in switch stays off unless explicitly true, with default heading/intro', () => {
    const off = {
      enabled: false,
      heading: DEFAULT_PUBLIC_ENQUIRY_HEADING,
      intro: DEFAULT_PUBLIC_ENQUIRY_INTRO,
    };
    expect(resolvePublicEnquiryConfig(undefined)).toEqual(off);
    expect(resolvePublicEnquiryConfig({})).toEqual(off);
    expect(resolvePublicEnquiryConfig({ publicEnquiry: {} })).toEqual(off);
    expect(resolvePublicEnquiryConfig({ publicEnquiry: { enabled: 'yes' } })).toEqual(off);
    expect(resolvePublicEnquiryConfig({ publicEnquiry: { enabled: 1 } })).toEqual(off);
    expect(resolvePublicEnquiryConfig({ publicEnquiry: { enabled: true } })).toEqual({
      enabled: true,
      heading: DEFAULT_PUBLIC_ENQUIRY_HEADING,
      intro: DEFAULT_PUBLIC_ENQUIRY_INTRO,
    });
  });

  test('returns per-school heading and intro, trimmed, heading flattened to one line, CRLF normalised', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: {
        enabled: true,
        heading: '  Book a\n school visit  ',
        intro: '  First line.\r\nSecond line.\rThird line.  ',
      },
    });
    expect(out.heading).toBe('Book a school visit');
    expect(out.intro).toBe('First line.\nSecond line.\nThird line.');
  });

  test('blank or non-string custom copy falls back to the defaults', () => {
    expect(resolvePublicEnquiryConfig({ publicEnquiry: { heading: '   ', intro: '' } })).toMatchObject({
      heading: DEFAULT_PUBLIC_ENQUIRY_HEADING,
      intro: DEFAULT_PUBLIC_ENQUIRY_INTRO,
    });
    expect(resolvePublicEnquiryConfig({
      publicEnquiry: { heading: 42, intro: ['hello'], enabled: true },
    })).toMatchObject({
      heading: DEFAULT_PUBLIC_ENQUIRY_HEADING,
      intro: DEFAULT_PUBLIC_ENQUIRY_INTRO,
    });
  });

  test('caps heading and intro at their limits', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: {
        enabled: true,
        heading: 'H'.repeat(PUBLIC_ENQUIRY_HEADING_MAX + 50),
        intro: 'x'.repeat(PUBLIC_ENQUIRY_INTRO_MAX + 200),
      },
    });
    expect(out.heading).toHaveLength(PUBLIC_ENQUIRY_HEADING_MAX);
    expect(out.intro).toHaveLength(PUBLIC_ENQUIRY_INTRO_MAX);
  });

  test('useSchoolDescription uses the Public School Page about text first', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: {
        enabled: true,
        useSchoolDescription: true,
        intro: 'Custom intro should be ignored',
      },
      publicProfile: { about: '  About the school.\r\nSecond line.  ' },
    }, { tagline: 'Short tagline' });
    expect(out.intro).toBe('About the school.\nSecond line.');
  });

  test('useSchoolDescription normalises mixed CR sequences in one pass (matches Settings preview)', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: { enabled: true, useSchoolDescription: true },
      publicProfile: { about: 'A\r\r\nB' },
    });
    expect(out.intro).toBe('A\n\nB');
  });

  test('useSchoolDescription falls back to the school tagline when about is empty', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: { enabled: true, useSchoolDescription: true, intro: 'Custom intro' },
      publicProfile: { about: '   ' },
    }, { tagline: '  One learner.   Every future. ' });
    expect(out.intro).toBe('One learner. Every future.');
  });

  test('useSchoolDescription with no description at all falls back to the default wording (not custom intro)', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: { enabled: true, useSchoolDescription: true, intro: 'Custom intro' },
    }, { tagline: '   ' });
    expect(out.intro).toBe(DEFAULT_PUBLIC_ENQUIRY_INTRO);
  });

  test('school-description intros are capped at PUBLIC_ENQUIRY_INTRO_MAX', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: { enabled: true, useSchoolDescription: true },
      publicProfile: { about: 'D'.repeat(PUBLIC_ENQUIRY_INTRO_MAX + 100) },
    });
    expect(out.intro).toHaveLength(PUBLIC_ENQUIRY_INTRO_MAX);
  });

  test('a non-true useSchoolDescription is ignored and custom intro/defaults apply', () => {
    const out = resolvePublicEnquiryConfig({
      publicEnquiry: { enabled: true, useSchoolDescription: 'yes', intro: 'Custom intro' },
      publicProfile: { about: 'About text' },
    }, { tagline: 'Tagline' });
    expect(out.intro).toBe('Custom intro');
  });

  test('handles scalar/array publicEnquiry like other config resolvers', () => {
    expect(resolvePublicEnquiryConfig({ publicEnquiry: 'on' })).toEqual({
      enabled: false,
      heading: DEFAULT_PUBLIC_ENQUIRY_HEADING,
      intro: DEFAULT_PUBLIC_ENQUIRY_INTRO,
    });
    expect(resolvePublicEnquiryConfig({ publicEnquiry: [{ enabled: true }] }).enabled).toBe(false);
  });
});

describe('normalizePublicEnquiryConfig', () => {
  test('stores canonical trimmed/single-line heading and LF intro within limits', () => {
    const out = normalizePublicEnquiryConfig({
      enabled: true,
      heading: `  Book a\n   school\tvisit  `,
      intro: '  First line.\r\nSecond line.\rThird line.  ',
    });
    expect(out).toEqual({
      enabled: true,
      heading: 'Book a school visit',
      intro: 'First line.\nSecond line.\nThird line.',
    });
  });

  test('clamps heading/intro to their max lengths and drops blank/non-string copy', () => {
    const out = normalizePublicEnquiryConfig({
      enabled: true,
      heading: `  ${'H'.repeat(PUBLIC_ENQUIRY_HEADING_MAX + 50)}  `,
      intro: `\r\n${'x'.repeat(PUBLIC_ENQUIRY_INTRO_MAX + 50)}\r\n`,
    });
    expect(out.heading).toHaveLength(PUBLIC_ENQUIRY_HEADING_MAX);
    expect(out.intro).toHaveLength(PUBLIC_ENQUIRY_INTRO_MAX);
    expect(normalizePublicEnquiryConfig({ enabled: 'yes', heading: '   ', intro: 42 })).toEqual({ enabled: false });
    expect(normalizePublicEnquiryConfig(null)).toEqual({ enabled: false });
  });

  test('keeps useSchoolDescription only when explicitly true and preserves custom intro alongside it', () => {
    expect(normalizePublicEnquiryConfig({
      enabled: true,
      useSchoolDescription: true,
      intro: 'Keep this custom intro',
    })).toEqual({
      enabled: true,
      intro: 'Keep this custom intro',
      useSchoolDescription: true,
    });
    expect(normalizePublicEnquiryConfig({
      enabled: true,
      useSchoolDescription: 'yes',
    })).toEqual({ enabled: true });
    expect(normalizePublicEnquiryConfig({
      enabled: true,
      useSchoolDescription: false,
    })).toEqual({ enabled: true });
  });

  test('normalised output resolves identically on the public endpoint contract', () => {
    const stored = normalizePublicEnquiryConfig({
      enabled: true,
      heading: '  Join us\n today  ',
      intro: '  A\r\nB  ',
    });
    expect(resolvePublicEnquiryConfig({ publicEnquiry: stored })).toEqual({
      enabled: true,
      heading: 'Join us today',
      intro: 'A\nB',
    });
  });
});

describe('resolvePublicProfileConfig', () => {
  test('defaults to on with an empty about and brand gradient when nothing is configured', () => {
    const defaults = { enabled: true, about: '', banner: { mode: 'gradient', gradient: 'brand' } };
    expect(resolvePublicProfileConfig(undefined)).toEqual(defaults);
    expect(resolvePublicProfileConfig(null)).toEqual(defaults);
    expect(resolvePublicProfileConfig({})).toEqual(defaults);
    expect(resolvePublicProfileConfig({ publicProfile: {} })).toEqual(defaults);
  });

  test('only an explicit boolean false disables it', () => {
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: false } }).enabled).toBe(false);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: true } }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: 'false' } }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: 'true' } }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: 0 } }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: 1 } }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: { enabled: null } }).enabled).toBe(true);
  });

  test('non-object shapes stay enabled unless they carry a false entry', () => {
    expect(resolvePublicProfileConfig({ publicProfile: 'yes' }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: 42 }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: null }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: [] }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: [{ enabled: true }] }).enabled).toBe(true);
    expect(resolvePublicProfileConfig({ publicProfile: ['x', 1] }).enabled).toBe(true);
  });

  test('an array-shaped profile containing enabled:false disables it (matches $ne:false)', () => {
    expect(resolvePublicProfileConfig({ publicProfile: [{ enabled: false }] }).enabled).toBe(false);
    expect(resolvePublicProfileConfig({ publicProfile: [{ enabled: false }, { enabled: true }] }).enabled).toBe(false);
    expect(resolvePublicProfileConfig({ publicProfile: [{ other: 1 }, { enabled: false }] }).enabled).toBe(false);
  });

  test('about is trimmed and CRLF/lone CR/mixed CR are normalised to LF in one pass', () => {
    expect(resolvePublicProfileConfig({ publicProfile: { about: '  We teach.\r\nWe care.  ' } }).about)
      .toBe('We teach.\nWe care.');
    expect(resolvePublicProfileConfig({ publicProfile: { about: 'a\rb' } }).about).toBe('a\nb');
    expect(resolvePublicProfileConfig({ publicProfile: { about: 'A\r\r\nB' } }).about).toBe('A\n\nB');
  });

  test('about is capped at 1200 characters', () => {
    const about = resolvePublicProfileConfig({ publicProfile: { about: 'x'.repeat(1300) } }).about;
    expect(about).toHaveLength(1200);
  });

  it('ignores a non-string about', () => {
    expect(resolvePublicProfileConfig({ publicProfile: { about: 42 } }).about).toBe('');
    expect(resolvePublicProfileConfig({ publicProfile: { about: ['x'] } }).about).toBe('');
  });
});

describe('resolvePublicProfileConfig banner', () => {
  const bannerOf = (publicProfile) => resolvePublicProfileConfig({ publicProfile }).banner;

  test('defaults to gradient / brand for missing or malformed banner shapes', () => {
    const defaults = { mode: 'gradient', gradient: 'brand' };
    expect(bannerOf(undefined)).toEqual(defaults);
    expect(bannerOf({})).toEqual(defaults);
    expect(bannerOf({ banner: null })).toEqual(defaults);
    expect(bannerOf({ banner: 'image' })).toEqual(defaults);
    expect(bannerOf({ banner: ['image'] })).toEqual(defaults);
    expect(bannerOf({ banner: { mode: 'video', gradient: 'neon' } })).toEqual(defaults);
  });

  test('accepts image mode and every curated gradient', () => {
    expect(bannerOf({ banner: { mode: 'image', gradient: 'forest' } }))
      .toEqual({ mode: 'image', gradient: 'forest' });
    for (const gradient of ['brand', 'midnight', 'forest', 'sunset', 'ocean']) {
      expect(bannerOf({ banner: { mode: 'gradient', gradient } }).gradient).toBe(gradient);
    }
  });

  test('keeps a valid mode while falling back an unknown gradient, and vice versa', () => {
    expect(bannerOf({ banner: { mode: 'image', gradient: 'chartreuse' } }))
      .toEqual({ mode: 'image', gradient: 'brand' });
    expect(bannerOf({ banner: { mode: 123, gradient: 'ocean' } }))
      .toEqual({ mode: 'gradient', gradient: 'ocean' });
  });
});
