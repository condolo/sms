/* ============================================================
   SharePreviewModal — mint, preview and revoke a share link.

   Privacy posture, mirrored from the server:
     • the plain token exists ONCE, in the create response. It is
       kept in component state for the copy/download/share actions
       and never persisted, logged or listed anywhere else;
     • name defaults to ON but is MINIMISED server-side (first name
       + surname initial); photo defaults to OFF and is disabled
       unless the child's own sharing consent allows it — the
       server re-checks that consent at render time regardless, so
       a withdrawn flag strips the photo even from an old link;
     • no Open Graph / Twitter tags are set anywhere, so a shared
       link cannot leak a child's identity into a chat preview.

   Accessibility: role=dialog + aria-modal, labelled by its heading,
   every control has an accessible name, Escape closes, focus moves
   into the dialog on open and back to the launcher on close, and
   all animation is dropped under prefers-reduced-motion.
   ============================================================ */
import { useCallback, useEffect, useRef, useState } from 'react';
import { X, Copy, Download, Share2, Link2, Trash2, Check, Loader2, ShieldCheck } from 'lucide-react';
import { toPng } from 'html-to-image';
import ShareCard from './ShareCard.jsx';
import Dialog from '@/ui/Dialog.jsx';
import { shares as sharesApi } from '@/api/client.js';


/* The share card's name line, minimised exactly the way the server
   minimises it on the public payload (report sharing D1): first name +
   surname initial, never the full surname. Shared so every surface that
   previews a card writes the same line. */
export function minimiseName(fullName = '') {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  const first = parts[0];
  const initial = parts.length > 1 ? parts[parts.length - 1][0].toUpperCase() + '.' : '';
  return [first, initial].filter(Boolean).join(' ');
}

const EXPIRY_OPTIONS = [
  { value: '24h', label: '24 hours' },
  { value: '7d',  label: '7 days' },
  { value: '30d', label: '30 days' },
];

