import { createBrowserRouter, Navigate, useRouteError } from 'react-router-dom';
import { lazy, Suspense } from 'react';

import AppShell from '@/components/layout/AppShell.jsx';
import ProtectedRoute from '@/components/guards/ProtectedRoute.jsx';
import NotFoundFrame from '@/components/guards/NotFoundFrame.jsx';
import { Spinner } from '@/components/ui/Spinner.jsx';
import { detectSchool } from '@/utils/schoolDetect.js';

// ─── Eager pages ──────────────────────────────────────────────────────────────
import Login   from '@/pages/Login.jsx';
import ResetPassword from '@/pages/ResetPassword.jsx';
import Landing from '@/pages/Landing.jsx';
import Contact       from '@/pages/Contact.jsx';
import EnquiryPage   from '@/pages/EnquiryPage.jsx';
import JobApplicationPage from '@/pages/JobApplicationPage.jsx';
import PublicSchoolsPage from '@/pages/PublicSchoolsPage.jsx';
import PublicSchoolPage  from '@/pages/PublicSchoolPage.jsx';
import PublicSchoolCareersPage from '@/pages/PublicSchoolCareersPage.jsx';
import DemoRequest   from '@/pages/DemoRequest.jsx';
import ReferralProgram from '@/pages/ReferralProgram.jsx';
import ReferralHub     from '@/pages/ReferralHub.jsx';
import ReferralLogin   from '@/pages/ReferralLogin.jsx';
import DemoExpired   from '@/pages/DemoExpired.jsx';
import SupportPage    from '@/pages/support/SupportPage.jsx';
import Plans         from '@/pages/Plans.jsx';
import PrivacyPolicy from '@/pages/legal/PrivacyPolicy.jsx';
import TermsOfService from '@/pages/legal/TermsOfService.jsx';
import DataProcessingAgreement from '@/pages/legal/DataProcessingAgreement.jsx';
import ServiceLevelAgreement from '@/pages/legal/ServiceLevelAgreement.jsx';
import AccessibilityStatement from '@/pages/legal/AccessibilityStatement.jsx';
import ResponsibleAI from '@/pages/legal/ResponsibleAI.jsx';
import WhyPage        from '@/pages/website/WhyPage.jsx';
import AboutPage      from '@/pages/website/AboutPage.jsx';
import PlatformPage   from '@/pages/website/PlatformPage.jsx';
import PricingPage    from '@/pages/website/PricingPage.jsx';
import SecurityPage   from '@/pages/website/SecurityPage.jsx';
import DifferencePage from '@/pages/website/DifferencePage.jsx';
import WhyChoosePage  from '@/pages/website/WhyChoosePage.jsx';
import RoadmapPage    from '@/pages/website/RoadmapPage.jsx';
import ImplementationPage from '@/pages/website/ImplementationPage.jsx';
import SolutionPage   from '@/pages/website/SolutionPage.jsx';
import KnowledgeCentre from '@/pages/website/KnowledgeCentre.jsx';

