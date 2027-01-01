/**
 * Msingi — Homepage (Website v2)
 * Narrative-first: purpose → morning hook → platform → solutions → pricing → trust → CTA
 */
import { useState, useEffect, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowRight, CheckCircle2, ChevronRight,
  Globe, Layers, Lock, ShieldCheck, Menu, X,
} from 'lucide-react';
import { ECOSYSTEM_NODES, PARTNER_SCHOOLS, SCHOOL_VALUES } from '@/data/landingData';
import { EASE, fadeUp, stagger, VP } from '@/utils/animations';
import { schoolPortalUrl, storeSchoolSlug } from '@/utils/schoolDetect.js';
import { getLandingCMS } from '@/utils/landingCMS';
import { CMS_DEFAULTS } from '@/data/landingData';
import PublicNav    from '@/components/landing/PublicNav';
import PublicFooter from '@/components/landing/PublicFooter';
import DeviceMockup from '@/components/landing/DeviceMockup';
import LogoMarquee  from '@/components/landing/LogoMarquee';
import PlansSection    from '@/components/landing/PlansSection';
import ReferAndEarnSection from '@/components/landing/ReferAndEarnSection';
import ModulePreviewPanel from '@/components/landing/ModulePreviewPanel';

const MORNING_MOMENTS = [
  { time: '6:45 AM', action: 'The term register is already updated.' },
  { time: '7:02 AM', action: 'Attendance marks begin arriving from classrooms.' },
  { time: '7:18 AM', action: 'Three fee payments reconcile automatically from M-Pesa.' },
  { time: '7:31 AM', action: 'The CBC report card drafts are ready for teacher review.' },
  { time: '7:45 AM', action: 'The principal opens one dashboard. The school is visible.' },
];

const TRUST_SIGNALS = [
  '99.9% uptime SLA',
  'Automated daily backups',
  'Full audit trail on all actions',
  'Tenant data isolation',
  'RBAC at API layer',
  'Immutable academic records',
  'M-Pesa STK Push & Paybill',
  'African data residency',
];

const INFRA_PILLARS = [
  {
    Icon: Layers,
    title: 'Tenant isolation',
    desc: "Every school's data is architecturally isolated at the database layer. No cross-tenant reads. No data bleed.",
  },
  {
    Icon: ShieldCheck,
    title: 'Role-based governance',
    desc: 'Granular, per-module permissions enforced server-side. Teachers see their classes. Parents see their children.',
  },
  {
    Icon: Lock,
    title: 'Permanent audit trail',
    desc: 'Every login, grade entry, payment, and approval is permanently logged with attribution, timestamp, and context.',
  },
  {
    Icon: Globe,
    title: 'Multi-curriculum native',
    desc: 'CBC, CAIE, IB, British, American, and custom frameworks — built into the academic engine from day one.',
  },
];

const STAKEHOLDERS = [
  { role: 'Principals',      href: '/solutions/principal',  line: 'One dashboard. Every department. Real time.' },
  { role: 'Teachers',        href: '/solutions/teacher',    line: 'Mark attendance in 90 seconds. Grade faster.' },
  { role: 'Finance officers',href: '/solutions/finance',    line: 'Fees, expenses, budgets and bank matching in one module.' },
  { role: 'Parents',         href: '/solutions/parent',     line: 'Know how your child is doing before report day.' },
  { role: 'Admissions',      href: '/solutions/admissions', line: 'From enquiry to enrolled in one workflow.' },
];

