/* Display labels for the free-form curriculum codes stored on a school
   (e.g. 'cbc', '8-4-4', 'igcse'). Unknown codes fall back to a cleaned,
   capitalised version of the code itself. */
const CURRICULUM_LABELS = {
  cbc: 'CBC',
  '8-4-4': '8-4-4',
  kcse: 'KCSE',
  igcse: 'IGCSE',
  caie: 'CAIE',
  ib: 'IB',
  british: 'British',
  american: 'American',
  montessori: 'Montessori',
  ace: 'ACE',
};

export function curriculumLabel(code) {
  const key = String(code ?? '').trim().toLowerCase();
  return CURRICULUM_LABELS[key]
    || key.replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}