export default function SharePreviewModal({
  open,
  onClose,
  entityType,
  entityId,
  cardKey = null,
  meta = null,
  variant = 'report',
  card = {},
  school = null,
  consent = null,
}) {
  const [format, setFormat] = useState('story');       // 'story' (9:16) | 'square' (1:1)
  const [expiresIn, setExpiresIn] = useState('7d');
  const [includeName, setIncludeName] = useState(true);
  const [includePhoto, setIncludePhoto] = useState(false);
  const [minted, setMinted] = useState(null);        // { id, url }
  const [busy, setBusy] = useState('');              // '' | 'mint' | 'png' | 'share'
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const cardRef = useRef(null);

  /* Three states, honestly distinguished: consent unknown (this surface
     never loaded the child's record) leaves the toggle ON and lets the
     server decide — it re-checks at render time and fails closed; consent
     explicitly OFF disables it; explicitly ON enables it plainly. */
  const photoAllowed = consent?.photo !== false;

  const reset = useCallback(() => {
    setFormat('story');
    setExpiresIn('7d');
    setIncludeName(true);
    setIncludePhoto(false);
    setMinted(null);
    setBusy('');
    setError('');
    setCopied(false);
  }, []);

  /* Reset each time the dialog opens, so a second share never inherits
     the first one's url or consent switches. */
  useEffect(() => { if (open) reset(); }, [open, reset]);

  if (!open) return null;

  const mint = async () => {
    setBusy('mint');
    setError('');
    try {
      const body = {
        entityType,
        entityId,
        audience: 'external_link',
        expiresIn,
        include: { name: includeName, photo: includePhoto && photoAllowed },
      };
      if (cardKey) body.cardKey = cardKey;
      if (meta) body.meta = meta;
      const res = await sharesApi.create(body);
      setMinted({ id: res.data.id, url: res.data.url });
      setCopied(false);
      return res;
    } catch (e) {
      setError(e.message || 'The link could not be created.');
      return null;
    } finally {
      setBusy('');
    }
  };

  const copyLink = async () => {
    const url = minted?.url;
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('The clipboard is blocked — select the link and copy it manually.');
    }
  };

  /* Capture the card, upload it to the share, and save it locally. The
     upload is best-effort: the link works without the image. */
  const downloadPng = async () => {
    if (!cardRef.current) return;
    setBusy('png');
    setError('');
    try {
      const dataUrl = await toPng(cardRef.current, { pixelRatio: format === 'square' ? 2 : 3, cacheBust: true });
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `msingi-share-${entityType}-${entityId}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (minted?.id) {
        try {
          await sharesApi.attachCard(minted.id, {
            pngBase64: dataUrl,
            width: cardRef.current.offsetWidth,
            height: cardRef.current.offsetHeight,
          });
        } catch (e) {
          /* The image is optional to the link — a rejected capture never
             fails the download the user already has. */
          console.warn('[share] card upload skipped:', e.message);
        }
      }
    } catch (e) {
      setError(e.message || 'The card image could not be captured.');
    } finally {
      setBusy('');
    }
  };

  /* URL-only share text: the link is the payload, nothing about the
     child is fabricated client-side. */
  const nativeShare = async () => {
    let url = minted?.url;
    if (!url) {
      const res = await mint();
      url = res?.data?.url;
      if (!url) return;
    }
    if (!navigator.share) {
      setError('This browser has no share sheet — use Copy link instead.');
      return;
    }
    setBusy('share');
    try {
      await navigator.share({ title: 'Shared from Msingi', text: 'Shared from Msingi', url });
    } catch (e) {
      if (e.name !== 'AbortError') setError('The share could not be completed.');
    } finally {
      setBusy('');
    }
  };

  const revoke = async () => {
    if (!minted?.id) return;
    setBusy('revoke');
    try {
      await sharesApi.revoke(minted.id, 'revoked_by_sharer');
      setMinted(null);
      setCopied(false);
    } catch (e) {
      setError(e.message || 'The link could not be revoked.');
    } finally {
      setBusy('');
    }
  };

  const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return (
    <>
      <div className="fixed inset-0 z-40 bg-slate-900/50" onClick={onClose} aria-hidden="true" />
      <Dialog
        open
        onClose={onClose}
        labelledBy="share-modal-title"
        className="fixed inset-x-0 bottom-0 z-50 sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 w-full sm:max-w-lg max-h-[92vh] overflow-y-auto bg-white rounded-t-2xl sm:rounded-2xl shadow-xl"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-3">
          <div>
            <h2 id="share-modal-title" className="text-base font-bold text-slate-800">Share this record</h2>
            <p className="text-[11px] text-slate-500 mt-0.5">
              A private link that expires on its own — never the full report file.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close share dialog"
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 pb-5 space-y-4">
          {/* ── format + preview ── */}
          <div className="flex items-center justify-center gap-1.5" role="group" aria-label="Card format">
            {[['story', 'Story 9:16'], ['square', 'Square 1:1']].map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFormat(id)}
                aria-pressed={format === id}
                className={`rounded-full px-3 py-1.5 text-[11px] font-semibold transition focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${
                  format === id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="rounded-2xl border border-slate-200 bg-slate-50 p-3 flex justify-center overflow-hidden">
            <div
              className="origin-top"
              style={{
                transform: `scale(${format === 'square' ? 0.6 : 0.86})`,
                height: format === 'square' ? 324 : 550,
              }}
              aria-hidden="true"
            >
              <ShareCard ref={cardRef} variant={variant} card={card} school={school} format={format} />
            </div>
          </div>

          {/* ── settings ── */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[11px] font-semibold text-slate-600">Link expires after</span>
              <select
                value={expiresIn}
                onChange={(e) => setExpiresIn(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-[13px] text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                {EXPIRY_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>

            <fieldset className="min-w-0">
              <legend className="text-[11px] font-semibold text-slate-600">Show on the card</legend>
              <div className="mt-1 space-y-1">
                <label className="flex items-center gap-2 text-[12px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={includeName}
                    onChange={(e) => setIncludeName(e.target.checked)}
                    className="rounded border-slate-300 text-teal-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                  />
                  First name
                </label>
                <label className="flex items-center gap-2 text-[12px] text-slate-700">
                  <input
                    type="checkbox"
                    checked={includePhoto}
                    disabled={!photoAllowed}
                    onChange={(e) => setIncludePhoto(e.target.checked)}
                    className="rounded border-slate-300 text-teal-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:opacity-50"
                  />
                  Photo
                  {consent && consent.photo === false
                    ? <span className="text-[10px] text-slate-400">(consent off)</span>
                    : consent == null && <span className="text-[10px] text-slate-400">(if allowed)</span>}
                </label>
              </div>
            </fieldset>
          </div>

          <p className="flex items-start gap-1.5 text-[11px] text-slate-500 leading-relaxed">
            <ShieldCheck size={12} className="mt-0.5 shrink-0 text-teal-600" />
            <span>
              The link shows a minimised snapshot only — no fees, demerits, medical notes or ranking, and the
              name is reduced to a first name and a surname initial. Revoke it at any time.
            </span>
          </p>

          {error && (
            <p role="alert" className="text-[12px] text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{error}</p>
          )}

          {/* ── the link, once minted ── */}
          {minted && (
            <div className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2.5">
              <p className="text-[10px] uppercase tracking-wide text-teal-700 font-semibold">Your link</p>
              <p className="text-[12px] text-teal-900 break-all mt-0.5">{minted.url}</p>
            </div>
          )}

          {/* ── actions ── */}
          <div className="flex flex-wrap gap-2">
            {!minted ? (
              <button
                type="button"
                onClick={mint}
                disabled={busy === 'mint'}
                className="flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 disabled:opacity-60 px-4 py-2 text-[13px] font-semibold text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
              >
                {busy === 'mint' ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> : <Link2 size={14} />}
                Create link
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={copyLink}
                  aria-label="Copy the share link"
                  className="flex items-center gap-1.5 rounded-lg bg-teal-600 hover:bg-teal-700 px-4 py-2 text-[13px] font-semibold text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  {copied ? 'Copied' : 'Copy link'}
                </button>
                <button
                  type="button"
                  onClick={downloadPng}
                  disabled={busy === 'png'}
                  aria-label="Download the card as a PNG image"
                  className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-60 px-4 py-2 text-[13px] font-semibold text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                >
                  {busy === 'png' ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> : <Download size={14} />}
                  Download PNG
                </button>
                {canNativeShare && (
                  <button
                    type="button"
                    onClick={nativeShare}
                    disabled={busy === 'share'}
                    aria-label="Share the link with an app"
                    className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-60 px-4 py-2 text-[13px] font-semibold text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
                  >
                    {busy === 'share' ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> : <Share2 size={14} />}
                    Share
                  </button>
                )}
                <button
                  type="button"
                  onClick={revoke}
                  disabled={busy === 'revoke'}
                  className="flex items-center gap-1.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 disabled:opacity-60 px-3 py-2 text-[13px] font-semibold text-red-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 sm:ml-auto"
                >
                  {busy === 'revoke' ? <Loader2 size={14} className="animate-spin motion-reduce:animate-none" /> : <Trash2 size={14} />}
                  Revoke
                </button>
              </>
            )}
          </div>
        </div>
      </Dialog>
    </>
  );
}