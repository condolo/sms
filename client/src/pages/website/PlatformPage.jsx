import { Helmet } from 'react-helmet-async';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import { ArrowRight } from 'lucide-react';
import { fadeUp, stagger, VP } from '@/utils/animations';
import { ECOSYSTEM_NODES } from '@/data/landingData';
import PublicNav from '@/components/landing/PublicNav';
import PublicFooter from '@/components/landing/PublicFooter';
import BreadcrumbSchema from '@/components/landing/BreadcrumbSchema';

const CURRICULUM = ['CBC', 'CAIE', 'IB', 'British', 'American', 'WASSCE', 'Custom'];

const FLOW = [
  'Student enrolled',
  'Assigned to class',
  'Attendance recorded daily',
  'Grades entered per assessment',
  'Report card auto-generated',
  'Parent notified via portal',
  'Fee statement issued',
  'M-Pesa payment reconciled',
];

const MODULES = {
  // Academic
  'Students':        'Complete student profiles — personal details, admission number, class, stream, photo, and full academic history in one record.',
  'Teachers':        'Full staff directory — contact details, subject and class assignments, and qualification records. Add one teacher or import an entire staff list via CSV.',
  'Classes':         'Class and stream setup with section management and capacity tracking — the structural backbone attendance, timetable, and grades all build on.',
  'Attendance':      'Daily and per-period register marking on any device in under 90 seconds. Absent students trigger parent notifications automatically.',
  'Grades & Exams':  'Assessment entry against curriculum criteria (CBC, CAIE, IB, WASSCE, custom). Totals, averages, and grades calculated automatically.',
  'Report Cards':    'Auto-generated from grade data. Marks are reviewed and approved before a report publishes: Teacher → Reviewer approval → Principal → Parent Portal. SHA-256 signed with QR verification — an immutable, term-by-term academic archive, permanent and attributable.',
  'Timetable':       'Drag-and-drop timetable builder with clash detection and colour per subject. One lesson can serve several classes, and part-time learners get their own sessions, evenings and weekends included.',
  'Subjects':        'Curriculum mapping per class, stream, and year group. Subjects link to assessments, grading schemes, and syllabus coverage.',
  'Lesson Plan':     'Lesson planning linked to schemes of work and CBC/CAIE objectives. Syllabus coverage tracked live — no notebook required.',
  'E-Learning':      'Lessons, notes, videos, and assignments published online. Student progress tracked per module. Feeds directly into Grades.',
  'Growth Profile':  'Digital student portfolio tracking co-curricular achievements, competencies, and development across the full school journey.',
  'Weekly Snapshot': 'One-page weekly rollup per student — attendance, behaviour, and academic activity, with medical details auto-redacted by role. Downloadable as a PDF for parents.',
  'Admissions':      'Kanban pipeline from enquiry to enrolled. Offer tracking, waiting list management, and automatic student record creation on enrolment.',
  // Operations
  'Finance':         'Full school finance: fee structures and invoices, M-Pesa STK Push and Paybill reconciliation, other income, expenses with approvals, budgets, bank and M-Pesa statement matching, and reports.',
  'HR':              'Recruitment from vacancy to hire, staff records, leave requests, and payroll with Kenyan statutory deductions. Leave balances updated automatically on approval.',
  'Library':         'Book catalogue, member management, borrowing records, and overdue alerts. No separate system needed.',
  'Hostel':          'Boarder records, room allocation, and term boarding fee management integrated with the Finance module.',
  'Transport':       'Route management, vehicle allocation, and student transport records. Parents can see route status through the portal.',
  'Events':          'School calendar with audience targeting — notices to parents, staff, or the whole school. Links to Messages and Finance for fee deadlines.',
  'Messages':        'Structured institutional messaging between staff. Replaces informal WhatsApp for school communications with a permanent audit trail.',
  'Behaviour':       'Incident logging and merit/demerit points (BPS) with configurable categories and House standings — a permanent, attributable record for every entry.',
  'Student Council': 'A student feedback desk overseen by a staff patron: suggestions and grievances (with anonymous posting), safety concerns escalated straight to staff, and council elections counted automatically.',
  'Resources':       "Shared links, policies, and downloads staff and parents can reach in one place — the school's own quick-reference library.",
  'Medical Centre':  'Student medical profiles, clinic visit history, and teacher-visible condition alerts — allergies, asthma, epilepsy — without exposing the full record.',
  'Inventory':       'Stock tracking with a full movement ledger and a configurable requisition-to-procurement approval chain, from ICT equipment to cleaning supplies.',
  // Insights
  'Analytics':       'Live director dashboard: attendance rates, fee collection velocity, academic performance trends, and staff metrics — no spreadsheet required.',
  'Reports':         'School-wide reports with separate attendance, finance, behaviour and enrolment tabs — each granted by role — exportable to CSV.',
  // Portals
  'Student Portal':  'Student access to timetable, grades, assignments, fee balance, and school notices. Available on any device.',
  'Parent Portal':   'Live attendance, grades, fee statements, M-Pesa receipts, and school announcements — updated as data is entered, not at end of term.',
};