// ─── Lazy pages ───────────────────────────────────────────────────────────────
const Dashboard      = lazy(() => import('@/pages/Dashboard.jsx'));
const StudentList    = lazy(() => import('@/pages/students/StudentList.jsx'));
const StudentProfile = lazy(() => import('@/pages/students/StudentProfile.jsx'));
const TeacherList    = lazy(() => import('@/pages/teachers/TeacherList.jsx'));
const TeacherStudents = lazy(() => import('@/pages/teacher/TeacherStudents.jsx'));
const ClassList      = lazy(() => import('@/pages/classes/ClassList.jsx'));
const ClassDetail    = lazy(() => import('@/pages/classes/ClassDetail.jsx'));
const AttendancePage = lazy(() => import('@/pages/attendance/AttendancePage.jsx'));
const FinancePage    = lazy(() => import('@/pages/finance/FinancePage.jsx'));
const BehaviourPage  = lazy(() => import('@/pages/behaviour/BehaviourPage.jsx'));
const AdmissionsPage = lazy(() => import('@/pages/admissions/AdmissionsPage.jsx'));
const TimetablePage  = lazy(() => import('@/pages/timetable/TimetablePage.jsx'));
const SettingsPage      = lazy(() => import('@/pages/settings/SettingsPage.jsx'));
const ExamsPage         = lazy(() => import('@/pages/exams/ExamsPage.jsx'));
const ReportCardsPage   = lazy(() => import('@/pages/reportcards/ReportCardsPage.jsx'));
// ImportExportPage dissolved into individual modules (v4.18.0)
const SubjectsPage      = lazy(() => import('@/pages/subjects/SubjectsPage.jsx'));
const MessagesPage      = lazy(() => import('@/pages/messages/MessagesPage.jsx'));
const NotFound          = lazy(() => import('@/pages/NotFound.jsx'));
const EventsPage        = lazy(() => import('@/pages/events/EventsPage.jsx'));
const ReportsPage       = lazy(() => import('@/pages/reports/ReportsPage.jsx'));
const AssessmentAnalyticsPage = lazy(() => import('@/pages/reports/AssessmentAnalyticsPage.jsx'));
const HRPage            = lazy(() => import('@/pages/hr/HRPage.jsx'));
const ChangelogPage     = lazy(() => import('@/pages/changelog/ChangelogPage.jsx'));
const HelpPage          = lazy(() => import('@/pages/help/HelpPage.jsx'));
const PortalHelpPage    = lazy(() => import('@/pages/help/PortalHelpPage.jsx'));
const ProfilePage       = lazy(() => import('@/pages/profile/ProfilePage.jsx'));
const GrowthProfilePage = lazy(() => import('@/pages/growth-profile/GrowthProfilePage.jsx'));
const GrowthProfileHome = lazy(() => import('@/pages/growth-profile/GrowthProfileHome.jsx'));
const WeeklySnapshotHome   = lazy(() => import('@/pages/weekly-snapshot/WeeklySnapshotHome.jsx'));
const WeeklySnapshotDetail = lazy(() => import('@/pages/weekly-snapshot/WeeklySnapshotDetail.jsx'));
const LibraryPage       = lazy(() => import('@/pages/library/LibraryPage.jsx'));
const ResourcesPage     = lazy(() => import('@/pages/resources/ResourcesPage.jsx'));
const TransportPage     = lazy(() => import('@/pages/transport/TransportPage.jsx'));
const HostelPage        = lazy(() => import('@/pages/hostel/HostelPage.jsx'));
const MedicalPage       = lazy(() => import('@/pages/medical/MedicalPage.jsx'));
const InventoryPage     = lazy(() => import('@/pages/inventory/InventoryPage.jsx'));
const LessonsPage          = lazy(() => import('@/pages/lessons/LessonsPage.jsx'));
const ELearningPage        = lazy(() => import('@/pages/elearning/ELearningPage.jsx'));
const AssignmentsPage      = lazy(() => import('@/pages/elearning/AssignmentsPage.jsx'));
const AssignmentEditorPage = lazy(() => import('@/pages/elearning/AssignmentEditorPage.jsx'));
const AssignmentDetailPage = lazy(() => import('@/pages/elearning/AssignmentDetailPage.jsx'));
const StudentAssignmentsPage = lazy(() => import('@/pages/student-portal/StudentAssignmentsPage.jsx'));
const StudentAssignmentPage = lazy(() => import('@/pages/student-portal/StudentAssignmentPage.jsx'));
const StudentDashboard     = lazy(() => import('@/pages/student-portal/StudentDashboard.jsx'));
const StudentCouncilPage   = lazy(() => import('@/pages/council/StudentCouncilPage.jsx'));
const CouncilPage          = lazy(() => import('@/pages/council/CouncilPage.jsx'));
const ParentDashboard      = lazy(() => import('@/pages/parent-portal/ParentDashboard.jsx'));
const WrappedPage         = lazy(() => import('@/pages/wrapped/WrappedPage.jsx'));
const TeacherWrappedPage = lazy(() => import('@/pages/wrapped/TeacherWrappedPage.jsx'));
const GroupDashboard       = lazy(() => import('@/pages/group-portal/GroupDashboard.jsx'));

function SuspenseWrapper({ children }) {
  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center">
          <Spinner size="lg" />
        </div>
      }
    >
      {children}
    </Suspense>
  );
}