const SOFTWARE_SCHEMA = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareApplication',
  name: 'Msingi ERP',
  applicationCategory: 'EducationalApplication',
  operatingSystem: 'All',
  url: 'https://msingi.io',
  description: 'School management platform for African schools — attendance, grades, M-Pesa fees, school finance and budgets, admissions, report cards, and parent portals in one connected system.',
  offers: [
    { '@type': 'Offer', name: 'Base',           price: '250.00', priceCurrency: 'KES', description: 'KSh 250 per student per term — full admin & teacher access' },
    { '@type': 'Offer', name: 'Student Portal', price: '300.00', priceCurrency: 'KES', description: 'KSh 300 per student per term — adds student portal' },
    { '@type': 'Offer', name: 'Family Portal',  price: '350.00', priceCurrency: 'KES', description: 'KSh 350 per student per term — adds parent portal' },
  ],
  audience: { '@type': 'EducationalAudience', educationalRole: 'administrator' },
  provider: {
    '@type': 'Organization',
    name: 'Msingi',
    url: 'https://msingi.io',
    logo: 'https://msingi.io/favicon.svg',
    email: 'support@msingi.io',
    areaServed: ['KE', 'UG', 'TZ', 'RW'],
    founder: { '@type': 'Person', name: 'Collins Ndolo' },
  },
};

const ORG_SCHEMA = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'Msingi ERP',
  alternateName: 'Msingi',
  url: 'https://msingi.io',
  sameAs: [
    'https://www.linkedin.com/company/msingi-erp/',
    'https://www.facebook.com/msingierp',
    'https://www.instagram.com/msingi_erp/',
    'https://www.youtube.com/@MsingiERP',
  ],
  logo: 'https://msingi.io/favicon.svg',
  email: 'support@msingi.io',
  description: 'School management platform built for East African schools — CBC, CAIE, IB, M-Pesa, attendance, grades, admissions, and parent portals in one institution-grade system.',
  areaServed: ['Kenya', 'Uganda', 'Tanzania', 'Rwanda'],
  founder: { '@type': 'Person', name: 'Collins Ndolo', jobTitle: 'Founder' },
  contactPoint: {
    '@type': 'ContactPoint',
    contactType: 'sales',
    email: 'support@msingi.io',
    availableLanguage: ['English', 'Swahili'],
  },
};

