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

  test('about is trimmed and CRLF is normalised to LF', () => {
    expect(resolvePublicProfileConfig({ publicProfile: { about: '  We teach.\r\nWe care.  ' } }).about)
      .toBe('We teach.\nWe care.');
    expect(resolvePublicProfileConfig({ publicProfile: { about: 'a\rb' } }).about).toBe('a\rb');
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
