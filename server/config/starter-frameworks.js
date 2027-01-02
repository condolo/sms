'use strict';
/* Starter role expectations (v5.358.0). Ideas to copy and edit: a school uses none of
   them until someone publishes its own copy. Three to six short expectations each.
   kind: counted (a fair count), described (judged in words), growth (learning). */
// Records that fit each group (v5.359.0, utils/staff-records.js). Payments are context for finance staff, never a target.
const RECORDS = {
  teaching: ['topics', 'plans', 'marks', 'workload', 'registers', 'cover', 'duties'], leaders: ['workload', 'duties'],
  administration: ['admissions'], finance: ['payments'], laboratory: ['inventory'], drivers: ['transport'],
};
const S = (key, name, staffTypes, areas) => ({
  key, name, staffTypes, responsibilities: [], checkInWeeks: 12, records: [...(RECORDS[key] || []), 'leave', 'certificates'],
  areas: areas.map(([area, ...items]) => ({ name: area, items: items.map(([title, kind, outcome]) => ({ title, kind, outcome })) })),
});

module.exports = [
  S('teaching', 'Teaching', ['teacher'], [
    ['Planning and teaching', ['Lessons are planned and topics are covered', 'counted', 'Students reach the topics planned for the term'], ['Lessons engage every student', 'described', 'Students take part and understand what they are learning']],
    ['Assessment', ['Marks and feedback are given on time', 'counted', 'Students know how to improve']],
    ['Student care', ['Students are known and supported', 'described', 'Concerns are noticed early and passed on']],
    ['Teamwork and growth', ['Works well with colleagues', 'described', 'Ideas and resources are shared'], ['Learns something new for the classroom', 'growth', 'One new skill or approach tried and discussed']],
  ]),
  S('leaders', 'Academic leaders', ['principal', 'deputy_principal', 'section_head'], [
    ['Team support', ['Teachers are supported and listened to', 'described', 'Staff know where to get help'], ['Promised support is delivered', 'counted', 'Training, time and equipment agreed are given']],
    ['Curriculum and standards', ['Teaching plans are on track', 'counted', 'Departments know what is behind and why'], ['Decisions are fair and explained', 'described', 'Staff understand the reasons']],
    ['Growth', ['Helps others to lead', 'growth', 'A colleague takes on something new']],
  ]),
  S('administration', 'Administration', ['admissions_officer', 'receptionist', 'secretary'], [
    ['Service to families', ['Families get a clear and courteous answer', 'described', 'Questions are settled without repeat visits']],
    ['Accuracy and records', ['Records are complete and correct', 'described', 'Others can rely on what is recorded'], ['Enquiries are followed up', 'counted', 'No family is left waiting']],
    ['Growth', ['Learns a new part of the office', 'growth', 'Can cover for a colleague']],
  ]),
  S('finance', 'Finance', ['finance'], [
    ['Accuracy and controls', ['Entries are correct and supported', 'described', 'Each entry has its receipt or document'], ['Month-end work is on time', 'counted', 'Leaders have figures they can use']],
    ['Service', ['Parents and staff get clear help', 'described', 'Balances and payments are explained']],
    ['Growth', ['Improves one finance process', 'growth', 'Work is quicker or safer']],
  ]),
  S('hr', 'HR', ['hr'], [
    ['Staff support', ['Staff get timely and kind help', 'described', 'Questions about leave and pay are settled']],
    ['Fair process and records', ['Process is fair and the same for everyone', 'described', 'Decisions can be explained'], ['Staff records are complete', 'counted', 'Contracts and documents are in place']],
    ['Growth', ['Learns something that helps staff', 'growth', 'One improvement staff can see']],
  ]),
  S('ict', 'ICT', ['ict', 'it_support'], [
    ['Reliability', ['Equipment and network are ready for lessons', 'described', 'Lessons are not held up']],
    ['Response', ['Requests are answered and followed up', 'counted', 'Staff know what is happening']],
    ['Helping others', ['Shows colleagues how to use tools', 'growth', 'Staff need less help over time']],
  ]),
  S('laboratory', 'Laboratory', ['lab_technician'], [
    ['Safety', ['Practicals are set up safely', 'described', 'Risks are checked beforehand']],
    ['Preparation and stock', ['Materials are ready on time', 'counted', 'Practicals go ahead as planned'], ['Stock is cared for and recorded', 'described', 'Shortages are seen early']],
    ['Growth', ['Learns a new practical or technique', 'growth', 'Can support more lessons']],
  ]),
  S('drivers', 'Drivers', ['driver'], [
    ['Safe driving', ['Drives safely and follows the rules', 'described', 'Children travel safely']],
    ['Vehicle care', ['Daily vehicle checks are done', 'counted', 'Faults are reported early']],
    ['Routes and conduct', ['Routes run on time', 'counted', 'Families know when to expect the bus'], ['Is courteous to children and parents', 'described', 'Families trust the service']],
  ]),
  S('facilities', 'Cleaning and facilities', ['cleaner', 'support_staff'], [
    ['Cleanliness', ['Areas are clean and ready', 'described', 'Rooms are ready before they are needed']],
    ['Safety', ['Hazards are dealt with or reported', 'described', 'Nobody is hurt by something already seen']],
    ['Equipment', ['Tools and materials are looked after', 'described', 'Equipment lasts and is easy to find']],
  ]),
  S('security', 'Security and support', ['security'], [
    ['Alertness', ['The gate and grounds are watched', 'described', 'Only the right people come in']],
    ['Courtesy', ['Visitors are met politely', 'described', 'Visitors feel welcome and know where to go']],
    ['Procedure', ['Handover notes are complete', 'counted', 'The next shift knows what happened']],
  ]),
];