export default function Landing() {
  const [cms,          setCms]          = useState(CMS_DEFAULTS);
  const [activeModule, setActiveModule] = useState(null);
  const [activeMoment, setActiveMoment] = useState(0);

  const closePanel = useCallback(() => setActiveModule(null), []);

  useEffect(() => {
    getLandingCMS().then(c => setCms(c));
  }, []);

  // Cycle through morning moments
  useEffect(() => {
    const id = setInterval(() => setActiveMoment(i => (i + 1) % MORNING_MOMENTS.length), 2800);
    return () => clearInterval(id);
  }, []);

  function goToSchool(slug) {
    storeSchoolSlug(slug);
    window.open(schoolPortalUrl(slug), '_blank', 'noopener,noreferrer');
  }

  return (
    <div className="min-h-screen bg-white text-slate-900 antialiased">
      <Helmet>
        <title>Msingi ERP | School Management Platform Built for Africa</title>
        <meta name="description" content="The school management platform built for Africa — by someone who taught here. CBC, CAIE, IB, M-Pesa, attendance, grades, report cards, and parent portals in one connected system." />
        <meta name="keywords" content="school management system Africa, school ERP Kenya, CBC school software, M-Pesa school fees, school management Kenya, school ERP Uganda Tanzania, student portal Africa, school admissions software" />
        <link rel="canonical" href="https://msingi.io/" />
        <meta property="og:type"        content="website" />
        <meta property="og:url"         content="https://msingi.io/" />
        <meta property="og:title"       content="Msingi ERP | School Management Platform Built for Africa" />
        <meta property="og:description" content="The school management platform built for Africa — by someone who taught here. CBC, CAIE, IB, M-Pesa, attendance, grades, and parent portals in one system." />
        <meta property="og:image"       content="https://msingi.io/images/og-landing.png" />
        <meta property="og:site_name"   content="Msingi ERP" />
        <meta name="twitter:card"        content="summary_large_image" />
        <meta name="twitter:title"       content="Msingi ERP | School Management Platform Built for Africa" />
        <meta name="twitter:description" content="CBC, CAIE, IB, M-Pesa, attendance, grades, report cards, and parent portals in one connected school platform." />
        <meta name="twitter:image"       content="https://msingi.io/images/og-landing.png" />
        <script type="application/ld+json">{JSON.stringify(SOFTWARE_SCHEMA)}</script>
        <script type="application/ld+json">{JSON.stringify(ORG_SCHEMA)}</script>
      </Helmet>

      {activeModule && (
        <ModulePreviewPanel node={activeModule} onClose={closePanel} onNavigate={setActiveModule} />
      )}

      <PublicNav />

      <main>

        {/* ══ 1. HERO ══════════════════════════════════════════════════════════ */}
        <section className="relative pt-32 pb-20 bg-slate-950 overflow-hidden">
          {/* Subtle background texture */}
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 left-1/4 w-96 h-96 bg-slate-800/20 rounded-full blur-3xl" />
            <div className="absolute bottom-0 right-1/4 w-96 h-96 bg-slate-900/40 rounded-full blur-3xl" />
          </div>

          <div className="relative max-w-7xl mx-auto px-6 lg:px-8">
            <div className="grid lg:grid-cols-2 gap-14 lg:gap-10 items-start">

              {/* Left: headline + copy + CTAs */}
              <motion.div initial="hidden" animate="visible" variants={stagger(0.07)}
                className="min-w-0 text-center lg:text-left">

                <motion.h1 variants={fadeUp}
                  className="font-['Crimson_Pro'] text-4xl sm:text-5xl lg:text-7xl font-bold text-white leading-[1.08] mb-7">
                  One student record.
                  <br />
                  <span className="text-slate-400">Admission to report card.</span>
                </motion.h1>

                <motion.p variants={fadeUp} className="text-xl sm:text-2xl text-slate-400 max-w-xl mx-auto lg:mx-0 leading-relaxed mb-10">
                  Attendance, grades, fees and report cards all draw from the same student record — graded against CBC, CAIE or IB, fees reconciled through M-Pesa, nothing re-typed between systems.
                </motion.p>

                <motion.div variants={fadeUp} className="flex flex-col sm:flex-row items-center justify-center lg:justify-start gap-3">
                  <Link to="/contact"
                    className="group inline-flex items-center gap-2 rounded-xl bg-amber-600 px-7 py-3.5 text-sm font-semibold text-white hover:bg-amber-500 transition-all shadow-lg shadow-amber-900/30">
                    Book a 30-min session
                    <ArrowRight size={15} className="group-hover:translate-x-0.5 transition-transform" />
                  </Link>
                  <button onClick={() => goToSchool('demo')}
                    className="inline-flex items-center gap-2 rounded-xl border border-slate-700 px-7 py-3.5 text-sm font-semibold text-slate-300 hover:border-slate-500 hover:text-white transition-all">
                    Explore the platform
                    <ChevronRight size={15} className="text-slate-600" />
                  </button>
                </motion.div>
              </motion.div>

              {/* Right: angled laptop + tablet — a school's live view of Msingi */}
              <motion.div
                initial={{ opacity: 0, y: 32, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.9, delay: 0.3, ease: EASE }}
                className="min-w-0 overflow-hidden pb-10 pl-6 sm:pl-10">
                <DeviceMockup />
                <p className="text-xs text-slate-600 mt-3 pl-6 sm:pl-10">Illustrative preview — not a real school's data.</p>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ══ 2. MORNING NARRATIVE ════════════════════════════════════════════ */}
        <section className="relative py-20 bg-white border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute -top-24 -left-24 w-96 h-96 bg-slate-100/50 rounded-full blur-3xl" />
            <div className="absolute bottom-0 right-0 w-96 h-96 bg-blue-50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-6xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">
                A new term begins
              </motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 leading-tight mb-10">
                Before the first student arrives,<br />
                <span className="text-slate-400">Msingi has already done its work.</span>
              </motion.h2>
            </motion.div>

            <div className="grid lg:grid-cols-2 gap-12 lg:gap-16 items-start">
              {/* Animated timeline */}
              <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger(0.08)}
                className="space-y-3">
                {MORNING_MOMENTS.map((m, i) => (
                  <motion.div key={i} variants={fadeUp}
                    onClick={() => setActiveMoment(i)}
                    className={`flex gap-4 p-4 rounded-xl cursor-pointer transition-all duration-300 ${
                      activeMoment === i
                        ? 'bg-slate-900 border border-slate-700'
                        : 'bg-slate-50 border border-slate-100 hover:bg-slate-100'
                    }`}>
                    <span className={`text-xs font-mono font-semibold flex-shrink-0 mt-0.5 ${
                      activeMoment === i ? 'text-amber-400' : 'text-slate-400'
                    }`}>
                      {m.time}
                    </span>
                    <p className={`text-base leading-snug ${
                      activeMoment === i ? 'text-white font-medium' : 'text-slate-600'
                    }`}>
                      {m.action}
                    </p>
                  </motion.div>
                ))}
              </motion.div>

              {/* Narrative text */}
              <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}
                className="space-y-5 text-lg text-slate-600 leading-relaxed">
                <motion.p variants={fadeUp}>
                  Every morning, before the first lesson begins, a school leader is already making dozens of decisions. Admissions. Attendance. Parent queries. Teacher coverage. Fee balances.
                </motion.p>
                <motion.p variants={fadeUp}>
                  The information needed to make those decisions exists — in registers, in spreadsheets, in WhatsApp threads, in the finance office. It exists everywhere except where it needs to be: in one place, in real time.
                </motion.p>
                <motion.p variants={fadeUp}>
                  Msingi is that one place.
                </motion.p>
                <motion.div variants={fadeUp}>
                  <Link to="/why"
                    className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-900 hover:text-amber-600 transition-colors">
                    Read why we built it <ArrowRight size={13} />
                  </Link>
                </motion.div>
              </motion.div>
            </div>
          </div>
        </section>

        {/* ══ 3. PLATFORM — MODULE ECOSYSTEM ═════════════════════════════════ */}
        <section id="platform" className="py-24 sm:py-32 bg-slate-950 overflow-hidden">
          <div className="max-w-7xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()} className="mb-16">
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-500 mb-4">
                Platform
              </motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-3xl sm:text-4xl font-bold tracking-tight text-white mb-4 leading-tight">
                {ECOSYSTEM_NODES.length} modules. One record. No reconciliation.
              </motion.h2>
              <motion.p variants={fadeUp} className="text-lg text-slate-400 max-w-xl leading-relaxed">
                Data entered once flows everywhere it needs to be — without re-entry, without a spreadsheet to bridge the gap.
              </motion.p>
              <motion.div variants={fadeUp} className="mt-5">
                <Link to="/platform-overview"
                  className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-400 hover:text-white transition-colors">
                  See the full platform overview <ArrowRight size={13} />
                </Link>
              </motion.div>
            </motion.div>

            <div className="relative rounded-3xl border border-slate-800/60 bg-slate-900/40 p-6 sm:p-8 lg:p-10">
              <div className="absolute inset-0 rounded-3xl bg-gradient-to-br from-slate-800/40 via-transparent to-slate-950/30 pointer-events-none" />
              <motion.div
                initial="hidden" whileInView="visible" viewport={VP} variants={stagger(0.04)}
                className="relative grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-7 gap-y-8 gap-x-4 sm:gap-x-6">
                {ECOSYSTEM_NODES.map(node => (
                  <motion.button
                    key={node.label}
                    variants={fadeUp}
                    onClick={() => setActiveModule(node)}
                    aria-label={`Preview ${node.label} module`}
                    className={`flex flex-col items-center gap-2.5 group cursor-pointer rounded-2xl p-2 -m-2 transition-all duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-white/30 ${
                      activeModule?.label === node.label ? 'opacity-100' : 'hover:opacity-100 opacity-80'
                    }`}>
                    <div className={`w-12 h-12 rounded-2xl ${node.color} flex items-center justify-center shadow-lg group-hover:scale-110 group-hover:shadow-xl transition-all duration-200 ${
                      activeModule?.label === node.label ? 'ring-2 ring-white/50 scale-110' : ''
                    }`}>
                      <node.Icon size={22} className="text-white" />
                    </div>
                    <p className="text-xs font-semibold text-white text-center leading-tight">{node.label}</p>
                    <p className="text-[10px] text-slate-500 text-center leading-tight">{node.desc}</p>
                  </motion.button>
                ))}
              </motion.div>
            </div>

            <motion.p initial={{ opacity: 0 }} whileInView={{ opacity: 1 }} viewport={{ once: true }}
              transition={{ delay: 0.5, duration: 0.6 }}
              className="text-center text-slate-600 text-sm mt-8 font-medium tracking-wide">
              Click any module to explore its features
            </motion.p>
          </div>
        </section>

        {/* ══ 4. CURRICULUM STRIP ════════════════════════════════════════════ */}
        <section className="py-12 bg-white border-b border-slate-100">
          <div className="max-w-6xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}
              className="flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-8">
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 flex-shrink-0">
                Curriculum support
              </motion.p>
              <motion.div variants={fadeUp} className="flex flex-wrap gap-3">
                {['CBC', 'CAIE', 'IB', 'British', 'American', 'WASSCE', 'Custom'].map(c => (
                  <span key={c} className="px-3.5 py-1.5 border border-slate-200 rounded-lg text-sm font-semibold text-slate-700 bg-slate-50">
                    {c}
                  </span>
                ))}
              </motion.div>
              <motion.div variants={fadeUp} className="sm:ml-auto flex-shrink-0">
                <Link to="/platform-overview" className="text-xs font-semibold text-slate-400 hover:text-slate-700 transition-colors">
                  No extra charge →
                </Link>
              </motion.div>
            </motion.div>
          </div>
        </section>

        {/* ══ 5. SOLUTIONS ───────────────────────────────────────────────────── */}
        <section id="solutions" className="relative py-24 sm:py-28 bg-slate-50 border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 right-1/4 w-96 h-96 bg-slate-200/60 rounded-full blur-3xl" />
            <div className="absolute -bottom-24 -left-24 w-96 h-96 bg-blue-100/50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-6xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">
                Solutions
              </motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-3xl sm:text-4xl font-bold tracking-tight text-slate-900 leading-tight mb-12">
                Different people. Different outcomes.<br />
                <span className="text-slate-400">One platform.</span>
              </motion.h2>

              <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {STAKEHOLDERS.map((s, i) => (
                  <motion.div key={i} variants={fadeUp}>
                    <Link to={s.href}
                      className="group flex flex-col gap-2 p-5 bg-white border border-slate-200 rounded-2xl hover:border-slate-400 hover:shadow-sm transition-all">
                      <p className="text-sm font-semibold text-slate-900 group-hover:text-amber-600 transition-colors">
                        {s.role}
                      </p>
                      <p className="text-sm text-slate-500 leading-relaxed flex-1">{s.line}</p>
                      <span className="text-xs font-semibold text-slate-400 group-hover:text-amber-600 transition-colors flex items-center gap-1 mt-1">
                        See how it works <ArrowRight size={11} />
                      </span>
                    </Link>
                  </motion.div>
                ))}
                {/* Overflow card */}
                <motion.div variants={fadeUp}>
                  <Link to="/platform-overview"
                    className="group flex flex-col gap-2 p-5 bg-slate-900 border border-slate-800 rounded-2xl hover:bg-slate-800 transition-all">
                    <p className="text-sm font-semibold text-white">Full platform overview</p>
                    <p className="text-sm text-slate-400 leading-relaxed flex-1">{ECOSYSTEM_NODES.length} modules. How they connect. What they replace.</p>
                    <span className="text-xs font-semibold text-slate-500 group-hover:text-slate-300 transition-colors flex items-center gap-1 mt-1">
                      Explore <ArrowRight size={11} />
                    </span>
                  </Link>
                </motion.div>
              </div>
            </motion.div>
          </div>
        </section>

        {/* ══ 7. PLANS SECTION (existing component — full plan detail; the old
               pricing-teaser section above this was removed as a straight
               duplicate) ══════════════════════════════════════════════════ */}
        <PlansSection />

        {/* ══ 8. REFER & EARN ═══════════════════════════════════════════════ */}
        <ReferAndEarnSection />

        {/* ══ 9. TRUST / INFRASTRUCTURE ══════════════════════════════════════ */}
        <section id="security" className="py-24 sm:py-32 bg-slate-950">
          <div className="max-w-7xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-500 mb-4">Security</motion.p>
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-3xl sm:text-4xl font-bold tracking-tight text-white mb-4 leading-tight">
                Built for institutional trust.<br />
                <span className="text-slate-500">Not a startup experiment.</span>
              </motion.h2>
              <motion.p variants={fadeUp} className="text-lg text-slate-400 max-w-xl mb-6 leading-relaxed">
                Schools are asked to trust a platform with their most sensitive operational and academic data. Msingi is engineered for that responsibility.
              </motion.p>

              <motion.div variants={fadeUp} className="flex flex-wrap gap-2.5 mb-12">
                {TRUST_SIGNALS.map(t => (
                  <span key={t} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-slate-700 text-xs text-slate-400 font-medium">
                    <CheckCircle2 size={10} className="text-emerald-500" />{t}
                  </span>
                ))}
              </motion.div>

              <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger(0.07)}
                className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
                {INFRA_PILLARS.map(({ Icon, title, desc }, i) => (
                  <motion.div key={i} variants={fadeUp}
                    className="rounded-2xl border border-slate-800 bg-slate-900/40 p-6 hover:border-slate-700 hover:bg-slate-900 transition-all duration-300">
                    <div className="w-8 h-8 rounded-lg bg-slate-800 flex items-center justify-center mb-4">
                      <Icon size={15} className="text-slate-400" />
                    </div>
                    <h3 className="text-sm font-semibold text-white mb-2">{title}</h3>
                    <p className="text-sm text-slate-500 leading-relaxed">{desc}</p>
                  </motion.div>
                ))}
              </motion.div>

              <motion.div variants={fadeUp}>
                <Link to="/security"
                  className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-400 hover:text-white transition-colors">
                  Visit the Trust Centre <ArrowRight size={13} />
                </Link>
              </motion.div>
            </motion.div>
          </div>
        </section>

        {/* ══ 10. HONEST SOCIAL PROOF ════════════════════════════════════════ */}
        <section className="relative py-16 bg-white border-b border-slate-100 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 left-1/3 w-80 h-80 bg-slate-100/50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-4xl mx-auto px-6 lg:px-8">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}
              className="flex flex-col sm:flex-row gap-8 items-start sm:items-center mb-10">
              <motion.div variants={fadeUp} className="flex-1">
                <p className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-3">Where Msingi is live</p>
                <p className="font-['Crimson_Pro'] text-2xl font-bold text-slate-900 mb-2">
                  Live in {PARTNER_SCHOOLS.length} schools across Kenya.
                </p>
                <p className="text-slate-500 text-base leading-relaxed">
                  We are onboarding partner schools for the 2027 academic year. Partner schools have direct input into the product roadmap.
                </p>
                <Link
                  to="/schools"
                  className="group mt-4 inline-flex flex-col items-start gap-0.5 rounded focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-amber-600"
                >
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-900 transition-colors group-hover:text-amber-700">
                    Browse the schools directory
                    <ArrowRight size={13} className="transition-transform group-hover:translate-x-0.5" />
                  </span>
                  <span className="text-xs text-slate-500">Find a school and enquire directly.</span>
                </Link>
              </motion.div>
              <motion.div variants={fadeUp} className="flex-shrink-0">
                <Link to="/contact"
                  className="inline-flex items-center gap-2 rounded-xl bg-amber-600 px-6 py-3 text-sm font-semibold text-white hover:bg-amber-500 transition-all">
                  Talk to us about joining <ArrowRight size={14} />
                </Link>
              </motion.div>
            </motion.div>

            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={fadeUp}>
              <LogoMarquee schools={PARTNER_SCHOOLS} />
            </motion.div>

            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()} className="mt-12">
              <motion.h2 variants={fadeUp} className="font-['Crimson_Pro'] text-2xl font-bold text-slate-900 mb-5">
                What schools value in Msingi
              </motion.h2>
              <div className="grid sm:grid-cols-2 gap-5">
                {SCHOOL_VALUES.map(({ school, title, text }) => (
                  <motion.div key={school.name} variants={fadeUp} className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
                    <div className="flex items-center gap-3 mb-4">
                      <img src={school.logo} alt="" className="h-10 w-10 object-contain rounded-md" loading="lazy" />
                      <p className="text-sm font-semibold text-slate-600">{school.name}</p>
                    </div>
                    <h3 className="text-lg font-bold text-slate-900 mb-1">{title}</h3>
                    <p className="text-base text-slate-500 leading-relaxed">{text}</p>
                  </motion.div>
                ))}
              </div>
            </motion.div>
          </div>
        </section>

        {/* ══ 11. FINAL CTA ═════════════════════════════════════════════════ */}
        <section className="relative py-24 sm:py-32 bg-slate-50 overflow-hidden">
          <div className="absolute inset-0 pointer-events-none">
            <div className="absolute top-0 left-1/4 w-96 h-96 bg-slate-200/60 rounded-full blur-3xl" />
            <div className="absolute bottom-0 right-1/4 w-96 h-96 bg-blue-100/50 rounded-full blur-3xl" />
          </div>
          <div className="relative max-w-3xl mx-auto px-6 lg:px-8 text-center">
            <motion.div initial="hidden" whileInView="visible" viewport={VP} variants={stagger()}>
              <motion.p variants={fadeUp} className="text-xs font-semibold uppercase tracking-widest text-slate-400 mb-6">
                The next step
              </motion.p>
              <motion.h2 variants={fadeUp}
                className="font-['Crimson_Pro'] text-4xl sm:text-5xl font-bold tracking-tighter text-slate-900 leading-[1.05] mb-6">
                A 30-minute session.<br />No commitment required.
              </motion.h2>
              <motion.p variants={fadeUp} className="text-lg text-slate-500 leading-relaxed mb-3 max-w-lg mx-auto">
                Our discovery sessions are led by educators, not salespeople. We ask about your school. You ask about us. No demo pressure.
              </motion.p>
              <motion.p variants={fadeUp} className="text-sm text-slate-400 mb-10 max-w-sm mx-auto">
                Every school gets a named implementation contact before signing anything.
              </motion.p>
              <motion.div variants={fadeUp} className="flex flex-col sm:flex-row items-center justify-center gap-3">
                <Link to="/contact"
                  className="group inline-flex items-center gap-2 rounded-xl bg-amber-600 px-8 py-4 text-sm font-semibold text-white hover:bg-amber-500 transition-all shadow-lg shadow-amber-900/20">
                  Book a discovery session
                  <ArrowRight size={15} className="group-hover:translate-x-0.5 transition-transform" />
                </Link>
                <button onClick={() => goToSchool('demo')}
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 px-8 py-4 text-sm font-semibold text-slate-700 hover:bg-slate-100 transition-all">
                  Explore the platform <ChevronRight size={15} className="text-slate-400" />
                </button>
              </motion.div>
            </motion.div>
          </div>
        </section>

      </main>

      <PublicFooter />
    </div>
  );
}
