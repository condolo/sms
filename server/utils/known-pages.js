/* ============================================================
   Msingi — Which web addresses are real pages (v5.349.0)

   The app shell answers every address, so a mistyped one used to come
   back as 200 and search engines kept it. The shell is still sent, with
   a 404 status, so a page missing from this list keeps working.

   First part of the path only. known-pages.test.js checks it against
   client/src/App.jsx.
   ============================================================ */
'use strict';

const FIRST_PARTS = new Set([
  '',
  // Public
  'why', 'about', 'platform-overview', 'pricing', 'plans', 'security', 'difference', 'why-choose', 'roadmap',
  'implementation', 'solutions', 'knowledge', 'faq', 'contact', 'schools', 'enquire', 'careers', 'demo', 'demo-expired',
  'refer', 'privacy', 'terms', 'legal',
  // Sign-in and portals
  'login', 'reset-password', 'support', 'portal-help', 'student-dashboard', 'student-council', 'student-assignments',
  'parent-dashboard', 'wrapped', 'group-dashboard',
  // Staff app
  'dashboard', 'students', 'teachers', 'teacher', 'classes', 'attendance', 'finance', 'behaviour', 'council', 'exams',
  'report-cards', 'admissions', 'timetable', 'subjects', 'messages', 'settings', 'events', 'reports', 'hr', 'changelog',
  'help', 'profile', 'growth-profile', 'weekly-snapshot', 'library', 'resources', 'transport', 'hostel', 'medical',
  'inventory', 'lessons', 'elearning',
]);

/* A missing file (/images/x.png) is never a page. */
const isFile = (path) => /\.(png|jpe?g|webp|gif|svg|ico|css|js|mjs|map|json|txt|xml|pdf|woff2?|php|env)$/i.test(path);
const isKnownPage = (path) => !isFile(path) && FIRST_PARTS.has(path.split('/')[1] || '');

module.exports = { isKnownPage, isFile, FIRST_PARTS };
