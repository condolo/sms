import { useState } from 'react';
import { editPayload, held } from '@/utils/editChanges.js';

/* An edit form that cannot undo someone else's work (v5.325.0): it sends only what
   this person changed, plus what those fields held when they opened it (`_base`).
   See server/utils/edit-clash.js.

   record  the record as loaded          toForm  record → form values
   load    re-reads the record           send    (field, form value) → value to save
   keys    { formField: [record fields that hold it, first found wins] } */
export function useSafeEdit({ record, toForm, load, send = (_k, v) => v, keys = {} }) {
  const [opened, setOpened] = useState(record);
  const [form, setForm]     = useState(() => toForm(record));
  const [theirs, setTheirs] = useState(null);
  const [fields, setFields] = useState([]);

  const from = k => keys[k] ?? [k];
  const raw  = (r, k) => held(r, k, keys);

  /** What to save, or null when nothing was changed. */
  const payload = () => editPayload({ opened, form, toForm, send, keys });

  /** Call with a failed save. Returns the message to show, or null when the choice panel says it all. */
  async function failed(err, fallback) {
    const names = err?.code === 'EDIT_CLASH' ? err.extra?.error?.fields ?? [] : [];
    if (!names.length) return err?.message ?? fallback;
    const now = (await load().catch(() => null))?.data;
    if (!now) return 'Someone else changed the same details and the latest could not be loaded. Nothing was saved. Close this form, open it again and make your change.';
    setTheirs(now);
    setFields(names);
    return null;
  }

  /** Rows for <EditClash>. show(field, value) gives the text for a value. */
  function rows(labels, show = (_k, v) => v) {
    if (!theirs) return [];
    const other = toForm(theirs);
    return fields.map(k => {
      const inForm = k in form;
      const done = () => {
        setOpened(o => ({ ...o, ...Object.fromEntries(from(k).map(f => [f, theirs[f]])) }));
        setFields(f => f.filter(x => x !== k));
      };
      return {
        id: k, label: labels[k] ?? k,
        theirs: show(k, inForm ? other[k] : raw(theirs, k)),
        mine:   show(k, inForm ? form[k] : raw(opened, k)),
        onMine: done,
        onTheirs: () => { if (inForm) setForm(f => ({ ...f, [k]: other[k] })); done(); },
      };
    });
  }

  function start(r) { setOpened(r); setForm(toForm(r)); setTheirs(null); setFields([]); }

  return { form, setForm, start, payload, failed, rows };
}
