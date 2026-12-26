/* Public school page banner helpers (2026-12).

   Mirrors server/utils/admission-requirements.js's banner resolver so the
   Settings preview and the public page cannot disagree about what a saved
   config renders as. The gradient presets are plain CSS strings applied via
   inline style (not Tailwind classes) so the Settings swatches, the mini
   preview and the real hero all share one source of truth. */

export const DEFAULT_BANNER_IMAGE = '/images/school-banner-campus.jpg';

/* Curated dark palettes: every stop stays dark enough that white text over
   the shared scrim keeps WCAG AA contrast. `brand` builds its gradient from
   the school's own primary/accent colours at render time. */
export const BANNER_GRADIENTS = [
  {
    key: 'brand',
    label: 'School colours',
    hint: 'Uses your primary and accent colours.',
    css: null,
  },
  {
    key: 'midnight',
    label: 'Midnight',
    hint: 'Deep navy with an indigo glow.',
    css: 'linear-gradient(135deg, #0f172a 0%, #1e1b4b 46%, #3730a3 100%)',
  },
  {
    key: 'forest',
    label: 'Forest',
    hint: 'Evergreen with a teal edge.',
    css: 'linear-gradient(135deg, #052e16 0%, #064e3b 46%, #0f766e 100%)',
  },
  {
    key: 'sunset',
    label: 'Sunset',
    hint: 'Plum fading into warm terracotta.',
    css: 'linear-gradient(135deg, #2e1065 0%, #7f1d1d 52%, #b45309 100%)',
  },
  {
    key: 'ocean',
    label: 'Ocean',
    hint: 'Deep sea blue into cobalt.',
    css: 'linear-gradient(135deg, #082f49 0%, #075985 48%, #1d4ed8 100%)',
  },
];

export const BANNER_GRADIENT_KEYS = new Set(BANNER_GRADIENTS.map((g) => g.key));
export const BANNER_MODES = new Set(['gradient', 'image']);

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function safeHex(value, fallback) {
  return typeof value === 'string' && HEX_COLOR.test(value.trim()) ? value.trim() : fallback;
}

/** Normalise a public page banner payload into one predictable shape. */
export function normalisePublicBanner(raw, imageUrlOverride) {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = BANNER_MODES.has(b.mode) ? b.mode : 'gradient';
  const gradient = BANNER_GRADIENT_KEYS.has(b.gradient) ? b.gradient : 'brand';
  const fromRaw = typeof b.imageUrl === 'string' ? b.imageUrl.trim() : '';
  const override = typeof imageUrlOverride === 'string' ? imageUrlOverride.trim() : '';
  const uploadedImageUrl = override || fromRaw || '';
  return {
    mode,
    gradient,
    uploadedImageUrl,
    imageUrl: uploadedImageUrl || DEFAULT_BANNER_IMAGE,
  };
}

/** CSS background-image value for the chosen gradient preset. */
export function bannerGradientCss(gradient, school) {
  if (gradient === 'brand') {
    const primary = safeHex(school?.primaryColor, '#4f46e5');
    const accent = safeHex(school?.accentColor, '#7c3aed');
    return `linear-gradient(135deg, ${primary} 0%, ${accent} 100%)`;
  }
  const preset = BANNER_GRADIENTS.find((g) => g.key === gradient);
  return preset?.css || 'linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)';
}

/** Compare only the saved form values (mode + gradient), not the image asset. */
export function bannerConfigEqual(a, b) {
  const left = normalisePublicBanner(a);
  const right = normalisePublicBanner(b);
  return left.mode === right.mode && left.gradient === right.gradient;
}