// ─── Route-level error boundary ───────────────────────────────────────────────
// React Router's built-in error handling catches lazy-chunk failures before they
// reach window event handlers or the outer ErrorBoundary.  This component is
// set as errorElement on the layout route so chunk errors silently reload and
// genuine app errors show a clean page instead of the default React Router banner.
function RouteErrorBoundary() {
  const error = useRouteError();
  const msg   = (error?.message ?? '') + (error?.stack ?? '');
  const isChunkError =
    msg.includes('Failed to fetch dynamically imported module') ||
    msg.includes('Importing a module script failed') ||
    msg.includes('error loading dynamically imported module') ||
    msg.includes('Unable to preload CSS');

  if (isChunkError) {
    window.location.reload();
    return null;
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 px-6">
      <div className="max-w-md w-full text-center">
        <div className="text-5xl mb-4">⚠️</div>
        <h1 className="text-2xl font-bold text-slate-900 mb-2">Something went wrong</h1>
        <p className="text-slate-500 mb-6 text-sm leading-relaxed">
          The page ran into an unexpected error. Refreshing usually fixes it — if it
          keeps happening, contact support.
        </p>
        <button
          onClick={() => window.location.reload()}
          className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700"
        >
          Refresh page
        </button>
        {import.meta.env.DEV && (
          <pre className="mt-6 text-left text-xs bg-red-50 text-red-700 rounded-lg p-4 overflow-auto max-h-48 whitespace-pre-wrap">
            {String(error?.message ?? error)}
          </pre>
        )}
      </div>
    </div>
  );
}

// ─── Determine entry point ────────────────────────────────────────────────────
// If we're on the main domain (no school slug detected) → show Landing page.
// If we're on a school subdomain / ?school= param → show Login (school-branded).
const { isSchool } = detectSchool();