const GROUPS = [
  { label: 'Academic',   nodes: ['Students', 'Teachers', 'Classes', 'Attendance', 'Grades & Exams', 'Report Cards', 'Timetable', 'Subjects', 'Lesson Plan', 'E-Learning', 'Growth Profile', 'Weekly Snapshot', 'Admissions'] },
  { label: 'Operations', nodes: ['Finance', 'HR', 'Library', 'Hostel', 'Transport', 'Events', 'Messages', 'Behaviour', 'Student Council', 'Resources', 'Medical Centre', 'Inventory'] },
  { label: 'Insights',   nodes: ['Analytics', 'Reports'] },
  { label: 'Portals',    nodes: ['Student Portal', 'Parent Portal'] },
];

// Derived from GROUPS itself (not ECOSYSTEM_NODES, a different, independently
// curated list) so this page's own "N modules" copy can never drift from what
// it actually lists below — the exact class of bug this was introduced to fix.
const MODULE_COUNT = GROUPS.flatMap(g => g.nodes).length;

export default function PlatformPage() {
  return (
    <div className="min-h-screen bg-white text-slate-900 antialiased">
      <Helmet>
        <title>{`Platform Overview | Msingi — ${MODULE_COUNT} Modules, One Record`}</title>
        <meta name="description" content={`${MODULE_COUNT} connected modules. One institutional record. Attendance, grades, finance, admissions, report cards, and parent portals — all connected.`} />
        <link rel="canonical" href="https://msingi.io/platform-overview" />
        <meta property="og:title" content={`Msingi Platform — ${MODULE_COUNT} Modules, One Record`} />
        <meta property="og:url" content="https://msingi.io/platform-overview" />
      </Helmet>

      <BreadcrumbSchema items={[{ name: 'Platform', href: '/platform-overview' }]} />
      <PublicNav />

      <main>
        {/* Hero */}
        <section className="pt-32 pb-20 bg-slate-950">
          <div className="max-w-4xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" animate="visible" variants={stagger(0.08)}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-500 mb-6">Platform Overview</motion.p>
              <motion.h1 variants={fadeUp} className="font-['Crimson_Pro'] text-4xl sm:text-5xl lg:text-[56px] font-bold tracking-tighter text-white leading-[1.06] mb-6">
                {MODULE_COUNT} modules. One record.{' '}
                <span className="text-slate-400">No reconciliation.</span>
              </motion.h1>
              <motion.p variants={fadeUp} className="text-lg text-slate-400 leading-relaxed max-w-2xl mb-10">
                Every module connects to the same institutional record. Data entered once appears everywhere it needs to be — without re-entry, without reconciliation, without a spreadsheet to bridge the gap.
              </motion.p>
              <motion.div variants={fadeUp} className="flex flex-col sm:flex-row gap-3">
                <Link to="/contact" className="inline-flex items-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-semibold text-slate-900 hover:bg-slate-100 transition-all">
                  Book a Demo <ArrowRight size={14} />
                </Link>
                <Link to="/pricing" className="inline-flex items-center gap-2 rounded-xl border border-slate-700 px-6 py-3 text-sm font-semibold text-slate-300 hover:border-slate-500 hover:text-white transition-all">
                  See Pricing
                </Link>
              </motion.div>
            </motion.div>
          </div>
        </section>

        {/* Module groups */}
        <section className="relative py-20 bg-white border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute -top-24 -left-24 w-96 h-96 bg-slate-100/50 rounded-full blur-3xl" />
            <div className="absolute bottom-0 right-0 w-96 h-96 bg-blue-50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-6xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">{MODULE_COUNT} modules</motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-2xl font-bold text-slate-900 mb-12">Organised across four functional areas.</motion.h2>
              <div className="grid sm:grid-cols-2 gap-8">
                {GROUPS.map(group => (
                  <motion.div key={group.label} variants={fadeUp}>
                    <p className="text-xs font-bold uppercase tracking-widest text-slate-400 mb-5">{group.label}</p>
                    <ul className="space-y-4">
                      {group.nodes.map(n => {
                        const node = ECOSYSTEM_NODES.find(x => x.label === n);
                        return (
                          <li key={n} className="flex items-start gap-3">
                            {node && (
                              <span className={`w-6 h-6 rounded-md ${node.color} flex items-center justify-center flex-shrink-0 mt-0.5`}>
                                <node.Icon size={11} className="text-white" />
                              </span>
                            )}
                            <div>
                              <p className="text-sm font-semibold text-slate-900">{n}</p>
                              {MODULES[n] && <p className="text-xs text-slate-500 leading-relaxed mt-0.5">{MODULES[n]}</p>}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </motion.div>
                ))}
              </div>
            </motion.div>
          </div>
        </section>

        {/* How it connects */}
        <section className="relative py-20 bg-slate-50 border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 right-1/4 w-96 h-96 bg-slate-200/60 rounded-full blur-3xl" />
            <div className="absolute -bottom-24 -left-24 w-96 h-96 bg-blue-100/50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-4xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">How it connects</motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-2xl font-bold text-slate-900 mb-10">One connected chain. No manual handoff.</motion.h2>
              <div className="flex flex-wrap gap-0">
                {FLOW.map((step, i) => (
                  <motion.div key={i} variants={fadeUp} className="flex items-center gap-0">
                    <div className="bg-white border border-slate-200 rounded-xl px-4 py-2.5 text-sm font-medium text-slate-700 whitespace-nowrap">
                      {step}
                    </div>
                    {i < FLOW.length - 1 && (
                      <ArrowRight size={14} className="text-slate-300 mx-1 flex-shrink-0" />
                    )}
                  </motion.div>
                ))}
              </div>
            </motion.div>
          </div>
        </section>

        {/* Curriculum */}
        <section className="relative py-20 bg-white border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute -top-24 -left-24 w-96 h-96 bg-slate-100/50 rounded-full blur-3xl" />
            <div className="absolute bottom-0 right-0 w-96 h-96 bg-blue-50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-4xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">Curriculum support</motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-2xl font-bold text-slate-900 mb-6">Built for every curriculum your school runs.</motion.h2>
              <motion.p variants={fadeUp} className="text-slate-500 mb-8 max-w-xl">No customisation fee. No separate module. Every supported curriculum is built into the academic engine from day one.</motion.p>
              <motion.div variants={fadeUp} className="flex flex-wrap gap-3">
                {CURRICULUM.map(c => (
                  <span key={c} className="px-4 py-2 border border-slate-200 rounded-xl text-sm font-semibold text-slate-700 bg-slate-50">{c}</span>
                ))}
              </motion.div>
            </motion.div>
          </div>
        </section>

        {/* CTA */}
        <section className="py-20 bg-slate-950">
          <div className="max-w-2xl mx-auto px-6 lg:px-8 text-center">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-3xl font-bold text-white mb-4">Ready to see it running?</motion.h2>
              <motion.p variants={fadeUp} className="text-slate-400 mb-8">A 30-minute demo shows everything live — your questions, your curriculum, your workflows.</motion.p>
              <motion.div variants={fadeUp} className="flex flex-col sm:flex-row items-center justify-center gap-3">
                <Link to="/contact" className="inline-flex items-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-semibold text-slate-900 hover:bg-slate-100 transition-all">
                  Book a Demo <ArrowRight size={14} />
                </Link>
                <Link to="/pricing" className="inline-flex items-center gap-2 rounded-xl border border-slate-700 px-6 py-3 text-sm font-semibold text-slate-300 hover:border-slate-500 hover:text-white transition-all">
                  See Pricing
                </Link>
              </motion.div>
            </motion.div>
          </div>
        </section>
      </main>

      <PublicFooter />
    </div>
  );
}
