import { useState, useEffect } from 'react';
import { getPlatformSettings } from '@/utils/landingCMS';
import { WA_NUMBER, WA_MESSAGE } from '@/data/landingData';

/**
 * Returns the WhatsApp URL built from the contactPhone stored in Platform Admin
 * (Branding & Settings → WhatsApp / Support Phone).
 * Falls back to the value in landingData.js if settings haven't been saved yet.
 */
export function useWaUrl() {
  const [waUrl, setWaUrl] = useState(`https://wa.me/${WA_NUMBER}?text=${WA_MESSAGE}`);

  useEffect(() => {
    getPlatformSettings().then(settings => {
      const raw = (settings?.contactPhone || '').replace(/\D/g, '');
      if (raw) setWaUrl(`https://wa.me/${raw}?text=${WA_MESSAGE}`);
    }).catch(() => {});
  }, []);

  return waUrl;
}

/** The same phone for a "Call us" link, e.g. "tel:+254739375706". */
export function useTelUrl() {
  const [tel, setTel] = useState(`tel:+${WA_NUMBER}`);
  useEffect(() => {
    getPlatformSettings().then(settings => {
      const raw = (settings?.contactPhone || '').replace(/\D/g, '');
      if (raw) setTel(`tel:+${raw}`);
    }).catch(() => {});
  }, []);
  return tel;
}