export const router = createBrowserRouter([
  // Root — landing page on main domain, login redirect on school domain
  {
    path: '/',
    element: isSchool
      ? <Navigate to="/login" replace />
      : <Landing />,
  },

  // Contact — public, no auth required
  { path: '/contact', element: <Contact /> },

  // Public admissions enquiry form — school-branded, no auth required
  { path: '/enquire/:slug', element: <EnquiryPage /> },

  // Public job vacancy + application form (HR → Recruitment shares this link)
  { path: '/careers/:schoolSlug/:token', element: <JobApplicationPage /> },

  // Public schools directory + per-school landing page (on by default;
  // a school can opt out in Settings)
  { path: '/schools', element: <PublicSchoolsPage /> },
  { path: '/schools/:slug', element: <PublicSchoolPage /> },
  { path: '/schools/:slug/careers', element: <PublicSchoolCareersPage /> },

  // Self-serve demo request + expiry landing (public)
  { path: '/demo', element: <DemoRequest /> },
  { path: '/demo-expired', element: <DemoExpired /> },

  // Public referral program: join, sign-in (email magic link), private dashboard
  { path: '/refer', element: <ReferralProgram /> },
  { path: '/refer/login', element: <ReferralLogin /> },
  { path: '/refer/hub/:token', element: <ReferralHub /> },

  // Support tickets — any authenticated school user (guard inside the page)
  { path: '/support', element: <SupportPage /> },
  // Portal FAQs — parents and students
  { path: '/portal-help', element: <SuspenseWrapper><PortalHelpPage /></SuspenseWrapper> },

  // Plans — public pricing comparison (legacy route, keep for backlinks)
  { path: '/plans', element: <Plans /> },

  // FAQ — retired, merged into Knowledge Centre (was a strict subset of it,
  // with zero internal links pointing to it). Server sends a real 301 for
  // non-JS requests; this covers in-app client-side navigation to the URL.
  { path: '/faq', element: <Navigate to="/knowledge" replace /> },

  // Legal — public, no auth required
  { path: '/privacy',               element: <PrivacyPolicy /> },
  { path: '/terms',                 element: <TermsOfService /> },
  { path: '/legal/dpa',             element: <DataProcessingAgreement /> },
  { path: '/legal/sla',             element: <ServiceLevelAgreement /> },
  { path: '/legal/accessibility',   element: <AccessibilityStatement /> },
  { path: '/legal/responsible-ai',  element: <ResponsibleAI /> },

  // ── Website v2 — public marketing pages ──────────────────────────────────
  { path: '/why',            element: <WhyPage /> },
  { path: '/about',          element: <AboutPage /> },
  { path: '/platform-overview', element: <PlatformPage /> },
  { path: '/pricing',        element: <PricingPage /> },
  { path: '/security',       element: <SecurityPage /> },
  { path: '/difference',     element: <DifferencePage /> },
  { path: '/why-choose',     element: <WhyChoosePage /> },
  { path: '/roadmap',        element: <RoadmapPage /> },
  { path: '/implementation', element: <ImplementationPage /> },
  { path: '/solutions/:role', element: <SolutionPage /> },
  { path: '/knowledge',      element: <KnowledgeCentre /> },

  // Login — branded when on school subdomain, generic otherwise
  { path: '/login', element: <Login /> },

  // Password reset — the landing page for a forgot-password link. Public: the
  // ticket in the URL is the authorization, and they cannot hold a session yet.
  { path: '/reset-password', element: <ResetPassword /> },

  // Student portal — accessible after student login (no AppShell)
  { path: '/student-dashboard', element: <SuspenseWrapper><StudentDashboard /></SuspenseWrapper> },
  { path: '/student-council',   element: <SuspenseWrapper><StudentCouncilPage /></SuspenseWrapper> },
  { path: '/student-assignments', element: <SuspenseWrapper><StudentAssignmentsPage /></SuspenseWrapper> },
  { path: '/student-assignments/:id', element: <SuspenseWrapper><StudentAssignmentPage /></SuspenseWrapper> },

  // Parent portal — accessible after parent login (no AppShell)
  { path: '/parent-dashboard', element: <SuspenseWrapper><ParentDashboard /></SuspenseWrapper> },

  // Wrapped — term/year recap. Same no-AppShell portal posture as the
  // dashboards beside it: parent and student roles only, one deck per
  // child for a family, never a sibling comparison.
  { path: '/wrapped', element: <SuspenseWrapper><WrappedPage /></SuspenseWrapper> },

  // Group director portal — read-only, merged cross-school analytics only (no AppShell)
  { path: '/group-dashboard', element: <SuspenseWrapper><GroupDashboard /></SuspenseWrapper> },

  // Protected shell — only reachable after authentication
  {
    element: (
      <ProtectedRoute>
        <AppShell />
      </ProtectedRoute>
    ),
    errorElement: <RouteErrorBoundary />,
    children: [
      { path: 'dashboard',             element: <SuspenseWrapper><Dashboard /></SuspenseWrapper> },

      // Students
      { path: 'students',              element: <SuspenseWrapper><StudentList /></SuspenseWrapper> },
      { path: 'students/:studentId',   element: <SuspenseWrapper><StudentProfile /></SuspenseWrapper> },

      // Teachers
      { path: 'teachers',              element: <SuspenseWrapper><TeacherList /></SuspenseWrapper> },
      { path: 'teacher/students',      element: <SuspenseWrapper><TeacherStudents /></SuspenseWrapper> },

      // Classes
      { path: 'classes',               element: <SuspenseWrapper><ClassList /></SuspenseWrapper> },
      { path: 'classes/:classId',      element: <SuspenseWrapper><ClassDetail /></SuspenseWrapper> },

      // Attendance
      { path: 'attendance',            element: <SuspenseWrapper><AttendancePage /></SuspenseWrapper> },

      // Finance
      { path: 'finance',               element: <SuspenseWrapper><FinancePage /></SuspenseWrapper> },
      { path: 'finance/:tab',          element: <SuspenseWrapper><FinancePage /></SuspenseWrapper> },

      // Behaviour
      { path: 'behaviour',             element: <SuspenseWrapper><BehaviourPage /></SuspenseWrapper> },
      { path: 'council',               element: <SuspenseWrapper><CouncilPage /></SuspenseWrapper> },

      // Formal Exams (scheduling, results, grade report) — ExamsPage v4.33.0
      { path: 'exams',                 element: <SuspenseWrapper><ExamsPage /></SuspenseWrapper> },
      { path: 'exams/:tab',            element: <SuspenseWrapper><ExamsPage /></SuspenseWrapper> },
      // Report Card Template Engine (RCE5) — generate/publish + module settings,
      // split out of Exams' old "Grade Report" tab into its own top-level module.
      { path: 'report-cards',          element: <SuspenseWrapper><ReportCardsPage /></SuspenseWrapper> },
      { path: 'report-cards/:tab',     element: <SuspenseWrapper><ReportCardsPage /></SuspenseWrapper> },

      // Admissions
      { path: 'admissions',            element: <SuspenseWrapper><AdmissionsPage /></SuspenseWrapper> },

      // Timetable
      { path: 'timetable',             element: <SuspenseWrapper><TimetablePage /></SuspenseWrapper> },

      // Subjects & Departments
      { path: 'subjects',              element: <SuspenseWrapper><SubjectsPage /></SuspenseWrapper> },

      // Messages
      { path: 'messages',              element: <SuspenseWrapper><MessagesPage /></SuspenseWrapper> },

      // Settings
      { path: 'settings',              element: <SuspenseWrapper><SettingsPage /></SuspenseWrapper> },
      { path: 'settings/:tab',         element: <SuspenseWrapper><SettingsPage /></SuspenseWrapper> },

      // Events & Calendar
      { path: 'events',                element: <SuspenseWrapper><EventsPage /></SuspenseWrapper> },

      // Reports & Analytics
      { path: 'reports',               element: <SuspenseWrapper><ReportsPage /></SuspenseWrapper> },
      { path: 'reports/academic',      element: <SuspenseWrapper><AssessmentAnalyticsPage /></SuspenseWrapper> },

      // HR & Staff
      { path: 'hr',                    element: <SuspenseWrapper><HRPage /></SuspenseWrapper> },

      // Changelog
      { path: 'changelog',             element: <SuspenseWrapper><ChangelogPage /></SuspenseWrapper> },

      // Help Centre
      { path: 'help',                  element: <SuspenseWrapper><HelpPage /></SuspenseWrapper> },

      // Profile
      { path: 'profile',               element: <SuspenseWrapper><ProfilePage /></SuspenseWrapper> },

      // Growth Profile (v4.22.0; standalone module + landing page added later)
      { path: 'growth-profile',            element: <SuspenseWrapper><GrowthProfileHome /></SuspenseWrapper> },
      { path: 'growth-profile/:studentId', element: <SuspenseWrapper><GrowthProfilePage /></SuspenseWrapper> },
      { path: 'weekly-snapshot',            element: <SuspenseWrapper><WeeklySnapshotHome /></SuspenseWrapper> },
      { path: 'weekly-snapshot/:studentId', element: <SuspenseWrapper><WeeklySnapshotDetail /></SuspenseWrapper> },

      // Library (v4.29.0)
      { path: 'library',                element: <SuspenseWrapper><LibraryPage /></SuspenseWrapper> },

      // Resources (Governance Spec §5)
      { path: 'resources',              element: <SuspenseWrapper><ResourcesPage /></SuspenseWrapper> },

      // Transport (v4.29.0)
      { path: 'transport',              element: <SuspenseWrapper><TransportPage /></SuspenseWrapper> },

      // Hostel (v4.29.0)
      { path: 'hostel',                 element: <SuspenseWrapper><HostelPage /></SuspenseWrapper> },

      // Medical Centre (Module 1, milestone 3)
      { path: 'medical',                element: <SuspenseWrapper><MedicalPage /></SuspenseWrapper> },

      // Inventory (Module 2, milestone 1)
      { path: 'inventory',              element: <SuspenseWrapper><InventoryPage /></SuspenseWrapper> },

      // Lessons / Syllabus Tracker (v4.33.0)
      { path: 'lessons',                element: <SuspenseWrapper><LessonsPage /></SuspenseWrapper> },

      // eLearning — sub-routes for each tool
      { path: 'elearning',              element: <SuspenseWrapper><ELearningPage /></SuspenseWrapper> },
      { path: 'elearning/assignments',  element: <SuspenseWrapper><AssignmentsPage /></SuspenseWrapper> },
      { path: 'elearning/assignments/new', element: <SuspenseWrapper><AssignmentEditorPage /></SuspenseWrapper> },
      { path: 'elearning/assignments/:id', element: <SuspenseWrapper><AssignmentDetailPage /></SuspenseWrapper> },
      { path: 'elearning/sessions',     element: <SuspenseWrapper><ELearningPage /></SuspenseWrapper> },
      { path: 'elearning/classroom',    element: <SuspenseWrapper><ELearningPage /></SuspenseWrapper> },
      { path: 'elearning/meet',         element: <SuspenseWrapper><ELearningPage /></SuspenseWrapper> },
      { path: 'elearning/zoom',         element: <SuspenseWrapper><ELearningPage /></SuspenseWrapper> },

      // Wrapped recaps — teacher private deck (Phase 3)
      { path: 'wrapped/teacher',      element: <SuspenseWrapper><TeacherWrappedPage /></SuspenseWrapper> },

      // Fallback
    ],
  },

  // Unknown address: inside the app for signed-in staff, a public page for everyone else
  {
    element: <NotFoundFrame />,
    children: [{ path: '*', element: <SuspenseWrapper><NotFound /></SuspenseWrapper> }],
  },
]);
