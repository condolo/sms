/* ============================================================
   SchoolPageBanner — shared hero background for the public school
   website (/schools/:slug and /schools/:slug/careers).

   The school chooses either a gradient preset (or its own brand colours)
   or an image in Settings → Public School Page. In image mode the photo
   is masked so it dissolves into the chosen gradient on the left (where
   the title sits), while the scrim layers below keep white text at WCAG
   AA on any photo or light custom brand colour. The image is decorative:
   alt="" and aria-hidden, with a broken-image fallback to the gradient.
   ============================================================ */
import { useEffect, useState } from 'react';
import { bannerGradientCss } from '@/utils/publicBanner.js';

/* Photo fades up from the bottom on phones/tablets (single-column hero) and
   out over the left side on desktop (two-column hero) — see
   .school-banner-photo in index.css. The base gradient stays visible
   underneath as the blend colour. */

export function SchoolBannerBackground({ banner, school }) {
  const [imageFailed, setImageFailed] = useState(false);
  const imageUrl = banner?.imageUrl || '';
  const mode = banner?.mode === 'image' ? 'image' : 'gradient';
  const gradient = banner?.gradient || 'brand';

  useEffect(() => { setImageFailed(false); }, [imageUrl]);

  const showImage = mode === 'image' && Boolean(imageUrl) && !imageFailed;

  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
      {/* Base layer: the chosen gradient / blend colour (also the fallback if an image fails) */}
      <div
        className="absolute inset-0"
        style={{ backgroundImage: bannerGradientCss(gradient, school) }}
      />

      {/* Decorative light blooms add depth to flat gradients */}
      {!showImage && (
        <>
          <div className="absolute -right-24 top-1/2 h-[30rem] w-[30rem] -translate-y-1/2 rounded-full bg-white/10 blur-3xl" />
          <div className="absolute -left-20 bottom-0 h-64 w-64 rounded-full bg-white/5 blur-2xl" />
        </>
      )}

      {/* Dark veil over the pure gradient so even very light brand colours
          still hold white hero text at AA contrast. */}
      <div className="absolute inset-0 bg-slate-950/50" />

      {showImage && (
        <img
          src={imageUrl}
          alt=""
          decoding="async"
          className="school-banner-photo absolute inset-0 h-full w-full object-cover"
          onError={() => setImageFailed(true)}
        />
      )}

      {/* Horizontal + bottom washes:
          - over a pure gradient they deepen the colour behind the title;
          - over a photo they sit above it and blend its left side into the
            gradient, keeping normal white text >= 4.5:1 even on a bright image. */}
      <div className="absolute inset-0 bg-gradient-to-r from-slate-950/75 via-slate-950/50 to-slate-950/15" />
      <div className="absolute inset-0 bg-gradient-to-t from-slate-950/55 via-slate-950/5 to-slate-950/10" />
      {/* Uniform veil over photos at EVERY width: a single-column layout
          (phones/tablets) lets text reach the un-masked right edge, and a
          pure-white photo must still hold 4.5:1 for normal white text. */}
      {showImage && <div className="absolute inset-0 bg-slate-950/30" />}
    </div>
  );
}
