/* <option>s for a "choose a teacher" list, from teachersApi.list({ withTeaching: 'true' }).
   Teaching staff first; everyone else under "Other staff", so a deputy or an intern
   can still be chosen. Rule: server/utils/teaching-staff.js. */
export default function StaffOptions({ staff, valueOf, labelOf = t => `${t.firstName ?? ''} ${t.lastName ?? ''}`.trim() }) {
  const opt = t => <option key={valueOf(t)} value={valueOf(t)}>{labelOf(t)}</option>;
  const others = staff.filter(t => t.teaching === false);
  const teachers = staff.filter(t => t.teaching !== false);
  if (!others.length) return <>{teachers.map(opt)}</>;
  return (
    <>
      {teachers.length > 0 && <optgroup label="Teachers">{teachers.map(opt)}</optgroup>}
      <optgroup label="Other staff">{others.map(opt)}</optgroup>
    </>
  );
}
