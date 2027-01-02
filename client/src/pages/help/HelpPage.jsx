/* ============================================================
   Help Centre — searchable FAQ covering every Msingi module
   ============================================================ */
import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import {
  Search, ChevronDown, ChevronRight,
  BookOpen, Users, Wallet, CalendarDays, FileText, Scale,
  BarChart3, Settings, GraduationCap, MessageSquare, HelpCircle,
  Clock, ClipboardList, MonitorPlay, BookCheck,
  ClipboardCheck, Layers, UserCog, Database,
  BookMarked, Bus, BedDouble, TrendingUp, Library,
  Sprout, CalendarCheck, HeartPulse, Boxes, Link2, LineChart, LifeBuoy, Megaphone,
  Lightbulb,
} from 'lucide-react';
import { useSchoolTheme, withOpacity } from '@/hooks/useSchoolTheme.js';
import useAuthStore from '@/store/auth.js';
import { canOpen } from '@/config/access.js';
import { buildModuleConfigMap } from '@/config/moduleNav.js';

/* ── Section → module permission key mapping ──────────────────────
   null  = always visible (Getting Started, universal sections)
   string = must pass can(moduleKey) OR be admin/superadmin
   ──────────────────────────────────────────────────────────────── */

/* ── All FAQ content ──────────────────────────────────────────── */
const SECTIONS = [
  /* ── Getting Started ──────────────────────────────────────── */
  {
    id: 'getting-started',
    moduleKey: null,
    Icon: BookOpen,
    title: 'Getting Started',
    articles: [
      {
        q: 'How do I sign in?',
        a: 'Open your school portal. Staff sign in with their email address, and students with their admission number. Enter your password and click Sign In. Google or Microsoft sign-in buttons appear on the login page where your school has enabled them. If your account requires a one-time code, you will be asked for it after your password.',
      },
      {
        q: 'I forgot my password. What do I do?',
        a: 'There is no self-service password reset yet. Ask your school administrator to reset it from Settings → Users. They can enter a new password or let Msingi generate one, and then share it with you securely.',
      },
      {
        q: 'Why am I being asked to change my password?',
        a: 'Msingi requires a password change every 90 days. You will be asked to choose a new one at sign-in. A new password must be at least 8 characters. You must also change the password when an administrator has set a temporary one.',
      },
      {
        q: 'I have multiple roles. What do I see?',
        a: 'Your sidebar shows only the modules your role has permission to access. If you have multiple roles (e.g. Teacher + Finance Officer), you see the union of all modules those roles can reach.',
      },
      {
        q: 'What browsers does Msingi support?',
        a: 'Use a current version of Chrome, Firefox, Edge or Safari. Keep the browser updated for the best experience.',
      },
      {
        q: 'Can I use Msingi on my phone?',
        a: 'Yes. Msingi is fully responsive and works on smartphones and tablets. Use a recent version of Chrome or Safari for the best mobile experience.',
      },
      {
        q: 'How is my data stored and who can see it?',
        a: "Each school's records are kept separate from other schools' records, and each user sees only what their school and role allow. Who can see which records is set by the Roles & Permissions for your school. Menus, tabs and buttons your role was not given are not shown; ask your Admin if you need one.",
      },
      {
        q: 'What is the academic year context?',
        a: 'Everything in Msingi — attendance, grades, fees, timetables — is tied to an academic year. Make sure your administrator has created and activated the current academic year in Settings before entering data.',
      },
    ],
  },

  /* ── Tips & Best Practices ────────────────────────────────── */
  {
    id: 'tips',
    moduleKey: null,
    Icon: Lightbulb,
    title: 'Tips & Best Practices',
    articles: [
      {
        q: 'Reply to a new enquiry within one working day',
        a: 'Speed is the single biggest advantage a school has over a parent’s other options. New enquiries land at Admissions → Enquiry and notify staff who hold Admissions permissions, so someone should own the first call or message the same day. If nobody can call today, send a short WhatsApp or email acknowledging the enquiry and say when you will call.',
      },
      {
        q: 'Put the enquiry link everywhere parents already look',
        a: 'Add the school’s enquiry link (Settings → School → Public Enquiry Form) to the website header and footer, the school’s WhatsApp business profile, the reception desk QR code, Facebook/Instagram bios, email signatures and printed flyers. The simpler the path, the more enquiries you keep — a parent should never have to call the office just to find the form.',
      },
      {
        q: 'Work the follow-up filters every morning',
        a: 'On Admissions, use the follow-up filter: "Tour not had / not sure", "Assessment not done / not sure", and "From the web form". That is the shortest list of people who still need something from you. Clear it daily or weekly, and update the flags as each step happens so the list stays honest.',
      },
      {
        q: 'Update tour and assessment flags right after the call',
        a: 'A flag updated a week later is usually wrong. When a family books or attends a tour, or a learner sits the assessment, open the applicant → Edit → Enquiry Follow-up and set Yes/No. Add a one-line note ("Tour booked Tue 10am", "Assessment done, awaiting results") so the next person has context without calling the family again.',
      },
      {
        q: 'Ask where families heard about you — and use the answer',
        a: 'The "where did you hear about us" field is only useful if it stays accurate. Let parents pick the closest option (word of mouth, social media, Google, event, referral, walk-in, other). Review the mix once a term: if most families come from word of mouth or a particular event, that is where the next marketing effort belongs — and the CSV export gives you the list to count.',
      },
      {
        q: 'Keep the admissions board honest',
        a: 'An enquiry is not an application. Move a family to Application only when they have actually decided to apply; withdraw or reject leads that have gone cold rather than leaving them in Enquiry forever. A board that reflects reality is the only one the leadership team can trust during intake.',
      },
      {
        q: 'General habits that keep the school running smoothly',
        a: 'Reply to messages in the same place the parent wrote to you. Keep attendance registers filed daily. Review Roles & Permissions when someone changes role, and remove access when they leave. Use the Help Centre search before raising a support ticket — most questions are answered there. Small, consistent habits beat a big cleanup at the end of term.',
      },
    ],
  },

  /* ── Classes ──────────────────────────────────────────────── */
  {
    id: 'classes',
    moduleKey: 'classes',
    Icon: Layers,
    title: 'Classes & Streams',
    articles: [
      {
        q: 'How does the Classes → Streams architecture work?',
        a: 'Classes represent year groups (e.g. Form 3, Year 8). Streams are teaching groups within a class (e.g. Form 3A, Form 3B, Form 3 East). Each student belongs to a stream, and each stream has its own timetable. The curriculum and marks are kept per class and subject.',
      },
      {
        q: 'How do I create a class?',
        a: 'Go to Classes → "Add Class". Enter the class name and, optionally, choose its section (e.g. Primary, Secondary), then save. Open the class to add its streams.',
      },
      {
        q: 'How do I add streams to a class?',
        a: 'Open a class card → click "Add Stream". Enter the stream name (e.g. A, B, East), assign a class teacher and room, set capacity, then save. Repeat for each teaching group in that year.',
      },
      {
        q: 'What are Sections?',
        a: 'Sections group classes by school division (e.g. "Primary" contains Years 1–6; "Secondary" contains Forms 1–4). They are optional but help with reporting and permission scoping for Section Heads.',
      },
      {
        q: 'How do I turn a stream into its own class?',
        a: 'Open the class and click "Move to its own class" on the stream. Choose the class to move to (in the same section) or name a new one, then "See what moves". Check the list, choose where each whole-class teacher will teach, and confirm. The children move with this year\'s registers, marks, comments, indicators and report cards; earlier years stay with the old class. Do it when no one is marking, then ask teachers to refresh. You can undo it from the bottom of the class page until something new is saved in the new class. Admins can do this; anyone else needs "Move a Stream to Its Own Class" in Settings → Roles & Permissions.',
      },
      {
        q: 'A class shows a message that I am not assigned to it. Why?',
        a: 'You can open the class, but its students are shown only to staff assigned to it. Ask a school admin to assign you if you teach there.',
      },
      {
        q: 'Can I delete a class that has students?',
        a: 'No. A class with active streams cannot be deleted, and a stream with active students cannot be deleted. Move or deactivate students first, then remove the stream, then the class.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Classes\n• Create Class\n• Edit Class\n• Delete Class\n• Export Classes (CSV)\n• Import Classes (CSV)\n• Manage Sections & Streams\n• Move a Stream to Its Own Class (admins, until ticked for someone else)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Subjects ─────────────────────────────────────────────── */
  {
    id: 'subjects',
    moduleKey: 'subjects',
    Icon: Library,
    title: 'Subjects',
    articles: [
      {
        q: 'How do I add a subject?',
        a: 'Go to Subjects → Catalog. Add the subject under its department, with a name and a code. The code must be unique in your school. The subject then appears in the catalogue, and you add it to each class in the Curriculum tab.',
      },
      {
        q: 'How do I add a subject to a class?',
        a: 'Go to Subjects → Curriculum. Pick the class. The left panel lists the subjects available for that class\'s section. Click a subject to add it to the class\'s curriculum. Use the compulsory switch on a subject to mark it compulsory for that class. You can also bulk-assign subjects.',
      },
      {
        q: 'I changed a class\'s curriculum. Where does it show?',
        a: 'Straight away in Timetable → Subject allocation (an added subject gets a row needing a teacher) and in the admin markbook\'s subject list. Teachers see a subject in their markbook once they are assigned it in Subject allocation, including assignments made before their login was linked, and they can save marks and comments for those too. The markbook\'s class list shows a teacher\'s own classes, as the register does. This holds for every teaching role, including ones your school created (such as Co-Teacher or Intern); only management, and anyone given Edit on "View Whole-School Mark List", see every subject. For Kindergarten classes, the markbook also lists only the subjects in the class\'s Kindergarten report template.',
      },
      {
        q: 'What is a compulsory subject?',
        a: 'A subject marked compulsory for a class. In a class that has streams, a compulsory subject must be assigned to each stream separately, so each stream has its own teacher for it. Electives can be assigned at class level.',
      },
      {
        q: 'How do students take a subject?',
        a: 'A subject that is compulsory for a class (★) is taken by everyone in it, automatically, including students who join later. For an optional subject, go to Subjects → Enrollment. Pick a class, then the subject. Add individual students by search, or enrol the whole class at once. Remove a student from a subject from the same screen. If the student has marks, you choose what happens to them term by term: they are set aside, not deleted, and come back if you enrol the student again. If Report Cards says “Settle before publishing”, a student has marks in an optional subject they are not enrolled in: enrol them, set the marks aside, or keep them for that term. Students who have left the school get no new report card; Report Cards names them.',
      },
      {
        q: "Why does a subject show fewer (or zero) enrolled students than I expect?",
        a: "The number counts active students only, each once. A student counts if their class has the subject on its curriculum as compulsory, or if they are enrolled in it (Enroll Class or one by one). The \"Compulsory\" badge on the Subjects list is only the Catalog default: what counts is each class's own setting in Subjects → Curriculum. Where a class has it as an elective, only enrolled students count; a class without it on its curriculum adds no one unless they are enrolled.",
      },
      {
        q: "Why can't I enrol a student or class in a subject?",
        a: "The class doesn't offer that subject yet. The Markbook, timetable and report cards only accept subjects the class offers, so add it to the class first in Subjects → Curriculum, then enrol the students.",
      },
      {
        q: "A student changed class. What happens to their old subjects?",
        a: "They stay enrolled until you decide. When you save the new class, Msingi lists any subjects it doesn't offer. Add the subject to the class if it is taught there, remove the student from it, or decide later. Undecided ones are listed under Subjects → Warnings. Marks from the earlier class stay on that term's results unless you tick the term when removing the student.",
      },
      {
        q: "A subject is compulsory in the Catalog but not in one class. Why?",
        a: "The Catalog setting is the default for classes that add the subject later; each class keeps its own compulsory or elective setting. To make classes follow the Catalog, save the subject in the Catalog and accept the offer to update the classes, or use \"Match Catalog\" in Subjects → Curriculum.",
      },
      {
        q: 'What do the Subjects Warnings mean?',
        a: 'Subjects → Warnings compares how many subjects each student takes (compulsory ones included) against the minimum and maximum set for their class or section. The Timetabler sets these rules. A class with no rule shows "No rule configured", so no warning is given for it. Correct the enrolment, or ask the Timetabler to review the rule. The top of the page also lists students enrolled in a subject their class doesn\'t offer: add the subject to the class, or remove the student from it.',
      },
      {
        q: 'What happens when I delete a subject?',
        a: 'The subject is deactivated, not erased. It stops appearing in the catalogue for new use, and its existing records are kept, so past marks and history are not lost.',
      },
      {
        q: 'Can the same subject be taught by different teachers in different classes?',
        a: 'Yes. The subject is one catalogue entry. Each class curriculum links it separately, and the teaching assignment for each class (and stream) names its teacher. Each class-subject link is independent.',
      },
      {
        q: 'What is a class-subject?',
        a: 'A class-subject is one subject in one class, for example Mathematics in Form 3A. It is the unit that enrolments and teaching assignments attach to.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Subjects & Departments\n• Create Subject / Department\n• Edit Subject\n• Delete Subject\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Students ─────────────────────────────────────────────── */
  {
    id: 'students',
    moduleKey: 'students',
    Icon: GraduationCap,
    title: 'Students',
    articles: [
      {
        q: "How do I record a part-time, virtual or homeschooled learner?",
        a: "An admin first turns on Settings → School → Admissions & Payments → Regular and part-time learners. Then Enrol Student and New Application (in Admissions) and the profile (Edit) ask whether the learner is Regular or Part-time and whether they learn at the centre, virtually or by homeschooling. For part-timers, add their days and hours. People with Finance access can also set what the learner pays per hour, day, week, month or term.",
      },
      {
        q: "I corrected a parent's email on a student. What happens to the old parent's login?",
        a: "If the old address belongs to the parent of other children at the school, or the new address already has a parent login, the old parent is treated as a different person: they can no longer see this student in the parent portal, and the student is linked to the new address's login if there is one. If the old address is on no other child's record, it is treated as the same parent changing address: their login moves to the new email and both addresses get a notice. A message after saving says which happened. Clearing a parent email also removes that parent's access to this student.",
      },
      {
        q: "Where can I see which class a student was in during past years?",
        a: "Open the student's profile → Grades → Class history. It lists the class and stream for each academic year. Msingi records it when students are promoted at the end of a year, and when past results are imported.",
      },
      {
        q: 'How do I add a new student?',
        a: 'Go to Students → "Add Student". Fill in the required fields (first name, last name, class, stream) and optional details like date of birth, guardian contacts, and photo. An admission number is generated automatically based on your school\'s configured format.',
      },
      {
        q: 'How do I import students in bulk?',
        a: 'Go to Students → Import → download the CSV template → fill in your student data → upload the file. The import checks each row and reports errors. A class or stream named in the file must already exist, and a house must already exist in Settings. Admission numbers already in Msingi are skipped, not updated, so the import cannot change an existing student\'s class. Opening fee columns create an invoice only for new students. The import writes rows as soon as it runs, so check the file before you upload it.',
      },
      {
        q: 'How do I filter and search students?',
        a: 'Use the filter bar to narrow by Section, Class, Stream, Gender, Status, or Enrolment Year. All active filters are shown as chips. The Export button respects the active filters — what you see is what gets exported.',
      },
      {
        q: 'How do I bulk-select and act on multiple students?',
        a: 'Click the checkbox on any row to select it (or the header checkbox to select the whole page). A bulk action bar appears with options to Deactivate or Permanently Delete selected students. Permanent delete needs an admin-level role or the Permanently Delete Students permission, and an explicit confirmation.',
      },
      {
        q: 'How do I mark a student as transferred or graduated?',
        a: 'Open the student\'s profile → Edit → set Status to "Transferred", "Graduated", or "Withdrawn" → Save. They no longer appear in class lists, the Markbook, registers, reports, rankings, messages or student searches, and their login is switched off. Nothing is deleted. To find them, go to Students, choose the status first, then the class they were last in, and open the student.',
      },
      {
        q: 'Can a student have a portal login?',
        a: "Yes. An admin creates a student portal account from the student's profile → Portal tab. The student logs in with their admission number and a password, and can view their timetable, attendance, grades, behaviour history, and report cards.",
      },
      {
        q: 'How do I set up a parent portal account?',
        a: "From the student's profile → Portal tab. If the student has separate Mother and Father details on file, you'll see two independent cards — 'Mother's Portal Account' and 'Father's Portal Account' — each created and reset on its own, so no one has to share a password to see their child's information. A student with only a single, combined parent contact on file has no separate Mother or Father cards. Either way, parents see their child's attendance, grades, fees, report cards, and can message teachers.",
      },
      {
        q: 'Can I grant portal access to many students at once?',
        a: 'Yes. Select multiple students in the list → the bulk action bar shows "Grant Portal Access". This creates login accounts for all selected students who do not already have one and returns a created/skipped summary.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Student List\n• View Student Profile\n• Add Student\n• Edit Student\n• Deactivate Student\n• Export Students (CSV)\n• Import Students (CSV)\n• Promote Students to Next Class\n• Manage Student Portal Accounts\n• Resolve Duplicate Student Records\n• Permanently Delete Students\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
      {
        q: 'Can I reactivate a deactivated student?',
        a: 'Yes. Open the student\'s profile — an inactive, withdrawn, graduated, or transferred student always shows a Reactivate action (anyone with Edit Student can use it). Reactivating sets status back to active and the student immediately reappears in their class/stream roster.',
      },
    ],
  },

  /* ── Teachers ─────────────────────────────────────────────── */
  {
    id: 'teachers',
    moduleKey: 'teachers',
    Icon: Users,
    title: 'Teachers',
    articles: [
      {
        q: 'How do I add a teacher?',
        a: 'Go to HR and click "Add Staff", then fill in the staff member\'s details. This creates the staff record only. It does not create a login. To give them a login, open their record in HR and choose Create Login Account. Msingi creates the account with a temporary password and emails them a welcome message. They must set a new password at first sign-in. You can also invite a user from Settings → Users and assign their role there.',
      },
      {
        q: 'How do I import teachers in bulk?',
        a: 'Use the teacher import (download the CSV template, fill in the staff data, then upload). Each imported teacher who does not already have a login gets one created automatically. Check the import result for any rows that were skipped or had errors.',
      },
      {
        q: 'How do I assign a teacher to a class or subject?',
        a: 'In Timetable → Subject allocation (timetabler, admin, principal or deputy). Find the class and subject, click Assign teacher and pick the teacher; where the class has streams, each stream has its own row. Set lessons per week there too. A teacher\'s profile shows their assignments read-only, with a button that opens Subject allocation for them. The subject must already be in that class\'s curriculum (Subjects → Curriculum).',
      },
      {
        q: 'Why can\'t I remove a subject from a class\'s curriculum?',
        a: 'Because something still uses it: students are enrolled in it, a teacher is assigned to it, or it has lessons on this year\'s timetable. The message says which. Remove the teacher in Timetable → Subject allocation and the lessons in the class\'s timetable, then remove the subject. This stops a subject the class does not take from appearing on the timetable.',
      },
      {
        q: 'What do the coloured boxes in Subject allocation mean?',
        a: 'Each box is a count and a filter: click it to see only those subjects. Needs attention: everything not finished. No teacher: nobody is assigned. No lessons/week: there is a teacher, but lessons per week is missing. To place: some lessons are not on the timetable yet. Too many: more lessons on the timetable than it needs. Needs a stream: the teacher is on the whole class and must be moved to a stream. Teacher away: the teacher is on leave or no longer at the school. Done: teacher set and lessons placed. Some boxes appear only when there is something in them.',
      },
      {
        q: 'Subject allocation says "Needs a stream", or says to select which stream a teacher covers. What do I do?',
        a: 'That teacher was assigned to the whole class before the class had a stream, or before the subject was compulsory there. Now each stream needs its own teacher. On that row click Move to stream (lessons per week, doubles and room are kept), or × if they do not teach it. To assign a different teacher, use the row just below that names the stream. Put every student in their stream first (Classes → the class): a teacher assigned to a stream sees only the students in that stream.',
      },
      {
        q: 'Can a teacher be assigned to several classes and streams?',
        a: 'Yes. Each assignment is one class, subject and stream. A teacher can have as many as needed. A compulsory subject in a class with streams needs an assignment for each stream.',
      },
      {
        q: 'What can a teacher edit on their own profile?',
        a: 'Teachers can update their phone, address, qualifications, specialisation, next-of-kin contact, and personal meeting links (Zoom PMI / Google Meet) from Profile — no admin approval required. Name, email, and role changes need an admin.',
      },
      {
        q: 'How do I deactivate a teacher who has left the school?',
        a: "Open the teacher's profile and set their status to Inactive (or On leave, or Terminated, where the school uses those). Their record is kept, and so are the marks, attendance and lesson coverage they recorded. Deleting a teacher from the list does the same: it marks the record inactive and keeps its history. Their login is not changed by this, so disable the login separately in Settings → Users if they should no longer sign in.",
      },
      {
        q: 'How do I filter and search teachers?',
        a: 'Use the filters to narrow the list by Department or Status. Export downloads the teacher list as CSV.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Teacher List\n• View Teacher Profile\n• Add Teacher\n• Edit Teacher\n• Delete Teacher\n• Export Teachers (CSV)\n• Import Teachers (CSV)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Admissions ───────────────────────────────────────────── */
  {
    id: 'admissions',
    moduleKey: 'admissions',
    Icon: ClipboardList,
    title: 'Admissions',
    articles: [
      {
        q: 'How does the admissions pipeline work?',
        a: 'Applications move through stages: Enquiry → Application → Assessment → Interview → Offer → Acceptance → Enrolled (or Withdrawn / Rejected). You can move an application to the next stage at any time.',
      },
      {
        q: 'How do I create a new application?',
        a: "Go to Admissions → 'New Application'. Fill in the applicant's details (Full Names, Gender, and Date of Birth are required), select the target class and academic year, and add at least one parent — Mother and/or Father, entered separately with their own name and email (email is required for any parent you name, so they can get their own portal login later). A unique application reference is generated automatically.",
      },
      {
        q: 'How do I enrol an accepted applicant as a student?',
        a: "Once an application reaches 'Acceptance', open it and click 'Enroll Student' — a deliberate, one-time action that creates a real student record pre-filled from the application and assigns the permanent admission number at that exact moment. Safe to click twice: an already-enrolled application returns the same student rather than creating a duplicate.",
      },
      {
        q: 'Can I track notes and communication per application?',
        a: 'Yes. Each application has a stage history log showing every status change with the staff member who made it and a timestamp. You can add notes when changing stages.',
      },
      {
        q: 'Are admission fees billed when a student is enrolled?',
        a: 'Only if the school has set a fee structure to generate automatically on enrolment. That structure must apply to all students. Each new student then gets a draft invoice. Finance reviews the draft and issues it, so nothing reaches the parent until it is issued. The admission fee is not marked as non-refundable, there is no refund process for the caution fee, and admission charges cannot be limited to one class. Term fees are billed separately, through Finance → Term Billing or Fee Structures.',
      },
      {
        q: 'Where do I see the admissions funnel overview?',
        a: 'The Dashboard → Admissions Pipeline bar chart shows counts by stage. For full detail, go to Admissions — the board view shows all active applications grouped by stage.',
      },
      {
        q: 'How do I share the public enquiry form?',
        a: 'Open Settings → School → Public Enquiry Form and switch it on, then copy the link it shows (https://your-school…/enquire/your-school). Parents fill in a short form — their name, phone and optional email, the child’s age and the class they are asking about, whether they have had a tour or an assessment, and where they heard about the school. Every field is optional, but at least one contact method is required so the school can follow up. Submissions appear in Admissions at the Enquiry stage with a "Web form" badge; the source and tour/assessment flags are on the applicant panel and can be updated as follow-up happens. The form is off until a school turns it on, and unknown or disabled schools get a plain 404.',
      },
      {
        q: 'What happens after a parent sends an enquiry?',
        a: 'The enquiry lands in Admissions at the Enquiry stage, marked "Web form", with the parent’s name, phone and email, the learner’s age and class, the tour and assessment answers, and where they heard about the school. Staff who hold Admissions permissions get an in-app notification. Open the card to call the family; after the call use Edit → Enquiry Follow-up to set the tour and assessment to Yes or No (or leave Not sure) and add a note. The board badges and the follow-up filter ("Tour not had / not sure", "Assessment not done / not sure", "From the web form") show who still needs action, and every field is included in the CSV export. The form can be switched off again at any time in Settings → School.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Pipeline\n• Add Applicant\n• Edit Applicant Details\n• Move Pipeline Stage\n• Export Applicants (CSV)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Attendance ───────────────────────────────────────────── */
  {
    id: 'attendance',
    moduleKey: 'attendance',
    Icon: CalendarDays,
    title: 'Attendance',
    articles: [
      {
        q: "Why does a learner say \"Not expected today\"?",
        a: "They are part-time and today is not one of their days. \"All Present\" and the other All buttons leave them out, and they do not count as unmarked. If they come anyway, mark them one by one. Their days are set on their student profile.",
      },
      {
        q: 'How do I mark attendance for my class?',
        a: 'Go to Attendance → select the date and class (and stream, if the class has more than one — see below) → mark each student as Present, Absent, Late, or Excused → click Save. Each class or stream has one register per date. Saving again for the same date updates that register; it never creates a second one.',
      },
      {
        q: 'What happens to a student I leave unmarked?',
        a: "Nothing is recorded for them that day. They are not counted absent, and their parents get no absence alert. Marking is not compulsory, so you can save a register while leaving out a student who joined later. To add them afterwards, open the same date, mark them and save. Adding students who had no record does not need an amendment; changing a student who is already saved asks you to confirm.",
      },
      {
        q: 'My class has multiple streams (e.g. Year 3A and 3B) — why do I have to pick one before I can mark attendance?',
        a: 'Each stream runs its own timetable — often a different time and sometimes a different room — so it needs its own register, not one list merging every stream together. The stream picker only appears when a class genuinely has more than one stream; a class with just one (or none) works exactly as before, no extra step. If you teach today\'s scheduled period for that class/stream, a small chip near the top of the page shows the matching subject and period from your timetable — purely a confirmation that you\'re marking the right register, it never blocks you from taking attendance outside that exact period.',
      },
      {
        q: 'Can I mark the whole class present at once?',
        a: 'Yes. Above the register is a "Quick mark" row with All Present, All Absent, All Late and All Excused. Each sets every student in the register to that status in one click. Then change any exceptions individually before saving.',
      },
      {
        q: "Where can I see a student's full attendance history?",
        a: "Open the student's profile — the Attendance tab shows their complete record with a monthly summary table and overall attendance percentage.",
      },
      {
        q: 'What does the attendance percentage mean?',
        a: 'The percentage shows Present days ÷ Total school days recorded. Below 80% is highlighted amber; below 60% is red. These thresholds also drive the "at-risk students" panel in Leadership Analytics.',
      },
      {
        q: 'Can I edit attendance after saving?',
        a: 'Yes, if your role has edit permission for attendance. Reopen the register for that date and class, make the changes, and save again.',
      },
      {
        q: 'Do teachers only see their own classes?',
        a: "Yes, from two separate sources. A subject teacher sees the classes/streams they're assigned to teach. A form/homeroom teacher (set per stream from Classes → open a class → edit a stream → Form Teacher) also sees their own homeroom stream here — for daily attendance only — even if they don't teach a subject there. Admins, deputy principals, and Section Heads (within their section) see every class.",
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Register\n• Mark and Correct Attendance\n• Export / Print Register\n• School-Wide Report\n• View Absent Students & Contact Details\n• Attendance Conflicts (Present/Absent Mismatch)\n• All Classes (not just assigned) — lets a role or person see and mark every class, not only their own teaching or form-teacher classes\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
      {
        q: 'Can I take attendance straight from my dashboard?',
        a: 'Yes. Your Dashboard\'s "Today\'s Timetable" widget lists each of your lessons for today, with a "Take Att." shortcut on each row that opens Attendance with that lesson\'s class (and stream, if it has one) already selected. The button switches to "✓ Att." once that class/stream\'s register has been submitted for the day.',
      },
    ],
  },

  /* ── Timetable ────────────────────────────────────────────── */
  {
    id: 'timetable',
    moduleKey: 'timetable',
    Icon: Clock,
    title: 'Timetable',
    articles: [
      {
        q: 'How do I build a class timetable?',
        a: 'Go to Timetable → select a class. If that class has streams, select a stream too — each stream runs its own timetable, so you build one stream at a time (a whole-class entry like Assembly can still be added by leaving the stream as "Whole class"). Click any empty cell in the grid → choose subject, teacher, and room → Save. Repeat for each period across the week. A lesson that would put the teacher, class or room in two places at once is refused, whether the other lessons of that teacher were saved under their staff record or their login.',
      },
      {
        q: 'In Bell Schedules, how do I mark a row as a break or lunch?',
        a: 'Tick the Break box on that row. A ticked row is a break: no lessons can be placed in it. Leave it unticked for lesson periods. Renaming a row does not change this, so after editing names or times, check the Break ticks. A row named like a break but not ticked (or "Period 4" ticked as a break) is outlined in amber, and saving tells you which rows to check.',
      },
      {
        q: "Why do I have to pick a stream before I see the timetable?",
        a: 'Because two streams of the same class can have different lessons at the same time — e.g. 4A doing Maths while 4B does English, same period. Picking a stream shows exactly that stream\'s lessons, plus any lesson entered for the whole class.',
      },
      {
        q: 'Does picking a subject fill in the teacher automatically?',
        a: "Yes, if that subject already has a teaching assignment for the class (and stream, if it has one) — the teacher and their preferred room are filled in automatically, with a note confirming the auto-fill. You can still change either manually. If no assignment is found, the form says so and you fill in the teacher and room yourself.",
      },
      {
        q: 'Can I record an assistant or co-teacher on a lesson?',
        a: "Yes. Each lesson slot has an optional \"Assistant teacher\" field, shown alongside the main teacher on the grid, printouts, and CSV export. It's for display and scheduling only — it doesn't grant the assistant teacher any attendance or grading access for that class, and isn't checked for double-booking.",
      },
      {
        q: 'Does the system detect teacher or room conflicts?',
        a: 'Yes. Assigning a teacher or room already in use at the same period returns a 409 conflict error and blocks the save. (This check looks at the main teacher only, not an assistant teacher.)',
      },
      {
        q: 'Can one teacher take two year groups in the same lesson?',
        a: 'Yes. When you add or edit the lesson, choose the other classes under "Also for other classes". It is one lesson for the teacher and the room, it shows on every class\'s timetable, and each class keeps its own register and marks. Every class needs the subject in its curriculum and a lesson period at exactly that time in its bell schedule. For the automatic timetable, link the classes in Timetable → Subject allocation with Together.',
      },
      {
        q: "Each stream has its own teacher for an optional subject. How do I set that?",
        a: "Go to Timetable → Subject allocation and find the subject. When you add a teacher, choose the stream instead of Whole class. If a teacher is already there for the whole class, click Move to stream. Each stream then gets its own lessons, and the two streams can have the subject at the same time. The teacher sees only their stream's register and marks for it. Check first that each student is in the right stream on their profile.",
      },
      {
        q: "How do I stop students having too many free lessons in a day?",
        a: "Go to Timetable → Days & rules and turn on 'Most free lessons a student has in a day', then generate. Timetable → Student days lists each student's lessons and free lessons per day and why someone has too many, for example a subject with no teacher or too few lessons a week. Free periods show to students and parents as Private study. Part-time, virtual and homeschool students are not counted.",
      },
      {
        q: "Can two optional subjects be taught at the same time?",
        a: "Yes, when no student in the class takes both. Generate does this automatically from who is enrolled in each option, so there is no rule to set. To see which ones, go to Timetable → Subject allocation → Options that can run together and choose the class. An option with nobody enrolled is kept apart from every other lesson, so enrol its students first. Two options with the same teacher cannot run together.",
      },
      {
        q: 'Can I bulk-load a timetable?',
        a: 'Yes. Use the Import button to upload a CSV of all slots. Download the timetable template for the correct column format.',
      },
      {
        q: 'What is Emergency Online Learning Mode?',
        a: "When enabled in Settings → School (Emergency Online Learning), every timetable slot shows a Join button using each teacher's saved meeting link. Students see the same Join buttons in their portal.",
      },
      {
        q: 'How do teachers save their meeting links?',
        a: 'Go to Profile → Online Meeting Links → paste your Zoom PMI URL and/or Google Meet URL → Save. These links appear automatically when Emergency Mode is active.',
      },
      {
        q: 'What do the colours on a timetable mean?',
        a: "On a class's or student's timetable each subject has its own colour. On a teacher's timetable each class (or stream) has its own colour. Printed timetables use the same colours. In Rooms, a double-booking is outlined in red.",
      },
      {
        q: 'Why do I only see "My Timetable" instead of the full scheduling console?',
        a: 'The whole-school Scheduling Engine (Class Grid, Teacher View, Institution overview, Rooms, Cover/Subs) is a separate, more restrictive grant — Manage Whole-School Timetable (Admin Console), below. Everyone else — teachers, section heads, parents, students — automatically gets the read-only Portal instead: your own weekly schedule, your children\'s, or your section\'s. This is not something you can be "half-granted" into: you either see your own Portal, or (with the Admin Console permission, or if your role is Admin/Principal/Deputy/Timetabler) the full console.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Timetable\n• Manage Rooms\n• Configure Bell Schedule\n• Import Timetable (CSV)\n• Export Timetable (CSV)\n• Manage Whole-School Timetable (Admin Console)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── eLearning ────────────────────────────────────────────── */
  {
    id: 'elearning',
    moduleKey: 'elearning',
    Icon: MonitorPlay,
    title: 'eLearning & Online Sessions',
    articles: [
      {
        q: 'How do I schedule an online class?',
        a: "Go to eLearning → Online Sessions → Schedule Session. Step 1 chooses the audience. Step 2 gives the details: the platform, date, time and duration. Platforms are Google Meet and Zoom. Zoom can be chosen only when the school's Zoom account is configured; otherwise it is greyed out.",
      },
      {
        q: 'Do I need to connect Google or Zoom to Msingi?',
        a: 'It depends on what you use. Online Sessions does not need a sign-in: it uses the meeting link you saved in Profile → Online Meeting Links. Google Classroom courses and scheduling Google Meet through Google Calendar need a Google Workspace connection, using "Connect Google Classroom" or "Connect Google Meet". Zoom sessions use the school\'s Zoom account, which must be configured first.',
      },
      {
        q: 'Where do students see scheduled sessions?',
        a: 'Session lists are shown to staff who hold the eLearning read permission. Students see Join buttons on their Student Portal dashboard when Emergency Online Learning Mode is switched on.',
      },
      {
        q: 'Can I cancel a session?',
        a: 'Yes. A cancelled session no longer appears in the list of upcoming sessions.',
      },
      {
        q: "What if I haven't saved my meeting link yet?",
        a: "Sessions that use your own link need that link saved in Profile → Online Meeting Links first. The scheduling form warns you if it is missing, and links to your profile to add it.",
      },
      {
        q: 'What does the Google Classroom part of eLearning do?',
        a: 'For a connected Google Classroom course, the eLearning page shows Classwork (assignments, questions and material), People (the enrolled students) and Grades. Students must be enrolled in the Google Classroom course for them to appear there.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Courses & Resources\n• Create / Upload Content\n• Edit, Grade and Delete Assignments; Edit Sessions\n• Delete Courses, Coursework and Sessions\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Finance ──────────────────────────────────────────────── */
  {
    id: 'finance',
    moduleKey: 'finance',
    Icon: Wallet,
    title: 'Finance',
    articles: [
      {
        q: 'How do I undo or refund a payment?',
        a: 'Go to Fees → Payments and click Reverse or refund. Choose "entered by mistake" to undo the whole payment, or "money was given back" for a refund of all or part of it. Give a reason. The original entry stays on record. An Admin must tick Reverse or Refund Payments for your role first. If a refund itself was a mistake, click Undo refund on its row.',
      },
      {
        q: 'A parent paid by M-Pesa but the invoice is still unpaid. Where is the money?',
        a: 'Usually the wrong invoice number was typed. Look in Finance → Payments → Unmatched M-Pesa, click Match and choose the invoice. One payment can be split between two children.',
      },
      {
        q: 'How do I invoice for something that is not a school fee, such as hall hire?',
        a: 'An Admin first switches on Income, Expenses and Accounts in Finance, and ticks Income for your role in Roles & Permissions. Then go to Finance → Income → Invoices → New invoice. It never shows on a learner\'s fees, report card or parent portal.',
      },
      {
        q: 'How do I see what is in each bank, cash or M-Pesa account?',
        a: 'Go to Finance → Accounts. Add each account with its starting balance, then choose where each kind of payment received goes. Spending comes off the account you choose when you record the payment.',
      },
      {
        q: 'How do I record something the school paid for, or a bill to pay later?',
        a: 'Go to Finance → Expenses → New expense. Enter who is paid, what for, the category and the amount. If it is not paid yet, it waits under Bills to pay. An Admin must tick Expenses for your role, and Record Payments of Expenses if you also record payments.',
      },
      {
        q: 'How do we choose who approves expenses?',
        a: 'An Admin opens Finance → Settings → Who approves expenses and adds steps, such as Finance for any amount, then Principal from 10,000. Nobody can approve an expense they recorded. Approvers get a notification and see what waits for them in Finance → Expenses → Approvals.',
      },
      {
        q: 'I budgeted for Sports Day. Where do I record what we actually spend?',
        a: 'Go to Finance → Expenses → New expense and choose Sports Day under Activity, department or project. For things asked for through Inventory → Requisitions, open Finance → Expenses → Requests to buy and click Record purchase. Finance → Budget → Planned and spent then shows what is spent and what is left.',
      },
      {
        q: 'Can I invoice a parent without typing their details again?',
        a: 'Yes. In Finance → Income → Customers → New customer, or while making an invoice, search by the parent\'s or child\'s name, phone or email and pick the parent. Their name, phone and email are filled in.',
      },
      {
        q: 'How do we change the categories, and do we type them again for Inventory?',
        a: 'Kinds of expense and income are in Finance → Settings. Inventory has its own categories, in Inventory → Categories. In Finance → Settings → Inventory categories, choose which kind of expense each one is bought under, or add it as a new kind without typing it.',
      },
      {
        q: 'How do I set a budget, and what happens if we go over it?',
        a: 'Go to Finance → Budget → New budget. Make one for the whole school, or for one activity, department or project such as Sports Day. Choose a month, a term, an academic year or your own dates. Msingi warns the person recording an expense and the person approving it when it goes over. It never stops the expense.',
      },
      {
        q: 'How do I check our records against the bank statement?',
        a: 'Go to Finance → Accounts → Bank matching. Choose the account and dates, tick each line that is on the statement, then type the balance on the statement to see any difference. Ticking changes no amount.',
      },
      {
        q: 'Can I upload a bank or M-Pesa statement?',
        a: 'Yes, as a CSV file. Go to Finance → Accounts → Statements, choose the account, then Upload statement. Use the bank\'s own CSV or Download template. It is kept as a draft: Msingi finds what is recorded already and lists the rest, and no balance changes until you confirm the lines, one by one, several, or all that are ready. Uploading the same file twice adds nothing twice.',
      },
      {
        q: 'Where are the reports for our accountant?',
        a: 'In Finance → Reports: Income and expenses, Who owes us, Who we owe, Who we paid, and Budget. Choose a period or a school term, then Print or Download for Excel. An Admin must tick Finance Reports for your role.',
      },
      {
        q: 'How do salaries show in Finance?',
        a: 'When HR marks a salary as paid in HR → Payroll, with the date and account. Finance sees the total for the day, not what each person earns. To correct a mistake, use Mark as not paid; a paid salary cannot be deleted.',
      },
      {
        q: "How do I bill part-time learners?",
        a: "Set each learner's rate on their profile. Then go to Finance → Part-time, choose the dates and click Show learners. Check the quantities, which come from planned days or from the register, and click Create draft invoices. Issue the drafts in Invoices. To keep part-timers out of the regular fees, choose Who Pays → Regular only when you create a fee structure. The tab appears only if your school turned on Regular and part-time learners.",
      },
      {
        q: 'How do I set up fee structures?',
        a: 'Go to Finance → Fee Structures → "Add Structure". Define the fee type (tuition, boarding, transport, etc.), amount, and which classes it applies to. Fee structures are reusable templates for creating invoices.',
      },
      {
        q: 'How do I create a fee invoice for a student?',
        a: 'Invoices are not typed in one at a time. They come from four places: a fee structure (Finance → Fee Structure → Generate Invoices, one invoice per matching student); Term Billing (transport and extra-curricular for a term); automatic draft invoices for new admissions, if the school has set this up; and the student import, for opening fees on new students. There is no "New Invoice" button, so a single student\'s extra charge needs a fee structure that targets that student.',
      },
      {
        q: 'How do I record a payment?',
        a: 'Open the invoice → "Record Payment" → enter the amount, date, method (M-Pesa, bank transfer, cash, cheque), and reference number → Save. The invoice status and balance update automatically.',
      },
      {
        q: 'What do the invoice statuses mean?',
        a: 'Draft = created but not yet issued (admission invoices start as drafts, so you can review them first). Unpaid = issued, nothing paid yet. Partial = some amount paid, balance remains. Paid = fully settled. Void = cancelled. "Overdue" is not a status: it is shown on the Overdue tab for any unpaid or partial invoice past its due date.',
      },
      {
        q: 'How do I bill transport and extra-curricular activities for a term?',
        a: 'Go to Finance → Term Billing. Choose the academic year and term, then click Preview. Nothing is created yet. The preview lists who will be billed, with their charges and the due date (the end of the term\'s first week), and who will not be billed, with the reason. Fix the reasons, preview again, then click Create term invoices. Running it again is safe: students already billed for that term are skipped. Changes made after a run (a new enrolment, a changed fare) need a new invoice.',
      },
      {
        q: 'How does early payment work?',
        a: 'Early payment means paying by the first day of the term. Term invoices carry the discount from the school\'s early-payment policy. A payment does not apply the discount on its own: the bursar confirms it in Finance → Term Billing → Early payment, after checking that the payment was received on or before the deadline. The deadline can be changed until the discount is confirmed. For fee-structure invoices, early payment still applies automatically when a payment lands before the deadline.',
      },
      {
        q: 'Can I enrol several students in an activity at once?',
        a: 'Yes. Go to Finance → Extra-Curricular. Pick a class, search, and tick the students. Choose the activity and the dates, then click Enrol. Each student gets their own enrolment. Students already in that activity are skipped and the message says why. To stop billing for a student in an activity, click End and give the date.',
      },
      {
        q: 'How do transport fares work?',
        a: 'Each route has a one-way fare and a two-way fare per term. When you assign a student to a route, you choose which fare they pay. The Direction (to school, from school, both) only sets the pickup label and does not change the amount. A student with no fare type, or a route with no fare for that type, is not billed and appears under "Not billed" in Term Billing.',
      },
      {
        q: 'How do I accept M-Pesa payments?',
        a: 'A School Admin sets this up in Settings → School, in the M-Pesa section. Enter your Daraja API credentials (Consumer Key, Consumer Secret, Paybill or Till number, STK Push Passkey, Environment, and the public callback base URL). Finance staff then see STK Push and automatic reconciliation work with no extra steps.',
      },
      {
        q: 'How do I generate a fee statement for a parent?',
        a: "There is no separate fee-statement PDF yet. The Finance tab on the student's profile lists every invoice and payment for that student, with the balance. Use that to answer a parent's question about fees.",
      },
      {
        q: 'Can I import opening balances for students?',
        a: 'Only for new students. The student CSV import can create an opening-fee invoice (openingFeeTitle, openingFeeAmount, openingFeePaid, openingFeeDueDate) when it creates a student. A student who is already in Msingi is skipped by the import, so their balance cannot be imported this way. There is no screen for adding one invoice to an existing student, so a balance brought forward for an existing student cannot be recorded in Msingi yet. A balance-only import for existing students is planned but not yet available.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Invoices\n• Create Invoice\n• Void Invoice\n• View Payments\n• Record Payment\n• Print Receipts / Invoices\n• Manage Fee Structures\n• Import Finance Data (CSV)\n• Configure M-Pesa Integration\n• Run Term Billing\n• Confirm Early Payment\n• Manage Extra-Curricular Activities & Enrolments\n• Reverse or Refund Payments\n• Income: Extra Invoices, Items, Customers, Other Income\n• Expenses: Bills, Suppliers, Categories, Payroll Totals\n• Record Payments of Expenses\n• Budgets\n• Finance Reports\n• Money Accounts & Transfers\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Behaviour ────────────────────────────────────────────── */
  {
    id: 'behaviour',
    moduleKey: 'behaviour',
    Icon: Scale,
    title: 'Behaviour & Pastoral',
    articles: [
      {
        q: 'How do I record a behaviour incident?',
        a: 'Go to Behaviour → "Record Incident". Select the student, choose Merit or Demerit, set the category (Classroom, Corridor, Sports, etc.), severity, and points, add a description, and Save.',
      },
      {
        q: 'What is the Behaviour Point System (BPS)?',
        a: 'The BPS tracks each student\'s merit and demerit points. Demerit points move a student through five intervention stages, counted over a rolling 90-day window: Stage 1 Verbal Check-in (5 points, class teacher), Stage 2 Formal Review (10 points, head of year or coordinator), Stage 3 Behaviour Support Plan (20 points, senior staff), Stage 4 Leadership Referral (35 points, deputy or principal), Stage 5 Disciplinary Panel (50 points, principal or committee).',
      },
      {
        q: 'How do students earn milestone badges?',
        a: 'Merit points earn milestone badges: Bronze at 25 points, Silver at 50 points, and Gold at 100 points. The current badge shows on the student profile and the Behaviour dashboard.',
      },
      {
        q: 'How do students or parents appeal a demerit?',
        a: 'A staff member with the right permission submits an appeal against an incident, and the appeal is recorded against that incident. Appeals are resolved by staff who hold the update permission. Parents cannot submit an appeal through the parent portal; they raise it with the school.',
      },
      {
        q: 'Can points be reset?',
        a: 'Yes. A points reset moves the starting point for the running total. It does not delete any incident. The reset date is kept, and the incident history stays complete. Only a user with the Delete Records permission, or a behaviour officer, can reset points.',
      },
      {
        q: 'Can all teachers record behaviour for any student?',
        a: 'Behaviour is school-wide. A staff member who holds the Record Incident permission can record for any student in the school, not only students in their own classes. Behaviour officers, set in the behaviour settings, also get access.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Incidents & BPS\n• Record Incident / Award Points\n• Edit Records; Add and Edit Categories\n• Delete Records and Categories; Reset Points\n• Export Incident Log (PDF)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Student Council ──────────────────────────────────────── */
  {
    id: 'council',
    moduleKey: 'council',
    Icon: Megaphone,
    title: 'Student Council',
    articles: [
      {
        q: 'What is the Student Council module?',
        a: 'A feedback desk run by students, overseen by a staff patron. Students file suggestions and grievances, upvote each other\'s ideas, follow the council\'s replies, and can stand for a seat and vote in council elections. The council triages what students raise; the patron keeps oversight and handles anything sensitive.',
      },
      {
        q: 'How do we set it up?',
        a: 'Students do not set the council up — the school does, in three steps. 1) Enable the module in Settings → Modules (it is on by default, but a school can switch it off). 2) Decide who oversees it: admins, principals and deputy principals are patrons automatically; for anyone else, tick the Student Council permissions under Settings → Roles & Permissions. 3) Form the council — appoint members, or run an election so students choose them.',
      },
      {
        q: 'Who are the patrons and what do they see?',
        a: 'Admin, Principal and Deputy Principal roles act as the council patron. The patron sees every case with the reporter\'s identity (including anonymous cases), internal council notes, safeguarding cases, and can appoint members, run elections, and close or reassign any case. Schools can also give a custom role the patron console by ticking the "Triage, Resolve or Escalate Cases" permission.',
      },
      {
        q: 'How do we appoint council members?',
        a: 'Open Student Council → Members → Appoint. Search for an active student, enter the position (e.g. "Class Representative" or "Chairperson"), and save. Appointed members can open the council queue on their own Student Council page and triage cases. Remove a member from the same tab when their term ends.',
      },
      {
        q: 'How do council elections work?',
        a: 'Open Student Council → Elections → New Election. Give it a title and term, set the nomination and voting dates, and add each position with its number of seats. Students nominate themselves during nominations; the patron approves or rejects candidates during vetting. During voting each student casts one secret ballot per seat. When the election is closed, Msingi counts the votes, publishes the results, and seats the winners as council members automatically.',
      },
      {
        q: 'How do students file feedback?',
        a: 'Students open Student Council from their dashboard (the megaphone icon). In "Have your say" they pick Suggestion or Grievance, a category, a title and details, then file it. They can tick "Post anonymously" to hide their name and class from other students and the council. "My cases" shows the council\'s replies and lets them reply or withdraw, "Suggestions" is the school-wide ideas wall they can upvote, and "Elections" is where they stand and vote.',
      },
      {
        q: 'Who can see my name on an anonymous case?',
        a: 'Other students see "Anonymous" and no class. Council members also see "Anonymous" — anonymity hides the reporter from them too. School staff (the patron) can always see who filed it; that is how safety follow-ups and safeguarding work. Anonymous cases are never shown to teachers in the read-only staff feed either.',
      },
      {
        q: 'What happens to safeguarding cases?',
        a: 'Anything filed under the Safety category, or any message that mentions abuse, threats, bullying, self-harm and similar disclosures, is escalated to the staff patron immediately. Council members cannot close or merge it, and it never appears in the student queue or the teacher feed. Only school staff can decide it.',
      },
      {
        q: 'What do teachers see?',
        a: 'Teachers (or any non-patron staff) granted only "View Cases & Council Queue" get a read-only staff feed: what students are saying and where each case stands. Reporter identities are masked, safeguarding and patron-held cases are excluded, internal notes are hidden, and there are no actions — no replies, no status changes. The full patron console requires a patron role or the "Triage, Resolve or Escalate Cases" permission.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Cases & Council Queue (read-only feed; also the read half of the patron console)\n• Triage, Resolve or Escalate Cases (the patron console and case decisions)\n• Run Elections & Vet Candidates\n• Appoint Council Members\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Exams ────────────────────────────────────────────────── */
  {
    id: 'exams',
    moduleKey: 'grades',
    Icon: ClipboardCheck,
    title: 'Exams',
    articles: [
      {
        q: 'How do I create an exam?',
        a: 'Go to Exams → "New Exam". The Exams module is for scheduling: enter the exam title, subject, class, term, type, date, start time, duration, room and the maximum score. Marks are not entered here. They are entered in the Markbook (Grades). An exam has a status of Scheduled, In progress, Completed or Cancelled.',
      },
      {
        q: 'Where do exam marks get entered now?',
        a: 'In the Markbook, under Grades. Exam results are no longer entered or stored on the Exams page. The Exams page only schedules the sitting. If you have older results on the Exams page, they were moved to the Markbook.',
      },
      {
        q: 'What is an Exam Series?',
        a: 'An Exam Series groups related exams together, for example an End-of-Term 1 series. The series is for scheduling and organising. Marks for a report card come from the Markbook, not from the series.',
      },
      {
        q: 'Who can move an exam to In progress, Completed or Cancelled?',
        a: "Teachers, Exams Officers and admins, as before. Any other role can once its row is ticked in Settings → Roles & Permissions → Exams: \"Exams: create and edit exams\" to start or complete an exam, \"Exams: cancel or delete exams\" to cancel one. Cancelled and Completed are final.",
      },
      {
        q: 'I moved a student to another stream. Do their marks move too?',
        a: 'Yes, from v5.315.4. When a student moves to another stream of the same class, or gets a stream for the first time, the marks already entered for them in that class move with them. Changing the student\'s class does not move marks: they stay with the class they were earned in.',
      },
      {
        q: 'I am a class teacher. Why did other subjects show "—" on my class\'s report cards?',
        a: 'Before v5.315.3 a class teacher only saw the assessment columns for the subjects they teach; other subjects showed "—" with only the average. The marks were never lost. Now the class teacher (and assistant class teacher) of a stream sees every subject\'s marks for that stream on Report Cards and on a student\'s profile. Changing those marks is still for the subject teacher, in the Markbook.',
      },
      {
        q: 'My saved marks look missing in the Markbook. Do I enter them again?',
        a: 'No. When you open a sheet the Markbook shows "Loading saved marks…" until the marks already saved are on screen, then opens the grid. If a red "Couldn\'t load your saved marks" banner appears, press Retry rather than re-entering. You can also check what is saved in the Mark List. If Save says "Nothing new to save", every mark on the sheet is already saved.',
      },
      {
        q: 'How are exam marks locked or approved now?',
        a: 'Through the Markbook. A teacher submits marks for a class and subject, a reviewer approves or rejects them, and approved marks are locked. Locked marks cannot be changed until an unlock is approved. Publishing a report card is blocked while any mark for that class and term is not yet approved, unless an administrator records a documented bypass. See the Grades help for the steps.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: 'Settings → Roles & Permissions → Exams has one row for each tab of this page: Exams (see, create and edit, cancel or delete), Markbook (see marks, enter and edit), Mark List (their own classes, whole school, download), Review, Reminders, Kindergarten Templates, Past Results and Configuration. A row shows only the boxes that do something: V to see, E to change, D to delete. A tab whose row is not ticked is hidden.\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Grades & Assessment ──────────────────────────────────── */
  {
    id: 'grades',
    moduleKey: 'grades',
    Icon: BarChart3,
    title: 'Grades & Assessment',
    articles: [
      {
        q: 'What is the CA / HW / MT / ET system?',
        a: 'CA = Continuous Assessment, HW = Homework, MT = Mid-Term test, ET = End-Term exam. Each component has a configurable percentage weight that adds up to 100% of the final grade. Your school may use other names.',
      },
      {
        q: 'Can we rename an assessment type, e.g. HW to PR?',
        a: 'Yes. In Exams → Configuration → Assessment Types, change the type and name, then choose the term the new name starts from. Marks stay where they are, and report cards for earlier terms keep the old name. Do not add a new type for this, because it would start with no marks.',
      },
      {
        q: 'How do I enter marks in the markbook?',
        a: "Go to Grades → Markbook → select the term, class, and subject → enter each student's score per assessment component → Save. Scores are validated against the maximum marks configured.",
      },
      {
        q: 'How are grade letters assigned?',
        a: "Grade letters (A, B, C, D, E or your school's custom scale) are mapped from the weighted percentage using grade boundaries set in Academic Config.",
      },
      {
        q: 'What is the Academic Health dashboard?',
        a: 'Leadership Analytics shows average scores per class for published grades, sorted lowest to highest. Classes below 50% average are flagged for attention.',
      },
      {
        q: 'What is grid mark entry?',
        a: 'Grid mark entry lets you enter marks for an entire class at once in a spreadsheet-style table — one row per student, one column per assessment. This is faster than opening each student individually.',
      },
      {
        q: 'Who can change assessment types, weights, grade scales and the schedule?',
        a: 'Only roles with the Configuration row ticked in Settings → Roles & Permissions → Exams. Entering marks does not need it: teachers still see the assessments and weights in the Markbook. Before v5.354.0 this was a separate group called Assessment Scheduling.',
      },
      {
        q: 'How are a final grade and its weights calculated?',
        a: 'A subject\'s final score is a weighted average of the assessments that have marks so far, scaled to those weights. One 20% assessment with marks therefore reads as a full mark, not as 20%. This is the intended behaviour. Weights are set per subject in Academic Config → Assessment Settings.',
      },
      {
        q: 'Which grade scale is used for a class?',
        a: 'Each section (for example KG, Primary, Secondary) can have its own grade scale, set in the Grades configuration under "Applies to". A class uses the scale for its section, then the school default. If neither exists, report cards for that class cannot be generated, and the message says which scale to add.',
      },
      {
        q: "Why does the Markbook say \"none scheduled\" for Assessment?",
        a: "The Assessment list shows what the school has added to Exams → Configuration → Assessment Schedule for the year and term you picked. If an admin sees assessments there but a teacher does not, check two things: that the entries belong to the current academic year (each entry is saved under the year that was current when it was added), and that the teacher's role can see or enter marks (Settings → Roles & Permissions → Exams).",
      },
      {
        q: "How do I import results from previous academic years?",
        a: "Go to Exams & Assessment → Past Results (admins, or roles with the Past Results row ticked under Exams). Import one CSV per year, term and assessment: admission number, then one column per subject. Click \"Check file\" to see exactly what will happen before anything is saved, then Import. Every import is listed under Past imports and can be undone. The step-by-step guide is in the user guide (\"Importing past years' results\").",
      },
      {
        q: "Who can add, edit or delete Kindergarten indicators?",
        a: "The subject teacher of that class, management roles, and anyone whose role has Exams → \"Markbook: enter and edit marks\" with D ticked. An indicator that already has scores asks first and deletes its scores with it. Indicators on a published (locked) report can't be changed.",
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: 'Every row for marks is under Exams in Settings → Roles & Permissions, one for each tab. Comment banks and publishing are under Report Cards.\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Report Cards ─────────────────────────────────────────── */
  {
    id: 'report-cards',
    moduleKey: 'grades',
    Icon: FileText,
    title: 'Report Cards',
    articles: [
      {
        q: 'How do I generate report cards?',
        a: 'Go to Reports → Report Cards. Select the class and term. Click "Generate" — the system compiles grades, attendance, and behaviour data into a card for every student in the class.',
      },
      {
        q: 'How do I publish report cards?',
        a: "Click 'Publish All' for a class. A confirmation shows how many cards will go live. Once published, students and linked parents can view and download PDFs from their portals. Publishing is logged with who did it and when. The subject teachers' names are saved on each report and don't change if a teacher changes later, so check them in the confirmation.",
      },
      {
        q: 'What is a Report ID?',
        a: 'Every published report card is assigned a unique Report ID (e.g. RC-000142). This ID is printed on the PDF and can be used to verify the report card is authentic and unmodified.',
      },
      {
        q: 'How does report card verification work?',
        a: 'Each published report card is sealed with a SHA-256 hash. Anyone — including parents and universities — can visit the verification URL on the report card to confirm it is genuine and has not been altered.',
      },
      {
        q: 'What is moderation and when does it apply?',
        a: 'Moderation checks that every mark for the class and term has been approved before publishing. If a subject has marks but no approved submission (still draft, submitted, rejected, or never submitted), publishing is blocked and the message lists the subjects. An administrator can record a documented bypass. The bypass is logged.',
      },
      {
        q: 'How do I issue report cards for a previous year?',
        a: "Import that year's results first (Exams & Assessment → Past Results). Then open Report Cards, pick that year, term and class, and generate and publish as usual.",
      },
      {
        q: "Are parents notified when we publish an earlier year's report cards?",
        a: "No. Only report cards for the current academic year send messages or emails. Parents can still open published past report cards in the parent portal, and the current term's report stays the one shown first.",
      },
      {
        q: 'Saving marks says a student is "not in this class". What do I do?',
        a: "Marks are saved only for students of that class: students in it now, students who were in it in an earlier year, or students who already have marks in it. The message appears when the class list on your screen is out of date (for example, a student was moved or removed while you were entering marks). Nothing in that save was stored. Reload the page, check the class list, and enter the marks again.",
      },
      {
        q: "Why can't I find a subject in the Markbook for a Kindergarten class?",
        a: "A class with a Kindergarten template is marked only with competency indicators, and only for the subjects in its template. Any other subject the class takes is not listed in the Markbook, because it would have no indicators and would never appear on the Kindergarten report card. Scores can't be entered for these classes either. To mark the subject, an administrator adds it to the template in Exams & Assessment → Kindergarten Templates; it then appears in the Markbook with indicator entry.",
      },
      {
        q: 'Can someone other than the class teacher and principal comment on report cards, such as an Academic Coordinator?',
        a: 'Yes. In Report Cards → Settings → Workflow → Leadership Comments, add up to 6 comments: give each a name and choose who writes it (a role or one person; Admins can write all of them). That person writes it on each student\'s report card under Comments and presses Save. It prints after the Class Teacher\'s and Principal\'s comments, with their name, on every layout including Kindergarten. This replaced the old Report Comment Approval Chain.',
      },
      {
        q: "Why is there no signature or stamp on a Kindergarten report? Can we call the principal something else?",
        a: "Since v5.309.0 Kindergarten reports show the principal's signature and the school stamp on the principal's sign-off, as other reports do. Upload both once in Report Cards → Settings. Since v5.310.0 each can be switched off there (Show Principal\'s Signature, Show School Stamp) without deleting the upload. To use another title, such as \"Team Leader\" or \"Head of School\", change Settings → General → Principal's signature label. It is used on every report card, Kindergarten included.",
      },
      {
        q: "A Kindergarten report lists subjects with no indicators. How do we remove them?",
        a: "Since v5.308.0 they are left off automatically: a Kindergarten report shows a subject only when the child's class has indicators for it in that term and report (Mid-Term or End-Term). Nothing needs changing in the template, and no class needs its own template. Generate the reports again to see it. A subject that has indicators but no marks yet for a child still shows, with dashes, so a missed entry is visible.",
      },
      {
        q: 'Can parents download report cards as a PDF?',
        a: 'Yes. Once published, students and parents can download their report card PDF from their portal. The PDF includes the Report ID, QR code for verification, and the school stamp and signature.',
      },
      {
        q: 'How do Mid-Term and End-Term comments work?',
        a: "The Markbook has one comment box per learner, subject and term. When a report card is published, the comments in it are kept in that report.\n• To keep both reports visible to parents, publish each with its own Report Cycle (Mid-Term, then End-Term). Publishing Whole Term twice in a term replaces the first one.\n• After a Whole Term report is published, comments in the Markbook open with the marks: if the assessment takes comments and its marks can be entered, the comment can be too. To correct a comment in a published report, unlock those marks (Exams & Assessment → Review) and its comments open with them. If a comment can't be saved, the reason shows under its box.\n• The box still shows the Mid-Term comment until the teacher types over it, so replace it before publishing End-Term.\n• To change a Mid-Term comment after End-Term has started, use Report Cards with Mid-Term picked as the Report Cycle.\n• In a new academic year the box is empty. Pick an earlier year to see its comments.",
      },
      {
        q: 'How long can a report card comment be?',
        a: 'Class teacher and principal remarks, and Sports & Talent, can be up to 2,000 characters each, in every class including kindergarten. A subject comment can be up to 1,000. The remark box grows as you type and shows how many characters are left. Leave a line between paragraphs and they print that way.',
      },
      {
        q: "Teachers can't save subject comments. What do we tick?",
        a: 'Anyone allowed to enter marks can write subject comments, in the Markbook, for the classes and subjects they teach. If their role cannot enter marks either, open it in Settings → Roles & Permissions and tick the right to enter marks; the teacher may need to sign out and back in afterwards. Edit on Report Card Settings → Manage Draft Comments also still works, and is what lets a role write the class teacher\'s remark. On the Report Cards screen subject comments are read-only, except for management and anyone given Edit on "View Whole-School Mark List".',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• Generate / Publish Report Cards (also sets the report label, e.g. Mid-Term Report)\n• Manage Draft Comments (Edit lets teachers write subject comments in the Markbook)\n• Configure Approval Workflow (opens Settings → Workflow)\n• Configure Publication Policy (opens Settings → Publication Policy)\n• Write the Principal\'s Remark\n• Unlock Published Comments\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Lessons / Curriculum Coverage ───────────────────────── */
  {
    id: 'lessons',
    moduleKey: 'lessons',
    Icon: BookCheck,
    title: 'Lesson Plan & Coverage',
    articles: [
      {
        q: 'What is curriculum coverage?',
        a: 'Teachers mark syllabus topics as "covered" after teaching them. The coverage percentage per subject is visible on the student portal, the teacher\'s lesson log, and the leadership dashboard.',
      },
      {
        q: 'How do I log a lesson as covered?',
        a: 'Go to Lesson Plan → select your class and subject (and stream, if you teach that subject separately per stream — see below) → find the topic → click "Mark as covered". Add optional notes on what was taught and how.',
      },
      {
        q: 'My class has multiple streams and I teach them separately — is coverage tracked per stream?',
        a: 'Yes, when it should be. If a subject is taught to each stream separately (e.g. a different pace or a different teacher per stream), your "My Classes" cards show one card per stream — e.g. "Standard 4A · 4A" and "Standard 4A · 4B" — each with its own topics and its own percentage. Marking a topic covered in one stream never affects the other. Topics ticked for the whole class, before it had streams, count for every stream; if you untick one, it comes off your stream only. If instead the whole class is taught together with no stream split, there is just one shared card, same as it always was.',
      },
      {
        q: 'Can I mark coverage for only some students?',
        a: "Yes. In Lesson Plan → Topics & Coverage, switch \"Mark coverage for\" to \"Selected students\" and pick them. Ticks then apply only to those students. Pick one student to see their own progress. Topics the whole class has covered count for everyone.",
      },
      {
        q: 'Where do students see curriculum coverage?',
        a: "Students see a per-subject coverage bar on their Student Dashboard showing the percentage of topics covered so far in the term — scoped to their own stream when the subject is taught separately per stream, so a student never sees a sibling stream's progress credited to them.",
      },
      {
        q: 'How much can I type in a lesson plan box?',
        a: 'Learning Activities holds up to 5000 characters; Objectives and Assessment 2000; Resources, Remarks, Homework, each differentiation level and each reflection box 1000. A counter under each box shows how many characters you have used and turns red if you go over, so you can shorten the text before saving. Boxes grow as you type, and a long plan prints over more than one page.',
      },
      {
        q: 'Can leaders see the syllabus topics and lesson plans teachers have added?',
        a: 'Yes. Admins, deputies and heads of department open Lesson Plan → Overview. Anyone else can be given the same view in Settings → Roles & Permissions → Lesson Plan → Manage All Lesson Plans (View; Edit and Delete let them change or delete other teachers\' plans). Each row is one teacher, class, stream and subject. Click a row to see the topics for it, with coverage. Click "View plans" to see its lesson plans. Both views are read-only for leaders. Topics belong to a class and are shared by the class\'s streams. Filter by department, class, stream, subject or teacher to see just those rows on screen. Export downloads what the filters show (the whole school with none), as PDF or Excel (CSV), with every topic and the date covered if you tick List every topic.',
      },
      {
        q: 'Do teachers only see their assigned classes in Lesson Plan?',
        a: 'Yes. Teachers can only view and update coverage for classes (and streams, where relevant) they are actually assigned to teach. Admins and section heads have broader access.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Lesson Plans\n• Create Lesson Plan\n• Edit Lesson Plan\n• Delete Lesson Plan\n• Mark Lesson Coverage\n• Configure Lesson Plan Template\n• Bulk Import Lesson Plans\n• Manage All Lesson Plans (every teacher\'s plans: View to see, Edit to change, Delete to delete)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Events & Calendar ────────────────────────────────────── */
  {
    id: 'events',
    moduleKey: 'events',
    Icon: CalendarDays,
    title: 'Events & Calendar',
    articles: [
      {
        q: 'How do I add a school event?',
        a: 'Go to Events and add a new event. Set the title, dates, whether it is all day, location and description, and choose a category: Term, Exam, Meeting, Sports, Cultural, Training, Academic, Break, General or Birthday. New events are shown to the whole school. Click Save.',
      },
      {
        q: 'What is an Online Class event?',
        a: 'When you schedule a session in eLearning → Online Sessions, an "Online Class" event is created in the calendar automatically with the meeting link and a Join button.',
      },
      {
        q: 'How do birthday indicators work?',
        a: 'Days with student or staff birthdays show a 🎂. Clicking it opens the Birthdays view, which lists everyone celebrating that month with their name and date.',
      },
      {
        q: 'Can I switch between month and list view?',
        a: 'Yes. Use the Month / List / Birthdays buttons at the top of the Events page. List view is useful for scanning upcoming events in date order.',
      },
      {
        q: 'A day says "+1 more". How do I see the rest?',
        a: 'Click "+1 more", or the day itself. Everything on that day is listed. Click an event to open it.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Events\n• Create Event\n• Edit Event\n• Delete Event\n• Export Events (CSV)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── HR & Staff ───────────────────────────────────────────── */
  {
    id: 'hr',
    moduleKey: 'hr',
    Icon: UserCog,
    title: 'HR & Staff',
    articles: [
      {
        q: 'How do I add a staff member?',
        a: 'Go to HR → "Add Staff". Enter their name, email, role and department. This creates the staff record only. To give them a login, open the record and choose Create Login Account. Msingi then creates the account with a temporary password and emails them a welcome message with their credentials. They must set a new password at first sign-in. You can also bulk-import staff from a CSV.',
      },
      {
        q: 'What happens when I delete a staff member?',
        a: 'In HR → Staff, tick the staff and choose Delete Selected (or Remove on the Teachers page, which keeps the record as inactive). Their login is switched off straight away and they are signed out everywhere; it moves to Settings → Users → Removed users, where it can be reactivated. Someone who is also a parent at the school keeps parent access only.\n\nA staff member who still teaches a subject, has timetable lessons or is a form teacher is not deleted: the message says what they still have. Give those to another teacher first (Timetable → Allocation → Change, which can move their lessons too), then delete. You also can\'t delete your own record, and only an administrator can delete an administrator. Every deletion is recorded in the audit log.',
      },
      {
        q: 'What are My Growth and My Team?',
        a: 'They appear in HR if your school has switched on Staff Performance & Development. Nothing in them is scored.\n\nMy Growth is your own page: achievements, objectives, development goals, support the school promised, and notes from check-ins. You see everything recorded there. Your line manager sees it too; HR can look only with a written reason, which is kept.\n\nMy Team is for line managers. Open a person to recognise good work, suggest or agree objectives, promise support, and plan or write up a check-in. One of you suggests an objective and the other agrees it.',
      },
      {
        q: 'Which of my records can my line manager see?',
        a: 'If your school uses Staff Performance & Development, My Growth has a part called My work in the school’s records. It shows what Msingi already holds about your work, such as topics covered or registers taken, for the records the school chose for your role. It is not scored.\n\nYou see it as the term goes. Your line manager sees it only after the term has ended. Each record says what it does not show. If something is wrong, it is corrected where the record is kept, for example in Lesson Plan.',
      },
      {
        q: 'How do I set what is expected in each role?',
        a: 'In HR → People & Growth → Role expectations, choose a starter set, edit it, tick the staff types it is for, save the draft and publish it. Staff see it only after it is published. To change a published set, choose Change: it makes a new draft, and staff keep seeing the old one until you publish. This needs the Role Expectations row in Settings → Roles & Permissions.',
      },
      {
        q: 'How do I record who someone reports to?',
        a: 'An Admin first switches on Staff Performance & Development in Settings → Modules. Then go to HR → Line managers, tick one or more people, choose their line manager and save. Click a name to see or write their job description and to see the history of their role, department, contract and line manager.\n\nThe history starts on the day it is switched on. Only an Admin sees this until its row is ticked for another role in Settings → Roles & Permissions. Someone with a history is kept as inactive when deleted, and a line manager cannot be deleted until the people who report to them have another one.',
      },
      {
        q: 'Does teacher import create login accounts automatically?',
        a: 'Yes. When importing teachers via CSV, Msingi automatically creates a user account and sends a welcome email for each imported teacher who does not already have one.',
      },
      {
        q: 'What can a teacher edit on their own profile?',
        a: 'Teachers can update their phone, address, qualifications, specialization, next-of-kin contact, and personal meeting links (Zoom PMI / Google Meet) from Profile — no admin approval required.',
      },
      {
        q: 'How do I configure staff roles and responsibilities?',
        a: "Go to Settings → School → Staff Responsibilities. Add custom responsibility labels (e.g. KS Coordinator, Pastoral Lead, Boarding Supervisor). These appear as checkboxes in staff profiles and HR forms. A name that exactly matches a real account role (e.g. \"Principal\", \"Section Head\") is rejected — see below.",
      },
      {
        q: 'Why was my custom responsibility name rejected?',
        a: "Its name matched a real account role — one of the roles actually granted in Settings → Roles & Permissions — exactly. This is blocked on purpose: a Roles & Responsibilities tag is only an organisational label with no access of its own, so it can never be allowed to share a name with, and be mistaken for, an actual system role. Pick a more specific name instead, e.g. \"Deputy Head Primary\" rather than \"Deputy Principal\".",
      },
      {
        q: 'How do I reset a staff password?',
        a: 'Go to Settings → Users, open the user, and use the reset password action. You can enter a new password yourself or let Msingi generate one, then give it to the staff member securely.',
      },
      {
        q: 'Can a staff member have multiple roles?',
        a: 'Yes. A user has one main role and can also hold additional roles. The sidebar combines the modules that all of their roles allow. Check a user\'s roles in Settings → Users.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Leave Requests\n• Approve / Reject Leave\n• View Payroll (also opens other staff members\' payslips)\n• Export Payroll (CSV)\n• Manage Staff Documents (with Edit: every staff member\'s documents)\n• Configure Leave/Payroll Approval Workflow\n• Staff Tab & HR Overview\n• Release Payroll (mark paid; edit or delete once confirmed)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Messages ─────────────────────────────────────────────── */
  {
    id: 'messages',
    moduleKey: 'messages',
    Icon: MessageSquare,
    title: 'Messages',
    articles: [
      {
        q: 'Who can I send messages to?',
        a: 'When composing a message, choose a recipient group: Everyone, All Teachers, All Parents, All Students, or All Staff (all non-admin staff roles). You can also choose an individual person. Which people each sender can reach follows the Messages permissions your school has set.',
      },
      {
        q: 'Are messages private?',
        a: 'Messages are sent to the recipients you chose, and a message to a group is visible to everyone in that group. Staff with the Delete Any Message (Moderation) permission can remove someone else\'s message, for safeguarding or compliance. If your school has given someone Read All Messages (Oversight), they can read conversations between families and staff; a note on your Messages screen tells you when that is on. Ask your school admin if you need either permission.',
      },
      {
        q: 'Can someone check that teachers reply to parents?',
        a: 'Yes. In Settings → Roles & Permissions → Messages, tick View on Read All Messages (Oversight) for a role or one person (for example, the Admissions Officer). They get an Oversight button on the Messages page that shows conversations between families and staff, who is waiting for a reply, and Remind to reply.\nThey can read and remind, not reply, edit or delete. Opening a conversation is recorded in the audit log and marks nothing as read.\nIt leaves out staff-to-staff messages, announcements, group messages, replies on behaviour entries, conversations with a counsellor or nurse, and conversations with school leadership unless the reader is an admin or the principal.\nWhile it is on, staff, parents and students see a note on their Messages screen.',
      },
      {
        q: 'Can I message a whole group at once?',
        a: 'Yes. Choose one of the group recipients (All Teachers, All Parents, All Students, All Staff or Everyone). The message is sent to every account in that group. To reach one class, choose the people in it individually.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Messages\n• Send Messages\n• Delete Own Messages\n• Delete Any Message (Moderation)\n• Read All Messages (Oversight): off for everyone until ticked (View only)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Resources ────────────────────────────────────────────── */
  {
    id: 'resources',
    moduleKey: 'resources',
    Icon: Link2,
    title: 'Resources',
    articles: [
      {
        q: 'What is the Resources module for?',
        a: 'Resources is a shared library for links and files — timetables, policy documents, study guides, forms — that staff share with each other, a class, or the whole school. It is separate from eLearning (which is course content for students) and from Library (physical/digital book lending).',
      },
      {
        q: 'How do I share a resource?',
        a: "Go to Resources → 'Share a Resource'. Give it a title, choose who can see it (the whole school, or a targeted group by role and/or class), and either paste a link or upload a file. Click Share.",
      },
      {
        q: 'Who can see a shared resource?',
        a: 'Only the people the resource was shared with. A resource set to the whole school is visible to everyone. A targeted resource is visible only to the roles and/or classes you chose when sharing it.',
      },
      {
        q: 'Can I edit or remove a resource after sharing it?',
        a: 'Yes, if your role has the Edit / Delete permission for Resources. Open the resource and use the Edit or Delete action. Deleting a resource removes it from the shared list.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Resources\n• Share a Resource\n• Edit a Resource\n• Delete a Resource\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Growth Profile ───────────────────────────────────────── */
  {
    id: 'growth',
    moduleKey: 'growth_profile',
    Icon: Sprout,
    title: 'Growth Profile',
    articles: [
      {
        q: 'What is the Growth Profile module?',
        a: 'Growth Profile tracks student development beyond academic grades — aspirations, personal goals, skills, extra-curricular activities, and holistic growth markers across terms and years.',
      },
      {
        q: 'How do I add a growth record for a student?',
        a: 'Open Growth Profile from the sidebar and choose the student. Pick the section you need (Academic, Behaviour, Leadership, Activities, Projects, Service, Awards, Recommendations or Aspirations) and add the record there.',
      },
      {
        q: 'What are growth aspirations?',
        a: 'The Aspirations section records a student\'s goals, such as career, university or subject interests. It is one of the nine Growth Profile sections.',
      },
      {
        q: 'Who can view or edit a student\'s aspirations?',
        a: 'Viewing and editing are set by the Growth Profile permissions in Settings → Roles & Permissions. The Edit Aspirations permission controls who can change them.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Growth Profiles\n• Add Records (Leadership / Activities / Service / Awards)\n• Edit Own Records\n• Delete Records\n• Add / Edit Projects\n• Write Recommendations\n• Edit Aspirations\n• Verify / Approve Records\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Weekly Student Snapshot ──────────────────────────────── */
  {
    id: 'weekly-snapshot',
    moduleKey: 'weekly_snapshot',
    Icon: CalendarCheck,
    title: 'Weekly Student Snapshot',
    articles: [
      {
        q: 'What is the Weekly Student Snapshot?',
        a: "An automatically-generated weekly digest for every active student — topics covered, assignments and scores, attendance, the full behaviour record, medical visits, library activity, and new Growth Profile entries — all in one place, one snapshot per week.",
      },
      {
        q: 'When is it generated? Do I need to do anything?',
        a: 'No action is needed from staff. It is generated automatically from 1 pm on Saturday, Africa/Nairobi time. There is no approval step, so it adds no work to a class teacher.',
      },
      {
        q: 'How do parents and students see it?',
        a: 'Parents and guardians are notified by email and in the app once a snapshot is ready, through the school\'s notification settings. Past weeks stay available.',
      },
      {
        q: 'How do staff view a class\'s snapshots?',
        a: 'Go to Weekly Snapshot → pick your class → open a student. Use the prev/next/first/last arrows at the top to step through the rest of the class without returning to the roster each time.',
      },
      {
        q: 'Can I download a snapshot as a PDF?',
        a: 'Yes. Open any week from the picker inside a student\'s snapshot view and click Download PDF — staff, parents, and students can all do this for the weeks they have access to.',
      },
      {
        q: 'Does the medical section show to everyone?',
        a: "No. Medical details only appear if your school has the Medical Centre module enabled, and — for staff — only if you also hold the Medical Centre \"View Clinic Visits\" permission. This is checked every time the snapshot is viewed, not fixed at the moment it was generated, so it always reflects current access.",
      },
      {
        q: 'A class teacher only ever sees their own class here — is that different from Growth Profile?',
        a: 'Yes, deliberately. A plain teacher sees only the class(es) they are the class/form teacher for. Other staff (admin, principal, deputy principal, section head) see every active class. This is narrower than Growth Profile\'s own landing page, which this feature\'s design specifically asked for.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Weekly Snapshots\n• Manage Weekly Snapshot Settings\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Library ──────────────────────────────────────────────── */
  {
    id: 'library',
    moduleKey: 'library',
    Icon: BookMarked,
    title: 'Library',
    articles: [
      {
        q: 'How do I add a book to the library catalogue?',
        a: 'Go to Library → "Add Book". Enter the title, author, ISBN, category, and number of copies. The book is immediately searchable and available for borrowing.',
      },
      {
        q: 'How do I issue a book to a student?',
        a: "Go to Library → Issue Book. Search for the student, select the book, set the due date, and confirm. The book's available copy count decreases automatically.",
      },
      {
        q: 'How do I record a book return?',
        a: "Go to Library → Loans. Find the active loan and click 'Return'. The return is recorded and the available copy count goes back up.",
      },
      {
        q: 'Can I see which books are overdue?',
        a: 'Yes. The Library page shows an Overdue Loans count. Loans past their due date are marked overdue on the Loans tab. Use "Sync overdue" to refresh the overdue statuses.',
      },
      {
        q: 'Can I search the catalogue?',
        a: 'Yes. Use the search bar in Library to find books by title, author or ISBN. The result shows total copies and how many are currently available.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Catalogue & Records\n• Issue / Return Books\n• Add / Edit Catalogue Items\n• Delete Catalogue Items\n• View Library Reports\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Transport ────────────────────────────────────────────── */
  {
    id: 'transport',
    moduleKey: 'transport',
    Icon: Bus,
    title: 'Transport',
    articles: [
      {
        q: 'How do I add a transport route?',
        a: "On the Transport page, open the Routes tab and click to add a route. Enter the route name, origin and destination, stops, times, vehicle type and registration, driver name and phone, and capacity. Then set the one-way and two-way fares per term. A route with no fare for a type cannot bill students who choose that type.",
      },
      {
        q: 'How do I assign a student to a route?',
        a: "On the Transport page, open the Assignments tab and click Assign Student to Route. Choose the route, then the fare (one-way or two-way). Choose a class and search for the student by name or admission number, then tick one or more students. Students already on the route are skipped. The number of students you save must fit the route's capacity.",
      },
      {
        q: 'Does an assignment charge the student automatically?',
        a: 'Yes, through Term Billing. Each active assignment is billed for the term at the fare the student chose. Assignments with no fare type, or a route with no fare for it, are not billed and appear under "Not billed" with the reason. See the Finance help for how to run Term Billing.',
      },
      {
        q: 'What does Direction mean on an assignment?',
        a: 'Direction (to school, from school, both) is a pickup label only. It does not change the fare. The amount depends only on the fare type chosen.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Routes & Vehicles\n• Add / Edit Routes & Stops\n• Assign Students to Routes\n• Delete Routes / Vehicles\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Hostel ───────────────────────────────────────────────── */
  {
    id: 'hostel',
    moduleKey: 'hostel',
    Icon: BedDouble,
    title: 'Hostel',
    articles: [
      {
        q: 'How do I add a hostel block and rooms?',
        a: "Go to Hostel → Hostels tab → 'New Hostel'. Enter the hostel's name, warden, capacity and fee per term. Then open the Rooms tab and click 'Add Room' for each room.",
      },
      {
        q: 'How do I assign a student to a room?',
        a: "Go to Hostel → Assignments tab → 'Assign Student'. Choose the student and the room. The assignment list shows who is in which room.",
      },
      {
        q: 'How do I manage hostel capacity?',
        a: "Each room shows its capacity and current occupancy. The block overview shows total beds, occupied beds, and available spaces across all rooms.",
      },
      {
        q: 'How do hostel fees work?',
        a: 'Each hostel has a fee per term, recorded on the hostel. Hostel fees are not invoiced automatically. To bill boarding, add a boarding line to a fee structure in Finance → Fee Structure and generate invoices for the students allocated to the hostel.',
      },
      {
        q: 'Can I see which students are in which rooms?',
        a: 'Yes. The Assignments tab lists each student with their hostel and room. The Rooms tab shows each room and its occupancy.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Rooms & Allocations\n• Add / Edit Rooms & Blocks\n• Assign Students to Rooms\n• Delete Rooms / Blocks\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Medical Centre ───────────────────────────────────────── */
  {
    id: 'medical',
    moduleKey: 'medical',
    Icon: HeartPulse,
    title: 'Medical Centre',
    articles: [
      {
        q: 'How do I record a clinic visit?',
        a: "Go to Medical Centre → Log Visit. Select the student, enter the complaint and observation, record the action taken, and Save. The Visits tab lists earlier visits: open one to see everything recorded, who recorded it and the student's other visits, or filter by student and date. Parents never see Clinic-only notes.",
      },
      {
        q: 'What are Medical Alerts?',
        a: 'Alerts are condition flags only — severe allergies, asthma, epilepsy, and similar — visible to roles who need to know a risk exists without seeing full clinic-visit detail. This is a deliberately narrower permission than full visit records.',
      },
      {
        q: 'Who can see a student\'s full clinic history?',
        a: 'Only roles granted the View Clinic Visits permission, set in Settings → Roles & Permissions. A role with only the Alerts permission sees the condition flags, not the underlying visit records. The medical profile on the student record (Student Medical Profile) and Clinic-only Notes have their own rows there.',
      },
      {
        q: 'Where else does medical information appear?',
        a: 'Weekly Student Snapshot (if enabled) includes a medical section, but it is redacted the same way — hidden entirely unless the Medical Centre module is on for your school and, for staff, you also hold View Clinic Visits.',
      },
      {
        q: 'How do I run a medical report?',
        a: 'Go to Medical Centre → Reports. The tab appears only if your role has the medical reports permission. It gives a summary of visits for a period you choose.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Clinic Visits\n• Record Clinic Visit\n• Delete Clinic Visit\n• View Medical Alerts (condition flags only, not full profile)\n• View Medical Reports\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Reports & Analytics ──────────────────────────────────── */
  {
    id: 'reports',
    moduleKey: 'reports',
    Icon: TrendingUp,
    title: 'Reports & Analytics',
    articles: [
      {
        q: 'Who can access Reports & Analytics?',
        a: 'Reports & Analytics is visible to roles that have been granted the analytics permission, set in Settings → Roles & Permissions. Your role\'s access is shown in the sidebar: if you cannot see it, ask your school admin.',
      },
      {
        q: 'What does the Academic Health panel show?',
        a: 'The average score for each class, from the published grades. The class with the lowest average is shown first. If that average is below 50%, it is flagged in red so leadership can see where intervention is needed.',
      },
      {
        q: 'What does the Attendance analytics section show?',
        a: 'The school-wide attendance rate, with a list of at-risk students: those below 80% attendance.',
      },
      {
        q: 'What does the Finance summary show?',
        a: 'The total invoiced, the amount collected, the outstanding balance, and the students with overdue invoices. Useful for fee collection follow-up.',
      },
      {
        q: 'What is the Admissions Pipeline chart?',
        a: 'A bar chart on the Dashboard showing the number of applications at each stage, from Enquiry to Enrolled.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Reports\n• Export Reports (CSV)\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Inventory ────────────────────────────────────────────── */
  {
    id: 'inventory',
    moduleKey: 'inventory',
    Icon: Boxes,
    title: 'Inventory',
    articles: [
      {
        q: 'What does Inventory manage?',
        a: 'School supplies, equipment, and consumables — categorised items with stock levels, tracked through receive/issue/return/adjust transactions, plus a requisition workflow for staff to request items that need approval before issue.',
      },
      {
        q: 'How do I add a new inventory item or category?',
        a: 'Go to Inventory → "Add Item" (or "Add Category" first if this is a new type of item). Set the item name, category, unit, and opening stock level.',
      },
      {
        q: 'How do I record stock movement?',
        a: 'Open the item → choose a transaction type: Receive (new stock in), Issue (given out), Return (came back), or Adjust (correct a count). Each transaction updates the running stock level and is logged.',
      },
      {
        q: 'How do requisitions work?',
        a: 'A staff member raises a requisition for the items and quantities they need. It moves through the approval workflow configured for your school — once approved, click Receive Stock when the items arrive, which adds them to stock. If it was for something new, choose the stock item or add it there. If your school uses Expenses and Budget, the requisition can also carry an estimated cost and an activity, and Finance records the purchase.',
      },
      {
        q: 'Who configures the requisition approval workflow?',
        a: 'The approval chain for requisitions is set by a user with the Configure Requisition Approval Workflow permission. Requisitions are raised and tracked from the Requisitions tab on the Inventory page.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Inventory & Categories\n• Add / Edit Items & Categories\n• Record Stock Transactions (Receive/Issue/Return/Adjust)\n• Raise Requisitions\n• Configure Requisition Approval Workflow\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Analytics Dashboard ──────────────────────────────────── */
  {
    id: 'analytics',
    moduleKey: 'analytics',
    Icon: LineChart,
    title: 'Analytics Dashboard',
    articles: [
      {
        q: 'How is Analytics Dashboard different from Reports & Analytics?',
        a: 'Analytics Dashboard is the Leadership Analytics panel on the main Dashboard — Attendance Risk, Fee Exposure, Behaviour Heatmap, and Academic Health, refreshed live as the school\'s selected date range changes. Reports & Analytics (a separate module, above) is the dedicated Reports area with exportable summaries. Many roles that see one do not automatically see the other.',
      },
      {
        q: 'What does the Behaviour Heatmap show?',
        a: 'A per-class view of merit/demerit activity over the Dashboard\'s selected date range (Week/Month/Year/Lifetime), helping leadership spot classes that need pastoral attention.',
      },
      {
        q: 'What does Fee Exposure show?',
        a: 'The outstanding fee balances shown on the Dashboard. Fee Exposure is one of the four Leadership Analytics panels.',
      },
      {
        q: 'Who can see the Leadership Analytics panels?',
        a: 'Access is set by the View Leadership Analytics permission in Settings → Roles & Permissions. A role that does not hold it does not see these panels.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• View Leadership Analytics\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Settings ─────────────────────────────────────────────── */
  {
    id: 'settings',
    moduleKey: null,
    Icon: Settings,
    title: 'Settings',
    articles: [
      {
        q: 'How do I set up the academic year and terms?',
        a: 'Go to Settings → School, then the Academic Years section. Create the year (for example 2025-2026), add its terms with start and end dates, and click "Activate year". Activating a new year locks the current one. All modules use the active year as their default.',
      },
      {
        q: 'How do I customise the school logo and colours?',
        a: 'Go to Settings → School → Branding. Upload your logo, favicon or login background, and choose a colour theme from the list (for example Violet, Ocean, Forest or Midnight). Save to apply it.',
      },
      {
        q: 'How do I configure custom SMTP email sending?',
        a: "By default, system emails come from Msingi's platform address, which allows, by default, 10 notification emails per school per UTC day - announcements, reminders, digests and alerts. Account, security and payment emails (sign-in codes, password resets, invoices, receipts and payslips) are not counted against that allowance, though all platform-sender mail counts toward a shared platform-wide safety limit of 250 emails per day. To send without these limits you have two options. Configure your own SMTP server from your own domain (for example noreply@yourschool.ke): go to Settings, the School tab, then the Email & SMTP section, enter the SMTP details and save, and use the test action to check them. Or, for KES 1,000/month, have Msingi set up dedicated Cloudflare email sending on your own domain with no daily cap - email sales@msingi.io. Removing the custom SMTP sends emails from the platform address again.",
      },
      {
        q: 'What is Emergency Online Learning Mode?',
        a: "Found in Settings → School, in the Emergency Online Learning section. When switched on, timetable slots show Join buttons using each teacher's saved meeting link, and students see the same buttons in their portal. Useful for unexpected school closures.",
      },
      {
        q: 'Can I download a backup of my school data?',
        a: 'Not from Settings. Msingi takes automatic backups of school data on the server. There is no backup download button for schools at present. If you need a copy of your records, export the list you need from its module (for example Students or Invoices) as CSV.',
      },
      {
        q: 'Where can I see the Audit Log?',
        a: 'Go to Settings → Audit Log (admin only). This shows a filterable, paginated list of high-impact actions — logins, student deletions, report card publishes, role changes — with the actor, target, and timestamp.',
      },
      {
        q: 'Who can do what here? (Roles & Permissions)',
        a: '• Edit School Settings\n• Manage Users / Invites\n• Manage Roles & Permissions\n• View System Info\nYour role\'s exact access to each of these is set in Settings → Roles & Permissions. Ask your school admin if something here looks greyed out or missing for you.',
      },
    ],
  },

  /* ── Roles & Permissions ──────────────────────────────────── */
  {
    id: 'roles',
    moduleKey: null,
    Icon: Users,
    title: 'Roles & Permissions',
    articles: [
      {
        q: 'What roles are available in Msingi?',
        a: 'Superadmin, Admin, Principal, Deputy Principal, Section Head, Teacher, Finance, HR, Admissions Officer, Exams Officer, Timetabler, Discipline Committee, Parent and Student. Custom roles can be created in Settings → Roles & Permissions.',
      },
      {
        q: 'What is the difference between Superadmin and Admin?',
        a: 'A Superadmin bypasses the permission checks in Msingi. An Admin works within the Roles & Permissions grid for their school, like every other role.',
      },
      {
        q: 'Can I create custom permission sets?',
        a: 'Yes. Go to Settings → Roles & Permissions. Choose which modules each role can read, create, update or delete, and set the finer sub-permissions where the grid shows them. Changes apply to everyone with that role.',
      },
      {
        q: "How do I give one person different permissions from their role?",
        a: "Go to Settings → Roles & Permissions → Per User. Search by name, email or role (for example \"principal\"), pick the person, and tick or untick rows. Their personal ticks apply on top of their role, only for them. Save when done; the person refreshes the page to see the change.",
      },
      {
        q: 'Why can I only see certain modules in the sidebar?',
        a: "The sidebar shows only modules your role has permission to access. If a module you expect to see is missing, ask your administrator to check your role's permissions in Settings → Roles & Permissions.",
      },
      {
        q: 'What can a parent account see?',
        a: "Parents see their child's attendance, grades, behaviour history, fee balance, report cards, timetable, and messages from staff. They cannot view other students' records.",
      },
      {
        q: 'What can a student account see?',
        a: "Students access the Student Portal — showing today's timetable (with Join buttons during online learning), attendance %, curriculum coverage, fee balance, report cards, and behaviour history.",
      },
      {
        q: "I ticked every box for a role. Why is something still refused?",
        a: "Check these, in order. 1) The row was added after you saved the role: open the role again and tick the newer rows (for example HR → Staff Tab & HR Overview or Release Payroll, Report Cards → Write the Principal's Remark). 2) The person needs to refresh the page. 3) It's a rule that protects records and applies to everyone, admins included: a subject not on the class curriculum, a learner not enrolled in an elective, marks locked by a published report card, an archived year, confirmed payroll. 4) It's reserved: backups, granting the Admin role and resetting another admin's password are superadmin-only; choosing the attendance or behaviour officer, the subscription and full data export are admin-only.",
      },
      {
        q: "Which actions used to be admin-only, and which row grants them now?",
        a: "• HR Staff tab and overview: HR → Staff Tab & HR Overview\
• Mark payroll paid, or change it once confirmed: HR → Release Payroll\
• Academic years (add, edit, delete, archive, new year): Settings → Academic setup\
• School profile and houses: Settings → School\
• Register the M-Pesa paybill: Finance → Configure M-Pesa Integration\
• Principal's remark; unlocking published comments: Report Cards rows of those names\
• Exam Configuration and Kindergarten Templates tabs: the rows of those names under Exams\
• Export the behaviour incident log: Behaviour → Export Incident Log\
• Every teacher's lesson plans: Lesson Plan → Manage All Lesson Plans\
• Group analytics: Analytics → Group Analytics\
Roles that had these by name keep them. Rows that are new are only granted by ticking that exact row.",
      },
      {
        q: "Someone has two roles. Which permissions apply?",
        a: "Everything either role allows, plus any personal permissions set for that person. For example, a teacher who is also a parent can use both the teacher and parent sides with one account. A teacher who has a separate parent login under another email has two accounts, each with its own role.",
      },
    ],
  },

  /* ── Data & Import/Export ─────────────────────────────────── */
  {
    id: 'data',
    moduleKey: null,
    Icon: Database,
    title: 'Data & Import/Export',
    articles: [
      {
        q: 'What file format does Msingi import?',
        a: 'Msingi imports CSV files. Download the template from the Import button inside each module (Students, Teachers, Timetable, Finance) to get the exact column headers required.',
      },
      {
        q: 'Can I export my data?',
        a: 'Yes. Each module has an Export button. Click it to download all records as a CSV. Exports respect active filters — filter to a class or date range and the export matches exactly what is on screen.',
      },
      {
        q: 'What happens if my import has errors?',
        a: 'The import processes all valid rows and skips invalid ones. A summary report shows which rows failed and why (missing fields, duplicate IDs, invalid values). Fix those rows and re-import.',
      },
      {
        q: 'Can I undo a bulk import?',
        a: 'Past results imports can be undone from Exams & Assessment → Past Results → Past imports. Other bulk imports have no automatic undo: for students, change their status to Inactive individually; for timetable slots, use the bulk-delete option. Always review your CSV before importing.',
      },
      {
        q: 'Can we bring in results from previous years?',
        a: "Yes, from Exams & Assessment → Past Results. Add the past academic years first (Settings → Academics) and import students who have left with their status (graduated, transferred or withdrawn). Then import one mark sheet per year, term and assessment. Each student's class for that year is saved too, so past report cards come out right.",
      },
      {
        q: 'Can I import opening fee balances for students?',
        a: 'Only for students who are new to Msingi. The student CSV template has columns for opening fee title, amount, amount paid and due date. For each new student with an amount, the import creates an invoice, and a payment record if part was paid. Students already in Msingi are skipped, so their balances are not imported this way. A balance-only import for existing students is planned.',
      },
    ],
  },
];

/* ── Article accordion ────────────────────────────────────────── */
/* Answers are plain prose by default (unchanged from before). An answer
   containing '\n' — used only by the new "Who can do what here?" role/
   permission-reference articles, whose content is inherently list-
   shaped (one sub-permission per line) — renders as a bulleted list
   instead. A trailing line with no leading bullet (a closing sentence,
   e.g. pointing to Settings → Roles & Permissions) renders as its own
   plain paragraph below the list. */
function Article({ q, a, primary }) {
  const [open, setOpen] = useState(false);
  const lines = a.split('\n').filter(Boolean);
  const isList = lines.length > 1 && lines.some(l => l.startsWith('• '));
  return (
    <div className="border-b border-slate-100 last:border-0">
      <button
        className="flex w-full items-center justify-between gap-3 py-3.5 text-left text-sm font-medium text-slate-800 transition-colors hover:text-slate-600"
        onClick={() => setOpen(o => !o)}
      >
        <span>{q}</span>
        {open
          ? <ChevronDown size={14} className="shrink-0" style={{ color: primary }} />
          : <ChevronRight size={14} className="shrink-0 text-slate-400" />}
      </button>
      {open && (
        isList ? (
          <div className="pb-4 pr-6 space-y-1.5">
            {lines.map((line, i) => line.startsWith('• ') ? (
              <p key={i} className="text-sm text-slate-600 leading-relaxed pl-3.5 relative before:content-['•'] before:absolute before:left-0 before:text-slate-300">
                {line.slice(2)}
              </p>
            ) : (
              <p key={i} className="text-sm text-slate-500 leading-relaxed pt-1.5">{line}</p>
            ))}
          </div>
        ) : (
          <p className="pb-4 pr-6 text-sm text-slate-600 leading-relaxed">{a}</p>
        )
      )}
    </div>
  );
}

/* ── Main page ────────────────────────────────────────────────── */
export default function HelpPage() {
  const { primary } = useSchoolTheme();
  const [query,    setQuery]    = useState('');
  const [activeId, setActiveId] = useState(null);

  // Section filtering — RBAC (role/permission) AND SaaS tenancy (does
  // THIS school even have the module turned on) — mirrors Sidebar.jsx's
  // computeNav() exactly: the tenancy check runs first, unconditionally
  // (admin/superadmin included — a school that's disabled Library
  // shouldn't show Library help to anyone, admin included), then the
  // role/permission check (which DOES have an admin/superadmin bypass).
  // moduleKey: null sections (Getting Started, Settings, Roles, Data)
  // skip both — they're not tied to one toggleable module.
  const user         = useAuthStore(s => s.session?.user);
  const moduleConfig = useAuthStore(s => s.session?.school?.moduleConfig);

  const visibleSections = useMemo(() => {
    const cfgMap = buildModuleConfigMap(moduleConfig);
    return SECTIONS.filter(sec => {
      if (sec.moduleKey === null) return true;
      if (!(cfgMap[sec.moduleKey]?.enabled ?? true)) return false; // tenancy gate — unconditional
      // 'hr' is a special case, same reasoning as Sidebar.jsx's computeNav:
      // every staff member has self-service HR access (submit leave, view
      // own payslip) regardless of what's granted in Settings, so the help
      // section for it must stay visible even when can('hr') is false.
      if (sec.moduleKey === 'hr') return true;
      return canOpen(user, sec.moduleKey); // the same rule as the menu
    });
  }, [user, moduleConfig]);

  const filtered = useMemo(() => {
    if (!query.trim()) return visibleSections;
    const q = query.toLowerCase();
    return visibleSections
      .map(sec => ({
        ...sec,
        articles: sec.articles.filter(
          a => a.q.toLowerCase().includes(q) || a.a.toLowerCase().includes(q),
        ),
      }))
      .filter(sec => sec.articles.length > 0);
  }, [query, visibleSections]);

  return (
    <div className="p-6 max-w-5xl mx-auto">

      {/* ── Header ──────────────────────────────────────────── */}
      <div className="mb-8 text-center">
        <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl mb-3"
          style={{ background: withOpacity(primary, 0.12) }}>
          <HelpCircle size={24} style={{ color: primary }} />
        </div>
        <h1 className="text-2xl font-bold text-slate-900">Help Centre</h1>
        <p className="text-slate-500 mt-1 text-sm">Find answers to common questions about Msingi.</p>
        <p className="text-slate-400 mt-1 text-xs">Showing what applies to you - your role's access and the modules your school has enabled.</p>
      </div>

      {/* ── Human support ───────────────────────────────────── */}
      <div className="mb-8 flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-indigo-50">
          <LifeBuoy size={18} className="text-indigo-600" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-800">Can't find the answer?</p>
          <p className="text-xs text-slate-500">Raise a support ticket — replies arrive here and by email.</p>
        </div>
        <Link to="/support" className="shrink-0 rounded-lg bg-indigo-600 px-4 py-2 text-center text-sm font-semibold text-white hover:bg-indigo-700">
          Contact support
        </Link>
      </div>

      {/* ── Search ──────────────────────────────────────────── */}
      <div className="relative mb-8">
        <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
        <input
          type="text"
          placeholder="Search help articles…"
          value={query}
          onChange={e => { setQuery(e.target.value); setActiveId(null); }}
          className="w-full rounded-xl border border-slate-200 bg-white pl-10 pr-4 py-3 text-sm shadow-sm placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:border-transparent transition"
          style={{ '--tw-ring-color': withOpacity(primary, 0.3) }}
          onFocus={e => { e.target.style.borderColor = primary; e.target.style.boxShadow = `0 0 0 3px ${withOpacity(primary, 0.15)}`; }}
          onBlur={e => { e.target.style.borderColor = ''; e.target.style.boxShadow = ''; }}
        />
      </div>

      {/* ── Results count when searching ────────────────────── */}
      {query && (
        <p className="text-xs text-slate-400 mb-4">
          {filtered.reduce((s, sec) => s + sec.articles.length, 0)} article{filtered.reduce((s, sec) => s + sec.articles.length, 0) !== 1 ? 's' : ''} found
        </p>
      )}

      {filtered.length === 0 ? (
        <div className="text-center py-16">
          <HelpCircle size={32} className="mx-auto mb-3 text-slate-300" />
          <p className="text-slate-500 text-sm">No articles found for "<strong>{query}</strong>"</p>
          <button onClick={() => setQuery('')} className="mt-2 text-xs font-medium transition" style={{ color: primary }}>
            Clear search
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">

          {/* ── Section sidebar ──────────────────────────────── */}
          {!query && (
            <div className="md:col-span-1 space-y-0.5">
              {visibleSections.map(sec => {
                const isActive = activeId === sec.id;
                return (
                  <button
                    key={sec.id}
                    onClick={() => setActiveId(id => id === sec.id ? null : sec.id)}
                    className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm transition-colors text-left"
                    style={{
                      background: isActive ? withOpacity(primary, 0.08) : '',
                      color: isActive ? primary : '',
                      fontWeight: isActive ? 600 : undefined,
                    }}
                    onMouseEnter={e => { if (!isActive) e.currentTarget.style.background = '#f8fafc'; }}
                    onMouseLeave={e => { if (!isActive) e.currentTarget.style.background = ''; }}
                  >
                    <sec.Icon size={14} className="shrink-0" style={isActive ? { color: primary } : { color: '#94a3b8' }} />
                    <span className={isActive ? '' : 'text-slate-600'}>{sec.title}</span>
                    <span className="ml-auto text-[11px] text-slate-400">{sec.articles.length}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* ── Article panels ───────────────────────────────── */}
          <div className={query ? 'md:col-span-3 space-y-4' : 'md:col-span-2 space-y-4'}>
            {filtered
              .filter(sec => !activeId || sec.id === activeId || !!query)
              .map(sec => (
                <div key={sec.id} className="bg-white rounded-xl border border-slate-200 overflow-hidden">
                  {/* Card header */}
                  <div className="flex items-center gap-2.5 px-5 py-3.5 border-b border-slate-100">
                    <div className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                      style={{ background: withOpacity(primary, 0.1) }}>
                      <sec.Icon size={13} style={{ color: primary }} />
                    </div>
                    <span className="text-sm font-semibold text-slate-800">{sec.title}</span>
                    <span className="ml-auto text-[11px] font-medium px-1.5 py-0.5 rounded-full"
                      style={{ background: withOpacity(primary, 0.08), color: primary }}>
                      {sec.articles.length}
                    </span>
                  </div>
                  {/* Articles */}
                  <div className="px-5 divide-y divide-slate-100">
                    {sec.articles.map((art, i) => (
                      <Article key={i} {...art} primary={primary} />
                    ))}
                  </div>
                </div>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}
