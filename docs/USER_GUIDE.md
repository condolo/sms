# Msingi — User Guide

**Version 4.40.0** · Updated 2026-06-23

> **Looking for admin guides?**
> - 🔧 [Platform Admin Guide](PLATFORM_ADMIN_GUIDE.md) — for the Msingi platform owner
> - 🏫 [School Admin Guide](SCHOOL_ADMIN_GUIDE.md) — for your school's IT admin / Super Admin
> - 👤 This guide — for all other staff, parents, and students

---

## Table of Contents

1. [Getting Started](#1-getting-started)
2. [Dashboard](#2-dashboard)
3. [Students](#3-students)
4. [Admissions](#4-admissions)
5. [Classes](#5-classes)
6. [Subjects & Timetable](#6-subjects--timetable)
7. [Attendance](#7-attendance)
8. [Academics & Gradebook](#8-academics--gradebook)
9. [Exams](#9-exams)
10. [Finance](#10-finance)
11. [Communication](#11-communication)
12. [Events & Calendar](#12-events--calendar)
13. [Behaviour & Pastoral](#13-behaviour--pastoral)
14. [HR & Staff](#14-hr--staff)
15. [Reports & Analytics](#15-reports--analytics)
16. [Settings](#16-settings)
17. [Role Reference](#17-role-reference)

---

## 1. Getting Started

### Registering Your School
If your school is not yet on Msingi, visit [msingi.io](https://msingi.io) and click **Get Started**, or go to [msingi.io/plans](https://msingi.io/plans) to compare what each plan includes before registering. Then complete the 4-step registration wizard:

1. **School Details** — name, type, country, URL slug, curriculum, sections
2. **Admin Account** — your name and email address (no password needed — see below)
3. **Choose Plan** — Base, Student, or Family (differ only by who can log in — students and/or parents; every plan includes the full ERP. 30-day free trial on all plans)
4. **Review & Launch** — confirm your details and click **Launch My School** to submit

> **Curriculum options**: CBE (Kenya — Competency Based Education), IB (International Baccalaureate), British (Cambridge / Edexcel), American (US Common Core / AP)

> **No password at registration** — Msingi generates a secure temporary password for you server-side. It will be emailed when your school is approved. You do not set a password during registration.

> **Inline validation** — if a required field is empty or invalid, a red banner appears below the step heading and the specific field turns red. Fix the highlighted fields and click Continue again — no browser popups.

After submitting, your application enters a **pending review** state. You will receive a **confirmation email** at the address you provided, and hear back within **24 hours**.

> **Note**: If you did not receive a confirmation email, check your spam folder. Ensure your school's email server is not blocking the sender `support@msingi.io`.

### Approval Process
Once the Msingi team reviews and approves your school, you will receive a **welcome email** containing:

| What | Example |
|------|---------|
| **Login URL** | `https://school-management-ecosystem.onrender.com/login` |
| **Your email / username** | `admin@yourschool.edu` |
| **Temporary password** | `xK7mNpQrBvW3` (system-generated, 12 chars) |

Click the link in the email — it will take you directly to the login page. Enter your email and temporary password. You will immediately be prompted to set a permanent password.

> ⚠️ **Save the approval email.** The temporary password is displayed once. If you miss it, contact the Msingi team.

If your application is not approved, you will receive an email explaining why, and you are welcome to reapply after addressing the concern raised.

### Trying the Platform Before Registering

Not ready to commit? Visit **[demo.msingi.io](https://demo.msingi.io)** to explore the full system on the Enterprise plan with realistic sample data.

Click any role card to log in instantly — no password typing needed:

| Role | What you see |
|------|-------------|
| **Admin** | Full system — all modules, settings, reports |
| **Deputy Principal** | Academic management, timetable, behaviour |
| **Teacher** | Attendance registers, grade entry, messages |
| **Finance Officer** | Invoices, fee collections, payment reports |
| **Parent** | Child's records, attendance, communications |
| **Student** | Own timetable, grades, behaviour history |

> The demo is shared — any changes you make are visible to other demo visitors. Your real school data is always separate.

### Comparing Plans

Visit **[msingi.io/plans](https://msingi.io/plans)** to compare Base, Student, and Family — they differ only by who gets a portal login (staff only / + students / + parents), not by which modules are included; every plan has the full ERP. Each plan column has a **Get Started** button that takes you directly to the contact form pre-filled for that plan.

> **Note**: msingi.io is an external marketing site, outside this codebase — if its pricing ever looks off, the authoritative source is `server/config/pricing.js` in the app repo, not this guide or that page.

> **Note**: You cannot log in while your school is pending. If you try, you will see a clear "Application Under Review" screen.

---

### Logging In
1. Open Msingi in your browser.
2. Enter your school email address and password.
3. Click **Sign In**.

### Demo Access
Visit **[demo.msingi.io](https://demo.msingi.io)** and click any role card in the **Quick Login** panel. Credentials are filled automatically — click **Sign In** or wait for auto-submit. No typing required.

Available demo roles: **Super Admin · Teacher · Parent · Finance · Student · Deputy Principal**

### First Login — Setting Your Password
If your account was created by an administrator (individually or via bulk import), you will be asked to **set your own password** the very first time you sign in. Your temporary password (sent to your email) is valid for one login only.

### Forgot Password
On the sign-in page, click **Forgot your password?**, enter the email on your account and click **Send reset link**. The link arrives by email and works for one hour. This works on your school's own sign-in page and on a group portal shared by several schools (for example a "Group of Schools" address); on a group portal the new password works for every school you have access to. If no email arrives, check spam, or ask the school office.

You can also contact your school administrator to reset your password. They can generate a new temporary password for you immediately from **Settings → Users** — no email required. See [Your Profile & Password](#your-profile--password) below for how to then change it yourself.

### Auto-Logout (Security)
For your security, Msingi automatically signs you out after **10 minutes of inactivity**. At 9 minutes, an amber warning toast appears — click **Stay signed in** to reset the timer. This protects shared or unattended devices.

### Password Policy (90-Day Rotation)
Current authentication policy requires a password change every **90 days**. When your password is about to expire:
- A **dashboard banner** appears at the top of your screen (blue → amber → red as expiry approaches)
- An **email reminder** is sent at 7, 3, 1, and 0 days before expiry
- On the expiry day, you will be prompted to set a new password **before** you can log in

Your new password must be at least 8 characters. After changing it, a security confirmation email is sent to your address.

### Your Role
Your role determines which modules appear in your sidebar and what actions you can take. See [Role Reference](#17-role-reference) for a full breakdown.

### Navigation
- Click any item in the **left sidebar** to navigate to that module.
- The **topbar search** finds students by name or admission number.
- The **back button** works normally — Msingi uses URL hash routing.
- The **bell icon** shows your latest notifications.

---

## 2. Dashboard

The Dashboard is the first screen after login. What you see depends on your role.

### System Announcement Banners
When Msingi schedules a platform update or maintenance window, a **coloured banner** appears at the very top of your dashboard:

| Banner type | Colour | What it means |
|---|---|---|
| 🔧 Scheduled Maintenance | Amber | A maintenance window is planned — back up your data |
| 🚀 Platform Update | Purple | A new version is being deployed |
| 🔒 Security Notice | Red | A security-related change is being applied |
| ℹ️ General Info | Blue | A general platform notice |

For **maintenance and security** banners, you will see a **"Back Up My Data Now"** button — as a superadmin, click it to immediately download a full export of your school's data before the update. Click **Dismiss** when you have read and actioned the notice.

### Password Expiry Banner
If your password is expiring within 7 days, a banner appears above the dashboard cards (urgency colour-coded). Click **Change Password** to update it immediately.

### Trial Expiry Banner
If your school's free trial ends within 7 days, a banner displays the days remaining. Click **Manage Subscription** to review your plan.

### New School — Setup Wizard
If you are a **Super Admin** and your school has just been approved, the dashboard will display a **Setup Checklist** at the top. This is a 7-step guide to getting your school fully configured:

| Step | What to do | Where |
|------|-----------|-------|
| 1 | Complete school profile (address, phone, logo) | Settings |
| 2 | Set up academic year & terms | Settings |
| 3 | Create classes / grades | Classes |
| 4 | Add teaching staff | HR & Staff |
| 5 | Enroll your first students | Students |
| 6 | Configure fee structures | Finance |
| 7 | Set up report card templates | Reports |

A **% completion bar** shows your progress. Each step is clickable and takes you directly to the right module. Once all 7 steps are done, you can dismiss the wizard permanently. You can also click **"Hide for now"** at any time.

### Data Backup (Super Admin)
A **"Data Backup & Export"** card is visible on the Super Admin dashboard, below the Quick Actions. Click **Back Up Now** to instantly download a complete JSON export of all your school's data — students, staff, classes, finance, attendance, behaviour, reports, and every other module. The download begins immediately in your browser.

- No data is stored on Msingi's servers during the backup — the file goes directly to your computer
- Every backup is logged (date, record count, system version) — click **View backup history** to review past exports
- You can also trigger a backup from the **"Backup Data"** tile in the Quick Actions grid
- **Always back up before a major platform update** (you will be reminded automatically by dashboard banners and email)

### Permission-Aware Layout
The dashboard only shows cards, charts, and Quick Actions for modules your role can access. A teacher will never see Finance cards; a Finance Officer will not see student-enrolment stats. The menu, page tabs and buttons follow the same rules: what your role was not given is not shown. If something you need is missing, ask your Admin to tick it under **Settings → Roles & Permissions**.

### Admin / Super Admin / Deputy Principal
- **KPI cards**: total students, staff, attendance rate, fee collection rate
- **Quick Actions grid**: all modules your role can access — Enrol Student, Mark Attendance, Admissions, Finance, HR, Lessons, Reports, and more; each tile shows only when you have permission
- **Recently Enrolled**: latest student enrolments
- **Students by Gender** chart and monthly enrolment trend
- **Upcoming Events** (the next six, including any still running), **Announcements**, and **Birthdays** widgets

### Teacher / Staff
Teachers and staff land on the main `/dashboard` (inside the sidebar shell) — not a separate portal. The teacher view includes:
- **Timetable**: today's lessons with live NOW/NEXT badges
- **Attendance widget**: ring chart of today's register completion for your classes
- **At-risk students**: students in your classes flagged for attendance or behaviour
- **Curriculum coverage**: lesson-plan delivery progress per subject
- **My Classes**: enrolment and quick links per assigned class
- **Form Class**: pastoral summary for classes you are form tutor of
- **Upcoming Exams**: next scheduled assessments for your classes
- **HR panel**: your three latest leave requests with their status, and your latest payslip
- **Departments**: your department membership and HOD
- **Events & Announcements**: school-wide notices

Quick Actions for teachers include Attendance, Timetable, Lessons, Messages — finance and admissions tiles are not shown.

### Finance Officer
- **KPI cards**: fee collection rate, outstanding balance, upcoming invoices
- **Quick Actions**: Finance, Reports — student enrolment cards not shown

### Parent
- Summary for each of your children: attendance, behaviour balance, outstanding fees

### Student
- Personal attendance record, behaviour balance (merit vs demerit), upcoming exams

---

## 3. Students

### Viewing Students
Navigate to **Students** in the sidebar. The list shows all active students with photo initials, admission number, class, and house.

**Filters**: search by name, filter by class, section, or status.

### Student Profile
Click any student row to open their full profile:
- **Overview tab**: personal details, class, house, guardian contacts
- **Academic tab**: current grades, exam results, report cards
- **Attendance tab**: monthly attendance breakdown
- **Behaviour tab**: merit/demerit history, current stage, milestone badges
- **Finance tab**: invoice history and payment status
- **Timetable tab**: this student's own weekly schedule — their class's whole-class lessons, their stream's lessons (including lessons their stream shares with another), and only the option subjects they're enrolled in, grouped by day. The student and parent portals show the same.
- **Medical tab**: emergency contact, doctor/clinic details, medical notes. The full profile needs **Medical Centre → Student Medical Profile** (*2026-11*); other staff see the emergency contact, and the condition flags if they have Medical Alerts
- **Portal tab** (admin/principal/deputy only): create or reset the student's own login and, if a parent email is on file, the parent's login; deactivate or reactivate the student. See `SCHOOL_ADMIN_GUIDE.md` §7 for the full workflow, including bulk activation for many students at once.

> **Correcting a parent email (v5.295.0):** if you change or clear a parent email on a student, the old parent's login is checked. If that address still belongs to the parent of other children, or the new address already has a login, the old parent can no longer see this student, and the student is linked to the new address's login if one exists. If the old address is on no other child's record, it is the same parent changing address, so their login moves to the new email. The message after saving says which happened.

### Adding a Student
Click **+ Add Student** (admin/superadmin only). Fill in:
- Full name, date of birth, nationality, gender
- Class assignment and admission number
- Guardian details (at least one required)
- Medical notes (optional)

> **Tip**: Students are usually created automatically when an Admissions application is approved. Use manual addition only for direct enrollment.

> **Nationality, religion, personal email and phone (v5.322.1):** these are now kept when you edit a student. Before this version the form showed them but did not save them, so anything typed earlier has to be entered again. Gender can be left blank on an edit.

> **Two people editing the same student (v5.323.0):** if you change different details, both are saved. If you both change the same one, the second person sees both values and chooses **Use theirs** or **Keep mine**. Nothing is overwritten without being shown.

### Regular and part-time learners *(v5.322.0)*
For schools where some learners come only on certain days or hours. An admin turns it on in **Settings → School → Admissions & Payments → Regular and part-time learners**; it is off for every other school.

- **Attends as:** Regular or Part-time. **Learns:** At the centre, Virtual or Homeschooling. Both are asked in Admissions, on **Enrol Student** and **New Application**. For existing students, open the profile and click **Edit**. A student with neither set is treated as Regular.
- **Days and hours** (part-time): add one row per day or time. A learner can have several times on the same day.
- **What they pay** (part-time): an amount per hour, day, week, month or term. Only people with Finance access see it.
- Changing a learner to Regular keeps their days on file but stops using them.
- **Part-time sessions** (Timetable → Part-time sessions): a part-timer's own lessons, with a subject, a teacher, one or more part-time learners, a day and a time, every week or once. Any time on any day, evenings and weekends included. A session is refused if the teacher, a learner or the room is already busy then; a session outside a learner's own hours is saved with a warning. A learner's sessions show on their profile's Timetable tab, and a teacher's on their own timetable under **My part-time sessions**, where the teacher also marks each learner Present, Late, Absent or Excused for the day. The session's teacher also enters that learner's marks and report comment for the subject for the term; the class's subject teacher sees them read-only. A learner has one session teacher per subject *(v5.340.0)*.
- In **Students → Filters** you can list only part-timers, or only virtual or homeschooled learners. Export does not use these two filters.
- The Dashboard's **Total Students** card shows regular and part-time learners apart, e.g. "120 regular · 15 part-time" (students on the roll; those who have left aren't counted).

### Editing a Student
Open the profile and click the **Edit** button. All fields are editable including house assignment.

### Student Status
- **Active** — currently enrolled
- **Suspended** — still belongs to the school
- **Inactive** — deactivated; out of class lists and new reports until reactivated
- **Graduated** — completed schooling
- **Transferred / Withdrawn** — left the school

**Finding a student who has left** *(2026-12)*: inactive, graduated, transferred and withdrawn students are not shown in class lists, registers, the Markbook, reports, rankings, messages or student searches. Go to **Students**, choose the **status** first, then the **class** they were last in. Nothing is deleted: open the student to see their marks, reports, incidents and fees. Past academic years still include them.

Changing the status also switches the student's login off or on. A parent keeps theirs while another of their children is at the school. Unpaid fees stay in Finance, and a bus seat, hostel bed, club or borrowed book stays listed until you end or return it.

> **Note:** A student cannot be deleted while they have open behaviour appeals. Resolve or close all pending appeals first.

---

## 4. Admissions

### The Pipeline
Applications move through stages: **Inquiry → Application → Review → Interview → Decision → Enrolled**

### Receiving Applications
- **Online form**: share the public URL (`#apply/<token>`) with prospective families. They can fill it in without logging in.
- **Manual entry**: click **New Application** to enter details directly.

### Reviewing an Application
1. Click an application in the pipeline.
2. Review all submitted information and documents.
3. Move it to the next stage using the stage buttons.

### Approving and Enrolling
1. Click **Approve** on a decision-stage application.
2. Assign a **class**, **year group**, and (optionally) a **house**.
3. Click **Enroll** — a student record is created automatically with all application data carried over.

### Rejecting an Application
Click **Reject** and provide a reason. The applicant family can be notified via the Communication module.

---

## 5. Classes

### Structure
Msingi supports four **sections**: KG, Primary, Secondary, and A-Level. Each section contains classes.

### Managing Classes
- **Add Class**: specify name (e.g. "Grade 7A"), section, and homeroom teacher.
- **Edit/Delete**: use the action buttons on each class row.
- Class capacity and room assignment are optional but recommended.

### Moving a Stream to Its Own Class (*2026-12, v5.307.0*)
Use this when streams of one class should each be a class, e.g. KG Emerald, KG Ruby and KG Pearl. You need to be an admin, or have **Move a Stream to Its Own Class** in Settings → Roles & Permissions.

1. Do it when no one is marking a register or entering marks.
2. Open the class and click **Move to its own class** on the stream.
3. Choose the class to move to (same section), or **A new class…**, then **See what moves**.
4. Read the list. Choose where each teacher assigned to the whole class will teach. Anything in red must be sorted out first.
5. Click **Move**. The children go with this year's registers, marks, comments, indicators and report cards. Earlier years stay with the old class.
6. Ask teachers to refresh their screens.

- **Undo** is at the bottom of the class page. It works until something new is saved in the new class.
- Each class then has its own indicators: changing one no longer changes the other.
- A report card published before the move keeps the class name that was printed on it.
- When the old class has no streams left, you can delete it on the Classes page. Its earlier years are kept.

### Homeroom Teacher
Each class can have one homeroom teacher. This teacher sees all class students in the Attendance and Behaviour modules.

---

## 6. Subjects & Timetable

### Subjects
Navigate to **Subjects**. Each subject has:
- **Name** and **code** (e.g. MATH, ENG)
- **Curriculum** tag: Cambridge, IB, or Custom
- **Key Stage** assignment (for filtering)

Admins can **edit** or **delete** subjects directly from the catalogue. A subject cannot be deleted while it appears in the timetable, is assigned to a class, or has grade records.

**Where a class's curriculum shows** (Subjects → Curriculum). Adding, removing or changing a subject updates straight away (*v5.297.0*):
- **Timetable → Subject allocation**: a subject added to a class gets a row needing a teacher; a removed subject's existing assignments are marked "not in this class's curriculum".
- **Markbook (admins)**: the class's subject list is its curriculum.
- **Markbook (teachers)**: a teacher sees the subjects they are assigned in Subject allocation, so a new subject appears for them once they are assigned it. This includes assignments made before the teacher's login was linked to their staff record, and since v5.304.0 those count for saving marks, comments, exams, lesson plans and electives too, not just for showing the subject. The class list shows the teacher's own classes, as the register does, even when the school has given teachers the view-only "View Whole-School Mark List" permission. This applies to every teaching role, including roles a school creates itself (for example Co-Teacher, Intern or Coach): only management (admin, principal, deputy, head of department) and anyone given Edit on "View Whole-School Mark List" see every subject of the class.
- **Kindergarten classes**: the markbook also lists only subjects in the class's Kindergarten report template.


#### Compulsory subjects: nothing to enrol *(2027-01)*

A subject marked compulsory for a class (★ in **Subjects → Enrollment**) is taken by everyone in that class, including students who join later. You don't enrol or remove anyone. If only some students take it, make it optional for that class in **Subjects → Curriculum**. Students who already have marks in it this year stay enrolled; enrol any others who take it.

A subject can't be removed from a class while it has marks this year.

#### A student enrolled in a subject their class doesn't offer *(2027-01)*

This happens when a student changes class. The subject can't be marked or timetabled for them, so Msingi asks what to do:

- **Add to the class:** the class does teach it. It is added as an optional subject, and only students enrolled in it take it.
- **Remove:** the student no longer takes it. If they have marks in it, each term starts un-ticked, which keeps those marks on that term's results.
- **Decide later:** nothing changes. It stays listed under **Subjects → Warnings**.

The question appears as soon as you save a new class on the student's profile. Year-end promotion lists these subjects in its preview; settle them afterwards under **Subjects → Warnings**. You need Edit on Subjects to add or remove.

Students can be enrolled only in subjects their class offers. Add the subject to the class first, in **Subjects → Curriculum**.

#### Optional subjects: who takes them, and their marks *(2026-12)*

Go to **Subjects → Enrollment** to add or remove students in an optional subject.

- **Removing a student who has marks:** Msingi lists the marks term by term. Ticked terms are *set aside*: they leave the Markbook and new report cards, but are not deleted. Untick a term if the student really took the subject then and has stopped since.
- **Enrolling the student again** brings the marks back. If a newer mark was entered for the same assessment, the newer one is kept.
- Marks from past years are never affected.
- Admins can see who enrolled or removed a student, and when, in the audit log.

### Timetable
Navigate to **Timetable** to build the weekly schedule.
- Select a class to view or edit its timetable.
- Click an empty slot to assign a subject and teacher.
- A lesson that would put a class, teacher or room in two places at once is refused, with the reason. Imports skip such rows and say why. This holds whether the teacher's lessons were saved under their staff record or their login: both count as the same person.
- **Lessons to place** shows, for each class and subject, how many lessons a week are needed (from teaching assignments), how many are placed, and how many are left.
- **Days & rules** sets the working days (add Saturday if your school teaches then) and the timetable rules (e.g. most lessons a teacher teaches in a day).
- In **Teacher View**, **Availability** marks the periods or days a teacher can't teach.
- Set **Lessons/wk** and **Doubles** for each class and subject in **Timetable → Subject allocation** (the one place who-teaches-what is entered; teacher profiles show it read-only), and **Room needed** on subjects that need a lab or hall.
- **Topics ticked for the whole class** (before it had streams) count for every stream; unticking one from a stream takes it off that stream only (*2026-11*).
- The coloured boxes at the top of **Subject allocation** count what is left to do and explain it; click one to see only those subjects (*2026-12*).
- **Needs a stream** in Subject allocation marks a teacher assigned to a whole class that now needs a teacher per stream. Use **Move to stream**, or × if they don't teach it; to assign someone else, use the row that names the stream (*2026-11*).
- Tick **Lock this lesson** to pin a lesson so it can't be changed or removed until unlocked.
- **Teaching together** (*2026-11*): two teachers can share the same lessons (co-teaching), and two streams can have a lesson together (e.g. 7i + 7ii PE). Link their assignments in Timetable → Subject allocation (**Together**), or use **Also teaching** / **Taught together with** when adding a lesson. Co-taught lessons appear on every teacher's timetable as "Teacher A & Teacher B"; combined lessons appear on each stream's timetable.
- **One lesson for several classes** (*v5.321.0*): one teacher can take two or more classes together, e.g. Year 12 and Year 13 Pure Maths. Use **Also for other classes** when adding a lesson, or link the classes under Subject allocation (**Together**). It shows on every class's timetable, and each class keeps its own register and marks.
- **Who is listed as a teacher** (*2027-01*): Subject allocation lists people who have classes, subjects or a teaching role. Other staff are still at the bottom of every teacher list, under **Other staff**. Someone who has left stays listed until they are deactivated.
- **Optional subjects per stream** (*2027-01*): if each stream has its own teacher for an optional subject, choose the stream when you add the teacher in Subject allocation, or click **Move to stream** on a whole-class row. Each stream then gets its own lessons, and the two can run at the same time. A teacher moved to one stream stops seeing the other streams' register and marks for that subject. Students must be in the right stream on their profile.
- **Generate** shows one timetable for each stream (*2027-01*).
- **Options that can run together** (*2027-01*), in Subject allocation, shows which optional subjects of a class can share a period because no student takes both, and who takes both where they can't. You don't set anything: **Generate** uses this automatically, from who is enrolled.
- **Student days** (*2027-01*) shows every student's lessons and free lessons each day, and why someone has too many. To limit them, turn on **Most free lessons a student has in a day** in Days & rules: **Generate** then evens out students' days, and free periods show to students and parents as **Private study**.
- **Subject time rules** in Days & rules say when a subject must not be taught (e.g. no PE in lesson 1).
- **Generate** builds a timetable automatically from the assignments and rules.
- **Bell Schedules**: each row has a **Break** tick. Tick it for breaks and lunch, so no lessons are placed there; leave it unticked for lesson periods. A row named like a break but not ticked (or "Period 4" ticked as a break) is outlined in amber with a note, and saving tells you which rows to check (*v5.296.0*).
- Print or export the timetable from the action bar.
- Full details: [Timetabler Guide](TIMETABLER_GUIDE.md).

---

### Lesson plan boxes and limits (*v5.312.0*)

Learning Activities holds up to **5000 characters**. Objectives and Assessment hold 2000; Resources, Remarks, Homework, each differentiation level and each reflection box hold 1000. Each box grows as you type and can be dragged taller. A counter under it shows how many characters you have used; it turns red if you go over and says by how much, so shorten the text before pressing Save. The printed lesson plan (Print / export) continues onto a second page when a plan is long.

### Lesson coverage: export and share (*2026-11*)

Admins, deputies and heads of department: **Lesson Plan → Overview**.
- **Filter on screen** by **Department**, **Class**, **Stream** (after choosing a class), **Subject** and **Teacher**, alone or together (e.g. Sciences in Form 2). The table shows only those rows, with the total covered. A stream also shows the subjects taught to the whole class. The department is the subject's department in Subjects & Departments.
- **Export** downloads what the filters show; with no filter, the **whole school**. Tick **List every topic** to include each topic and subtopic with Covered / Not yet and the date it was covered. **PDF** to print or send; **Excel (CSV)** opens in Excel or Google Sheets. A PDF with every topic holds up to 150 rows; use CSV for more.
- The search box narrows the table only, not the export.
- The figures are the same on screen and in the export. A subject with no topics added shows 0 / 0. Marks given to individual students are not counted as class coverage.

## 7. Attendance

### Taking the Register
1. Navigate to **Attendance**.
2. Select your class. Teachers see the classes they have a Teaching Assignment for, plus any stream they are Form Teacher of — the timetable does not need to be set up first. Staff given **All Classes (not just assigned)** in Settings see every class.
3. Select the date (defaults to today).
4. Mark each student: **Present**, **Absent**, **Late**, or **Excused**.
5. Click **Save Register**.

> **Unmarked students (v5.292.0):** you don't have to mark everyone. A student you leave unmarked is **not recorded** for that day: they are not counted absent, and their parents get no absence alert. To fill them in later, open the same date, mark them and click **Save Register**. If you only add students who had no record, no amendment is needed. Changing a student who is already saved still asks you to confirm the amendment.

> **Part-time learners (v5.322.0):** a part-timer's name shows the hours they are expected, or "Not expected today". The **All** buttons leave out part-timers who aren't due or have no days set. Mark them one by one if they come. Learners who aren't due don't count as unmarked.

### Bulk Actions
- **Mark All Present**: one click to mark the whole class.
- **Copy Previous**: pre-fills today's register from yesterday's.

### Viewing Reports
Switch to the **Reports** tab in Attendance to see:
- Individual student attendance percentage
- Class-level daily/weekly/monthly summaries
- Absence trend charts

### Absence Notifications
When a student is marked Absent, parents with linked accounts receive an automatic notification.

---

## 8. Academics & Gradebook

### Entering Continuous Assessment Marks
1. Navigate to **Academics**.
2. Select a class and subject.
3. Enter marks for each student in the marks grid — choose the assessment type (Classwork, Homework, Test, etc.).
4. Click **Save** — grades and percentages are calculated automatically.

### How Final Scores Are Calculated
Each school configures its own **assessment weights** (e.g. Classwork 20% + Mid-Term 30% + End-Term 50%). The system applies these weights to produce a single **final score** per subject per student. If a student has no entry for a particular assessment type, the available types are normalised to 100%.

### Grade Boundaries
Configured school-wide in **Settings → Academic Config**. Each school can define its own grade bands:

| Grade | Score Range | Points | Descriptor |
|---|---|---|---|
| A | 80–100 | 4.0 | Excellent |
| B+ | 75–79 | 3.5 | Very Good |
| B | 65–74 | 3.0 | Good |
| … | … | … | … |

> Administrators can customise all grade bands, points, and descriptors. The default pass mark is 40%.

### Mark States
Instead of simply "absent", the system distinguishes four special mark states:

| State | What it means | Counted in average? |
|---|---|---|
| **ABS** | Student was absent for this assessment | No (excluded) |
| **MIS** | Mark not yet entered by teacher | No — teacher action needed |
| **EXM** | Student exempted (medical, etc.) | No |
| **INC** | Incomplete — blocks report approval | No — must be resolved first |

A normal score uses the **present** state and is always counted.

### Report Comments
- **Subject teachers** can add a written comment per student per subject
- **Class teachers** can add an overall remark per student
- **Principals** (admin role) can add a principal's comment per student

The class teacher's and principal's remarks, and Sports & Talent, can be up to **2,000 characters** each; a subject comment can be up to 1,000. The remark box grows as you type and shows how many characters are left. Leave a line between paragraphs and they print that way.

Comments carry forward when a report card is republished — they are not wiped on re-generation.

### Viewing Progress
The **Progress** tab shows a student's grade trajectory across terms. Grade trends are colour-coded (green = improving, red = declining).

---

## 8A. Grades & Assessment System (CA / HW / MT / ET)

Navigate to **Grades & Assessment** in the sidebar for the structured term-based grading system.

### Assessment Types

| Code | Full Name | Default Weight |
|------|-----------|---------------|
| **CA** | Continuous Assessment | 20% |
| **HW** | Homework / Assignment | 10% |
| **MT** | Mid-Term Exam | 30% |
| **ET** | End-Term Exam | 40% |

Weights are fully configurable by the school admin. The system enforces that they always total **100%** — it will block saving if they don't.

**Renaming a type (v5.347.0).** In **Exams → Configuration → Assessment Types**, type a new code or name, for example PR and Presentation in place of HW. Choose the term the **new name starts from**, and check what **earlier terms keep**. Then save. Marks stay where they are, and reports for earlier terms keep the old name, even if you publish them again. Do not add a second type for this: it would start with no marks.

### Mark Entry (Teachers)
1. Go to **Grades & Assessment → ✏️ Mark Entry**
2. Select: **Class → Subject → Term (1/2/3) → Assessment Type → Instance** (e.g. CA 1 or CA 2)
3. Enter each student's score out of **100** — the system handles all weighting in the background
4. Click **Save All Marks** — the grid shows live class statistics (average, pass rate, high/low)

> **Note:** MT and ET can only be entered by admins and deputies by default. Your admin can enable teacher exam entry in Configuration.

> **Only the class's students (v5.291.0):** marks are saved only for students of that class: in it now, in it in an earlier year, or already holding marks in it. If a save says a student is "not in this class" or "not in this school", nothing in that save was stored; the class list on screen is out of date. Reload and enter the marks again.

### How Marks Are Calculated

**Multiple instances** (e.g. CA1 + CA2) are **averaged**, then the weight is applied:
```
CA avg = (CA1 + CA2) / 2   →   contributes CA avg × 20% to the term total
```

**Full term total:**
```
Term Total = (CA avg × 20%) + (HW avg × 10%) + (MT × 30%) + (ET × 40%)
```

**Half-term report** (CA + HW + MT only, re-scaled to 100%):
```
Half-term = CA avg × 33.3% + HW avg × 16.7% + MT × 50%
```

**Term 2 & 3 Final Grade** blends the term total with the running ET average:
```
Term 2 Final = (Term 2 Total + avg(ET1, ET2)) / 2
Term 3 Final = (Term 3 Total + avg(ET1, ET2, ET3)) / 2
```
This rewards consistent end-term performance across the year.

### Kindergarten / Competency-Band Classes *(new 2026-10)*

Some classes — typically early-years ones — aren't graded with a single numeric mark per subject. Instead each subject has a short list of **indicators** ("Can identify primary colours"), each scored and matched to a **Performance Band** (Excellent / Good / Needs Support, etc.) rather than a percentage. If your class has been set up this way, the Markbook looks different: instead of the usual CA/HW/MT/ET grid, you'll see each student's subjects broken into their indicators.

**How do I know if my class uses this?** You don't need to do anything to switch it on or off — it's entirely based on whether your school's admin has assigned a **Kindergarten Template** to your class (directly, or as the default for your Section, e.g. "Early Years"). If a template is assigned, the Markbook switches to indicator entry automatically the moment you select that class/subject; if not, you'll see the ordinary numeric grid, even for a class literally named "Kindergarten." Ask your admin (Exams → Kindergarten Templates) if you expected indicator entry but are seeing the numeric grid instead.

**Only the template's subjects (v5.290.0):** for a class with a Kindergarten template, the Markbook lists only the subjects in that template. A subject the class takes that isn't in the template is not offered at all (before, it opened as a numeric score grid whose marks never reached the Kindergarten report card), and scores can't be entered for these classes. To mark such a subject, the admin adds it to the template in **Exams → Kindergarten Templates**.

**Larger front page (v5.311.0):** the report card's front page is drawn bigger and easier to read, on Primary, Secondary and Kindergarten reports.

**Switching them off (v5.310.0):** Report Cards → Settings → General has *Show Principal's Signature* and *Show School Stamp*, both on by default. Turning one off hides it on every report card without deleting the upload.

**Signature and stamp (v5.309.0):** Kindergarten reports now show the principal's signature and the school stamp on the principal's sign-off, the same as other reports. Both come from Report Card Settings. The principal's title (for example "Team Leader") is set under Settings → General → "Principal's signature label" and is used on every report.

**Only subjects with indicators print (v5.308.0):** a Kindergarten report shows a subject only when your class has indicators for it this term (and this Mid-Term or End-Term report). Subjects on the template that your class doesn't take are left off. A subject with indicators but no marks yet for a child still shows, with dashes, so you can see what is missing.

**Adding indicators (2026-10-19):** the indicators themselves aren't pre-written by your admin — you add them, per class/subject/term, in an "Indicators for this term" panel at the top of the Markbook. Type what you actually assessed this term (e.g. "Able to count to 20"), set its maximum score, and add it — it's immediately available to score every student against. You can edit or delete an indicator any time before students have scores against it; once scored, you'll need to remove those scores first. Indicators don't carry over automatically from one term to the next, since what you taught (and so what you're assessing) can genuinely change.

**Entering scores:**
1. Open a student from the class/subject list.
2. For each indicator, either pick a **Performance Band** (this fills in the expected score for you, but you can still change it) or type a score directly — up to that indicator's own maximum (indicators don't all share the same maximum; check the number shown next to each one).
3. Save. The subject's overall percentage is calculated as earned ÷ possible across all its indicators.
4. There's no submit step — scores stay editable for every student until the class/term's report cards are published. Publishing locks them automatically (see §9 below); an admin can unlock a specific subject afterward for a rare correction.

**Band-only subjects (2026-10-23):** some schools set a template — or an individual subject within it — to **band-only scoring**. There, step 2 above has no number box at all: you only pick a Performance Band per indicator, nothing to type or override. The subject's grade is then the band nearest the average of the bands you picked across its indicators, not a percentage lookup. You can't tell this is on just by looking at the indicator list — it only shows once you open a student to score them. Ask your admin (Exams → Kindergarten Templates) if you expected a score box and aren't seeing one, or vice versa.

Report cards for these classes are generated and published from the same **Report Cards → Generate & Publish** screen as every other class — just pick the class and term as usual; the screen detects the Kindergarten template automatically and shows the matching preview (indicator/band/score per subject, not the numeric table).

### Report Cards

Go to **Grades & Assessment → 📊 Report Cards**. Filter by class, student, and term.

**Template A — Detailed:** Shows each term's components (CA, HW, MT, ET) side-by-side, with ET reference columns from previous terms and the blended final grade. Best for full parent reports.

**Template B — Summary:** Shows only Term 1, Term 2, Term 3 averages and a final annual average (equal thirds). Best for brief progress views.

Toggle **Half-term report** to see a mid-term snapshot (CA + HW + MT only, rescaled to 100%).

Score colour coding: 🟢 ≥70% · 🟡 ≥50% · 🔴 <50%

### Assessment Configuration (Admins only)

Go to **Grades & Assessment → ⚙️ Configuration**:

- **Weights** — adjust CA/HW/MT/ET percentages (must total 100%)
- **Instances** — set how many CA and HW assessments per term (1–5)
- **Template** — choose Detailed (A) or Summary (B) as the default report style
- **Schedule** — set date ranges for each assessment so teachers get automatic reminders

### Assessment Reminders

Go to **Grades & Assessment → 🔔 Reminders** to see all assessments that are:
- 📅 **Upcoming** — opening within the next 14 days
- ✏️ **Open** — currently active (between dateFrom and dateTo)
- ⚠️ **Overdue** — past their close date

Click **📧 Notify Teachers** to send an email + in-app notification to all teachers for all active/overdue assessments.

---

## 9. Exams *(updated 2026-10-11 — exams are now scheduling records; marks live in the Markbook)*

An exam is the **sitting** — class, subject, date, room — not where marks are stored. Creating one automatically opens the matching window in the Markbook for the assigned subject/stream teacher; marks are entered and moderated there, not on the exam itself.

### Creating an Exam
1. Navigate to **Exams → + New Exam**.
2. Set name, type (CA / Homework / Mid-Term / End-Term / Coursework), subject, class, date, time, and room.
3. Click **Save**. The exam starts in **Scheduled** status, and its Markbook window opens for the assigned teacher automatically.

### Exam Lifecycle
Exams use a simple 4-state scheduling tracker — there is no results-approval chain on the exam record itself:

```
Scheduled → In Progress → Completed
            (or → Cancelled from either state)
```

| Status | Who can set it | What it means |
|---|---|---|
| **Scheduled** | System, Admin | Exam is created, not yet started |
| **In Progress** | Teacher, Admin | Exam is underway |
| **Completed** | Teacher, Admin | The sitting is over |
| **Cancelled** | Admin | Exam will not take place |

### Entering Marks (Markbook) *(updated 2026-10-13 — see §9a for what happens at publish)*
1. Go to the **Markbook** tab and filter by class, subject, term, and assessment type.
2. Enter each student's score, or use the mark-state options for Absent / Missing / Exempt / Incomplete.
3. There's no submit-for-review step — marks stay editable until the report card for that class/term is published, unless separately locked. A student added mid-term must also be enrolled in the relevant subject; confirm that student's row appears in the selected Markbook roster before entering marks, especially for elective subjects.
4. Publishing the report card (§9a) locks every mark entry for that class/term automatically — the grid shows a plain **Locked** pill and can no longer be edited by the teacher.
5. If a mark needs correcting after publishing, ask an admin to unlock it from the **Review** tab (a reason is required). The unlock is temporary — it automatically re-locks 24 hours later unless an admin acts again first. After correcting the mark, an admin re-publishes to update the report card.

> **Changing a student's stream** *(v5.315.4)*: when you move a student to another stream of the same class (or give them a stream for the first time), the marks already entered for them in that class move with them, so the new stream's teachers and class teacher see them. Changing a student's class does not move their marks.

> **Class teachers see every subject** *(v5.315.3)*: on the Report Cards screen and on a student's profile, the class teacher (and assistant class teacher) of a stream now sees every subject's marks for that stream, not only the subjects they teach. Before this, other subjects showed "—" in each assessment column with only the average filled in. Class teachers still cannot change another teacher's marks.

> **Saved marks load first** *(v5.315.2)*: when you open a sheet, the Markbook shows "Loading saved marks…" until the marks already saved are on screen, then opens the grid. If they fail to load, press **Retry** in the red banner; do not re-enter them. If you type while marks are being refreshed, what you typed stays on screen until you save. Pressing Save with nothing new on the sheet now says "Nothing new to save" instead of an error.

> **Note**: Subject comments are never blocked by any of this — see §9a below. A teacher can write the comment and enter marks in either order, before or after publishing.

> **Who writes subject comments** *(v5.303.0)*: subject teachers write them in the Markbook, next to the marks. Anyone allowed to enter marks for a subject can write its comment, including roles your school created (such as Co-Teacher, Intern or Coach). On the Report Cards screen these comments are shown read-only, with "Subject teachers enter these in the Markbook", except to management and anyone given Edit on "View Whole-School Mark List", who can still correct them there. The class teacher's remark is still written on the report card.

### Status History
Every status change is logged. Open an exam and click **Status History** to see a full audit trail: who changed it, when, and why.

### Exam Timetable
The **Timetable** tab shows all scheduled exams in a calendar view. Export as PDF for distribution.

---

## 9a. Report Cards *(new in v4.6)*

> **Kindergarten / competency-band classes** use a separate report format (indicator/band/score per subject, no class ranking) and their own Generate & Publish flow — see **"Kindergarten / Competency-Band Classes"** under §8A. Everything below in this section describes the ordinary numeric (CA/HW/MT/ET) report cards.

### Leadership comments on report cards (*v5.315.0*)

A school can add up to 6 extra comments to every report card, for example from an Academic Coordinator or a Head of Section. An admin sets them up in **Report Cards → Settings → Workflow → Leadership Comments**: give each a name and choose who writes it (a role, or one person). Admins can write all of them, and whoever is chosen needs access to Report Cards.

The chosen person writes the comment on each student's report card (Report Cards → the class → the student → **Comments**; on a Kindergarten report, under the remarks) and presses that comment's **Save**. The comment prints after the Class Teacher's and Principal's comments, with the writer's name, on every report layout including Kindergarten. A comment left empty does not print.

If **Require report-level remarks to be complete** is on (Report Cards → Settings → Publication Policy), a student's report is not published until the Class Teacher's remark, the Principal's comment (each only if shown on the report) and every leadership comment are written. The rest of the class still publishes, and the Publish area lists who was held back and what is missing.

### How Report Cards Are Generated *(updated 2026-10-13)*
Your school administrator generates report cards at the end of each term. The process:

1. A preview can be generated at any time — there's no moderation gate blocking it
2. Admin clicks **Publish Report Cards** for the class and term, and confirms a warning explaining that publishing locks every mark entry in the Markbook for that class/term (teachers can no longer edit them) and makes the report cards visible to students and parents immediately
3. The system combines the Markbook's marks (CA/HW/MT/ET) using the school's configured weights
4. Final scores are calculated, grades assigned, and class rankings computed
5. A **permanent, versioned snapshot** is created for each student, and every mark entry that fed it is locked in the Markbook (§9)

> **Comments are never locked by marks.** A subject teacher can write or edit their comment before marks are submitted, after they're approved or locked, or anywhere in between — submitting marks never blocks the comment, and writing the comment never blocks submitting marks.

> **Subject teachers' names** are saved with the report when it is published (*2026-11*); a later change of teacher doesn't alter it. The confirm step lists them.


#### "Settle before publishing" *(2026-12)*

If a student has marks in an optional subject they are not enrolled in, the Report Cards screen lists it and publishing waits until each one is settled:

- **Enrol student:** the student does take the subject.
- **Set marks aside:** the marks belong to someone else or were entered by mistake. Nothing is deleted.
- **Keep for this term:** the student took the subject this term and has stopped since.

You need edit rights on Subjects to settle these.

#### Students who have left *(2026-12)*

A student marked transferred, withdrawn, graduated or inactive gets no new report card for the current year and no place in the ranking. Report Cards names them under **Left out, no longer at the school**. Their marks and earlier reports are kept. If one still needs a report for the term (for example a final-year class already marked graduated), change their status to Active, publish, then change it back.

### Versioning — Your Records Are Safe
If a report card needs to be corrected and republished, the **original version is never deleted**. Each republication creates a new version (v1 → v2 → v3). You can always view older versions if needed. Superseded versions are clearly marked.

### Downloading Your Report Card (PDF)
1. Navigate to **Reports → Report Cards**.
2. Select the term and class.
3. Click **Download PDF** next to a student's name.

> **Financial hold**: If your school has an outstanding fee balance, PDF downloads may be blocked. Contact the school office to clear the hold.

The PDF includes:
- Student details and class information
- Subject-by-subject breakdown (Classwork / Mid-Term / End-Term / Final Score / Grade)
- ★ marks next to subjects where the student scored the highest in class
- Class ranking
- Attendance summary
- Class teacher remark and principal's comment
- Signature lines

> **DRAFT watermark**: If you see a diagonal "DRAFT" watermark, the report card has not been officially published yet. Only request this as a preview — the official published version will have no watermark.

### Class Report Card (Admin)
Administrators can download a **merged PDF** containing all students in a class in a single file — useful for printing or archiving.

### Ranking
Class rankings are computed at publish time and frozen in the snapshot. If your school uses a special ranking method (e.g. Kenya's best-7-of-8 KCSE model), this is configured in **Settings → Academic Config → Ranking Strategy**. Subjects that count toward the rank are marked with ● on the PDF.

---

## 10. Finance

### Fee Structures
Set up fee structures in **Finance → Fee Structures → New Fee Structure** (admin/finance only):
- Term-based fees, scoped to all active students, specific classes, specific sections, or a hand-picked list of students
- Optional extras (transport, lunch, uniform) — each line item can be tagged with a fee type from your school's catalogue
- Click **Generate Invoices** on a saved structure to bulk-create invoices for every student in scope (already-invoiced students are skipped, so it's safe to run again)

### Fee Settings
Click **Fee Settings** on the Fee Structures tab to configure:
- **Fee Types** — the catalogue of line-item types (Tuition, Transport, Lunch, …) offered when building a fee structure or invoice
- **Sibling Discount Policies** — discount tiers by enrollment order (e.g. 2nd child 10% off, 3rd child 20% off). Only one policy can be active at a time; it's applied automatically the next time you generate invoices, ranking each family's children by how long they've been enrolled
- **Overdue Invoice Reminders** — the reminder schedule: a reminder N days before an invoice's due date, one on the due date itself, then recurring every N days for as long as it's unpaid. Turn the whole schedule off, or adjust the day counts, at any time — changes apply the next time the daily reminder check runs. Whether reminders go out by email, in-app, or both is set per-event in **Settings → Notifications** ("Fee Due Soon Reminder" and "Overdue Invoice Reminder")

### Invoices
- Invoices are generated automatically when a new term starts (if configured).
- For a charge that is not a school fee, use an extra invoice (see **Income**, below).

> **Two people editing the same class, stream or staff member (v5.325.0):** works as it does for students. Changes to different details are both kept. If you both change the same one, you see both values and choose **Use theirs** or **Keep mine**, then save again.
>
> **Two people on the same invoice (v5.324.0):** if someone else records a payment while you have the invoice open, yours is not recorded and you see the new balance first. Record it again only if it really is a second payment. An invoice is also not voided if a payment came in after you opened the list.
>
> **Payment Date:** the date you choose is the one saved; it cannot be in the future. Before v5.324.0 every payment was saved with the day it was entered.

### Part-time learners *(v5.322.0)*
Only for schools that turned on **Regular and part-time learners**. Set each learner's rate on their profile first.
1. Go to **Finance → Part-time**, choose the first and last day, and click **Show learners**.
2. Fill the quantities from **Planned days and hours** or from **What they attended**. Change any of them. Planned days include holidays, so lower the quantity where the school was closed. A per-month or per-term rate is blank unless the dates are whole calendar months.
   - **What they attended:** a learner with part-time sessions in those dates is counted from the teachers' session marks. **Present** and **Late** are billed (Late in full); **Absent** and a confirmed **Excused** are not. A learner with no sessions is counted from days marked Present or Late in the register, as before *(v5.341.0)*.
   - **To review:** sessions nobody has marked yet, and Excused marks not yet confirmed, are listed under the learner. Tick an Excused session and click **Confirm Excused** to confirm it is not billed. A session nobody marked is for its teacher to mark on their timetable (or someone who manages the timetable, from **Mark a day**); Finance can't mark it. A learner billed per hour, day or week shows **Can't bill yet** until nothing is left to review. One billed per month or term can be billed, and the list is shown for information.
3. Click **Create draft invoices**, then check and issue them in **Invoices**. Families see nothing until then. Automatic discounts are not applied.

A learner already billed for any of those days is shown and skipped. Void that invoice to bill the days again.

So that part-timers are not also charged the regular fees, choose **Who Pays → Regular only** when you create a fee structure.

### Recording Payments
1. Open a student's invoice.
2. Click **Record Payment**.
3. Enter amount, date, and payment method.
4. Click **Save** — the invoice status updates automatically (Paid / Partial / Overdue).

### Reversing or refunding a payment *(v5.329.0)*
In **Fees → Payments**, click **Reverse or refund**. You need the **Reverse or Refund Payments** permission.
- **Entered by mistake:** the whole payment is undone and the invoice owes it again.
- **Money was given back:** enter how much, when and how, and say whether the invoice still owes it. For a deposit handed back when a learner leaves, choose that it stays settled.

Nothing is deleted. Both entries stay in the list with the reason. The family is not notified, so tell them yourself.

A refund entered by mistake: click **Undo refund** on its row. If the invoice was paid again since, undo that payment first.

While **Income, Expenses and Accounts** is switched on, learners who paid school fees cannot be permanently deleted, because the school's balances would change. Mark them as transferred, graduated or inactive.

### M-Pesa payments with the wrong invoice number *(v5.329.0)*
**Fees → Payments → Unmatched M-Pesa** lists money the school received that is on no invoice. Click **Match** and choose the invoice. If one payment covers two children, match part, then match the rest. **Set aside** money that will never be matched, with a reason; you can bring it back.

### Income, Expenses, Budget, Accounts and Reports *(v5.329.0 to v5.332.0)*
An Admin switches these on from **Finance**, then ticks **Income**, **Expenses**, **Record Payments of Expenses**, **Budgets**, **Money Accounts & Transfers** and **Finance Reports** for the bursar in **Settings → Roles & Permissions**. The Finance menu then opens into Overview, Fees, Income, Expenses, Budget, Accounts, Reports and Settings.

**Income**
- **All income:** everything received, by date. Fee payments appear by themselves. Refundable deposits, and money collected before the school used Msingi, are shown but not counted as income.
- **Invoices:** for extra services such as hall hire. Choose or add the customer, add lines, then **Create invoice** or save a draft. Open it to print, record a payment, change or void it. One with money on it must be reversed or refunded before it can be voided.
- **Items** and **Customers:** saved so you do not retype them. For a new customer who is a parent, search by the parent's or child's name, phone or email, and pick them. Parents of learners who have left are not listed. One no longer needed is switched off, not deleted.
- **Other income:** money that needed no invoice, such as a donation.

An extra invoice can name a learner. It never shows on their fees, report card or parent portal.

**Expenses**
- **New expense:** who was paid, what for, and an amount for each category. If nobody has to approve it, say whether it is already paid. If not, it waits under **Bills to pay**.
- **Bills to pay:** open one to record a payment, in full or in part. Msingi records the payment; it does not send money.
- **Requests to buy:** requisitions approved in Inventory. **Record purchase** opens an expense already filled in: enter who is paid and the real price. **Not buying** takes one off the list, with a reason.
- **Suppliers:** saved with how they are paid, so you do not retype them.
- **Approvals:** what waits for you. Approve it, or send it back with a reason. The person who recorded it can change it and send it again.
- **Payroll:** totals for a month, never one person's pay. **Record as a bill** fills in PAYE, NSSF, SHIF and housing levy. Check the amounts against the official returns first.

A payment made by mistake is reversed with a reason. If a supplier gives money back, record it the same way.

**Who approves.** An Admin sets the steps in **Finance → Settings**, for example Finance for any amount, then Principal from 10,000. Nobody can approve an expense they recorded themselves.

**Salaries.** In **HR → Payroll**, mark one salary as paid, or **Mark all confirmed as paid**, and give the date, how, and which account. It then counts as money out. If that was a mistake, use **Mark as not paid**. A paid salary cannot be deleted.

**Accounts**
1. Add each bank, cash and M-Pesa account, with what was in it and the day to start counting.
2. Under **Where each kind of payment received goes**, choose the account for cash, M-Pesa and so on. A change applies from the day you choose.
3. Record a **transfer** when money moves between two accounts, such as banking cash. Msingi records it; it does not move money.

Spending comes off the account chosen when the payment is recorded. If no account is chosen, no balance changes, and Accounts shows how much that is.

**Uploading a statement.** Under **Accounts → Statements**, choose the account, then **Upload statement**. Use the CSV file from the bank or M-Pesa, or **Download template** and fill it in. Check the first lines Msingi shows, then keep the file as a draft. Nothing changes yet.

Then go through the lines:

- **Ready:** Msingi or a person has settled what it is. **Confirm all ready** does these together.
- **To check:** a likely answer. Confirm it if it is right, or choose **Change**.
- **To choose:** say what it is: already recorded, school fees, an extra invoice, other income, a bill, a new expense, or money moved between your accounts. Tick several alike, such as bank charges, and use **Say what they are**.
- **Leave out** is for lines that should not be added. Give the reason; you can bring them back.

If a line looks recorded already, Msingi says where. When the payment is in no account, first say under **Balances** where that kind of payment goes. Uploading the same file again adds nothing twice. To undo a confirmed line, reverse the payment or expense where it is listed, or choose **Undo match**. Families get the usual message for each fee payment you confirm.

You need the Accounts permission, and the permission for whatever you are adding.

**Bank matching.** Under **Accounts → Bank matching**, choose the account and the dates of the statement, and tick each line you can see on it. Type the balance on the statement to compare. If it differs from the ticked lines, look for something on the statement that is not in Msingi yet, such as bank charges. Ticking changes no amount.

**Budget**
1. **New budget:** for the whole school, or for one activity, department or project, such as Sports Day.
2. Choose the period: one month, a term, an academic year, or your own dates. Terms and years come from the dates in Settings. Then give an amount for each category. A whole-school budget can also have a line for salaries.
3. When recording an expense for an activity, choose it under **Activity, department or project**. A whole-school budget counts every expense in its dates by itself.
4. **Planned and spent** shows what is spent, approved but not paid, and left.

If an expense goes over, Msingi warns the person recording it and the person approving it. It never stops the expense. An expense counts on its bill date, not the day it was paid.

**Example: Sports Day, from budget to payment**
1. In **Budget**, make a budget named Sports Day, with an amount for each category.
2. For things to buy through a requisition: in **Inventory → Requisitions**, ask for them, with an estimated cost and Sports Day as the activity. The approver sees what is still free.
3. Once approved, it appears in **Finance → Expenses → Requests to buy**. Click **Record purchase** and enter the real price.
4. For anything else, such as transport or a referee, use **New expense** and choose Sports Day.
5. **Budget → Planned and spent** shows the total. An estimate is not counted as spent. Issuing things already in the store is not counted again, because they counted when they were bought.

A requisition can be approved only after an **Approval Chain** is set in Inventory, and an approver needs **View Inventory & Categories** to see it. The purchase then follows the approval steps for expenses, if there are any.

**Categories and items, without typing them twice**
- Kinds of expense and income are the school's own list, in **Finance → Settings**. Budget uses the same kinds of expense.
- Inventory has its own categories, in **Inventory → Categories**. In **Finance → Settings → Inventory categories**, choose which kind of expense each is bought under, or add it as a new kind.
- Under **Income → Items**, find something the school keeps in stock and pick it. Invoicing it does not take it out of stock.
- When a requisition was for something new, **Receive Stock** can add it as a stock item. You only type a code.

**Reports:** Income and expenses, Who owes us, Who we owe, Who we paid, and Budget. Choose the dates, a school term or a year, then **Print** or **Download for Excel**. Whoever can open Reports sees totals from all of Finance, so tick it with care.

### Finance Dashboard
Shows:
- Total expected vs collected this term
- Collection rate percentage
- Top outstanding balances
- Recent payment activity

---

## 11. Communication

> **Messages are now stored in the cloud.** They persist across all devices and sessions — no data is lost when you clear your browser or log in from a different computer.

### Sending a Message
1. Navigate to **Communication → + Compose**.
2. Select recipients: an individual user, a role group (All Teachers, All Parents, etc.), or Everyone.
3. Write a subject and body.
4. Click **Send Message**.

The recipient will receive an **email notification** immediately with a preview of your message and a link to log in and reply.

### Sending a School Announcement
Admins and Deputy Principals see an additional **Announcement** button:
1. Click **Announcement**.
2. Choose your audience (Everyone / Teachers / Parents / Students / Staff).
3. Write the subject and message.
4. Click **Send Announcement**.

Every member of the selected audience receives a notification email. The announcement also appears in their in-app inbox.

### Inbox
Your inbox shows all messages sent:
- Directly to you
- To your role group (e.g. All Teachers)
- To Everyone in the school

Unread messages are highlighted. Click a message to open it — it is automatically marked as read.

### Replying
Open a message and scroll to the **Reply** box at the bottom. Type your reply and click **Send Reply**. The original sender receives an email notification.

### Notifications vs Messages
- **Notifications** (bell icon, top-right): automatic system alerts (attendance, behaviour, finance).
- **Messages** (Communication module): manually composed messages — permanently stored and accessible from any device.

### Parent Portal — Weekly Snapshot email link *(2026-11)*
The **Weekly Snapshot Ready** email's **View Snapshot** button opens your school's own Msingi address. If you are not signed in you will see your school's login page; after signing in you go straight to that child's Overview with **This Week's Snapshot** in view (tap **PDF** there to download it). If you are already signed in, the snapshot opens directly.

### Messages — Oversight *(2026-11)*
If your school has given you **Read All Messages (Oversight)**, the **Messages** page has an **Oversight** button. It lists conversations between families and staff and shows who is waiting for a reply. Open one to read it, and click **Remind to reply** to send the staff member a reminder (once per conversation in 12 hours). You can't reply, and opening a conversation is recorded and doesn't mark it as read.

While a school uses this, everyone sees a line on their Messages screen saying that authorised staff can read messages between families and staff.

### Parent Portal — Messaging the School
Parents and guardians can now send a message directly from the **Messages** page of their Parent Portal (also reachable via the **Message School** button on Overview):
1. Click **New Message**.
2. Choose **who** to message from the dropdown — your child's Class Teacher, any of their actual subject teachers, the Discipline Office, School Administration, or any other staff category your school has set up (e.g. a school nurse, if your school has tagged one in Staff Roles & Responsibilities).
3. Write a subject and message, then click **Send**.

You can only choose from staff categories that genuinely exist for your child — there is no way to message another parent through this feature. The staff member receives your message in their normal inbox, with an email notification, the same as any other message.

### Parent Portal — Who logged a behaviour entry, and replying to it *(2026-11)*
On **Behaviour & Rewards**, every entry (the Latest Reward, the Teacher Comment and each row of **Incident History**) now says who logged it and where, for example *Logged by Mr Otieno · Mathematics · Year 6*. Only the staff member's name is shown, never their email or phone number.

To ask about an entry, click **Reply to teacher** under it, write your question and click **Send**. The box tells you who it goes to: the teacher who logged the entry and your child's class (form) teacher, if that is a different person. Their answers appear in the same conversation under the entry; the button shows **Conversation (2) · 1 new** when there's something you haven't read, and the reply also arrives in your **Messages** and the bell, with an email if your school sends message emails. Each parent or guardian has their own conversation: a second guardian on the same child does not see yours.

If an entry has no teacher linked to it any more (for example, the teacher has left), the box says so; use **Messages** instead.

---

## 11b. eLearning — Online Sessions *(Standard plan)*

### Overview
The eLearning module lets teachers schedule online classes via their personal Zoom or Google Meet links. No sign-in to Zoom or Google is required from Msingi — each teacher simply saves their permanent meeting URL once in their profile, and the system uses it whenever a session is scheduled.

### Step 1 — Save your meeting link (teachers only)
1. Click your name or avatar → **Profile**.
2. Scroll to the **Online Meeting Links** section.
3. Paste your **Zoom PMI URL** (e.g. `https://zoom.us/j/123456789`) and optional passcode, and/or your **Google Meet URL**.
4. Click **Save Meeting Links**.

### Step 2 — Schedule a session
1. Go to **eLearning → Online Sessions → + Schedule Session**.
2. Choose your audience: **A class**, **An individual student**, or **A parent**.
3. Pick your platform (Zoom or Meet) — a green preview box confirms your saved link. The form opens on the platform you have a link for.
4. Set the title, date, time, duration, and optional agenda.
5. Click **Schedule** — the session is created and automatically added to the school calendar as an **Online Class** event.

### Viewing sessions
- **Upcoming** sessions are listed at the top with a countdown.
- **Past** sessions are shown below.
- Each card has a **Join** button (direct link) and the passcode if set.
- Cancel a future session with the × button — this also removes the calendar event.

### Missing link warning
If you have not yet saved a meeting link in your profile, a yellow banner appears on the sessions page with a direct link to your profile. You cannot schedule sessions until a link is saved. After you save it, come back to the sessions page: the banner clears on its own.

---

## 12. Events & Calendar

### Adding an Event
1. Navigate to **Events → + New Event**.
2. Set title, date, time, type (school-wide, class, staff only), and description.
3. Click **Save** — the event appears on the calendar.

Coming events also show on the dashboards of staff and teachers, and of the parents and students they are addressed to.

### Calendar Views
Switch between **Month**, **List** and **Birthdays** using the view toggle.

In the Month view each day shows two events. If there are more, click **+1 more** (or the day) to see everything on that day, then click an event to open it. Closing it brings you back to the list.

### Event Types
- **School-wide**: visible to all roles
- **Class event**: visible to students and parents in that class
- **Staff only**: visible to teachers and above
- **Online Class**: marks an event as an online meeting. Shows a **Join Meeting** button and optional passcode in the event detail view. Created automatically when a session is scheduled from the eLearning module.

### Online Class Events
When an event's category is **Online Class**, anyone viewing the event detail will see:
- A sky-blue **Join Meeting** button that opens the meeting link in a new tab.
- A **Passcode** line (if one was saved) so participants can copy it before joining.

### Birthday Indicators
The calendar automatically marks days that have student or staff birthdays with a 🎂 and the person's first name, or the number of birthdays when there are several.

- **Click the 🎂** to open the **Birthdays** view for that month, with each person's name, whether they are a student or staff, and the date.
- Today's birthdays are shown at the top.

---

## 13. Behaviour & Pastoral

The Behaviour module is the most comprehensive in Msingi. It runs a dual merit/demerit system aligned to the SAA Behaviour Points System v2.

### The Point System
- **Merits** (positive points): awarded for outstanding behaviour, achievement, leadership, etc.
- **Demerits** (negative points): logged for rule-breaking, misconduct, etc.
- Points contribute to the **House Cup** competition.
- Cumulative merit points unlock **Milestone badges**.
- Cumulative demerit points (per half-term) trigger **Intervention Stages**.

### Dashboard
The Behaviour dashboard shows:
- **Period filter pills** (Weekly / Monthly / Termly / All Time) — all panels update.
- **Stats cards**: merit points, demerit points, incident count, pending appeals.
- **House Cup** standings with point bars.
- **At-risk Students** (3+ demerit pts this half-term).
- **Top Merit Earners** leaderboard.
- **Stage Alerts**: students currently at a demerit intervention stage.
- **Persistent Patterns**: same behaviour logged ≥ 2 times in the selected period.

### Logging an Incident
Click **+ Log Incident** (teachers and above). The modal guides you through three steps:

**Step 1 — Incident Type**
Select **Merit ⭐** or **Demerit ⚠️**.

**Step 2 — Select Category**
Choose from the category grid. Each card shows the category icon, name, and the number of behaviours available for the type you selected in Step 1. Categories with no items for that type still appear but will show an empty list in Step 3.

**Step 3 — Select Behaviour**
- **Standard Matrix categories** — A list of specific behaviours for that category and type (merits or demerits only, never mixed) appears with a search box. Click a behaviour to select it. Its point value is locked and shown in the preview card.
- **Custom categories** — No item list; the fixed point value is displayed automatically.

**Before submitting:**
- If the selected behaviour is worth **5 or more points**, a detailed note is **required** before you can submit.
- Select the **student** and **date**.
- Add an optional note (for non-serious incidents).
- Click **Log Incident**.

> **Tip:** Changing the type (Step 1) or category (Step 2) resets the behaviour selection but preserves the student and date you have already chosen.

### Register Tab
Full incident table with filters:
- Period (same pills as dashboard)
- Type (Merit / Demerit / All)
- Status (Active / Under Appeal / Overturned / All)
- Class filter
- Text search (student name, category, note)

Overturned incidents are shown faded.

### Appeals Tab

**For Students**:
- View all your submitted appeals and their status.
- Submit an appeal against any active demerit: go to "Demerits Eligible to Appeal" → click **Appeal** → write your reason → **Submit Appeal**.

**For Parents**:
- See your child's pending appeals.
- Click **Add Note** to add supporting context that staff will see when reviewing.

**For Staff (Teacher / Deputy / Discipline)**:
- View all pending appeals.
- Click ✓ **Accept** to overturn the incident (incident → Overturned).
- Click ✗ **Reject** to uphold the incident (incident → Active).
- Click ↑ **Escalate** (deputy/discipline only) to refer to a panel.
- All actions require a resolution note.

### Milestones
Merit milestones are awarded automatically when a student's cumulative merit points cross a threshold:

| Milestone | Threshold |
|---|---|
| 🥉 Bronze Award | 25 pts |
| 🥈 Silver Award | 50 pts |
| 🥇 Gold Award | 100 pts |
| 🏅 Principal's Award | 200 pts |
| 🏆 Platinum Award (KS5 only) | 300 pts |

### Demerit Stages (Rolling Half-Term)
Stages reset per half-term. Thresholds are cumulative demerit points:

| Stage | Threshold | Responsibility |
|---|---|---|
| Stage 1 | 5 pts | Class Teacher — Pastoral check-in |
| Stage 2 | 10 pts | KS Coordinator — Behaviour record review |
| Stage 3 | 20 pts | Pastoral Lead — Support Plan + Parent meeting |
| Stage 4 | 35 pts | Deputy Principal — Formal referral |
| Stage 5 | 50 pts | Principal / Disciplinary Committee |

### PDF Report
Click **Report** in the page header to generate and print a full behaviour report for the current period. Includes: House Cup, Stage Alerts, Persistent Patterns, Student Summary, and Staff Activity.

### Subject and Parent Replies *(2026-11)*
**Subject / lesson.** When you award or log points (**Behaviour → Award Points**), the confirm step has a **Subject / lesson** picker listing the student's class subjects, your own first. If you teach only one subject in that class it is already selected. Parents see it next to your name ("Logged by Mr Otieno · Mathematics · Year 6"), so they know which homework or lesson the entry is about. Choose **No particular subject** for things like corridor behaviour. For older entries with no subject, the parent sees the subject only when the teacher who logged it teaches exactly one subject in that class.

**Parent replies.** Parents can reply on any entry for their own child. A reply goes to the teacher who logged it and to the child's form teacher (and assistant form teacher). It arrives in your **Messages** inbox and bell, with an email when the school's **New Message** email notification is on.
- **Behaviour → Parent Replies** lists every conversation you're part of, newest first; the tab shows how many are unread. Click one to read it and reply. Your answer goes to the parent and to the other staff on the conversation.
- On **Behaviour → Incidents**, an entry with replies shows "2 parent replies · 1 new"; click it to open the same conversation.
- You can only answer a conversation a parent started. To contact a parent first, use **Messages**.
- Leadership (admin, principal, deputy, HOD) and the Discipline Committee can open and answer any entry's conversations.

---

## 14. HR & Staff

### Staff List
Navigate to **HR & Staff**. View all teaching and non-teaching staff with their role, department, and employment status.

### Staff Profiles
Click a staff member to open their profile:
- Personal and contact details
- Employment type (full-time / part-time / contract)
- Subject assignments and homeroom class
- Emergency contact

### Adding Staff
In **HR & Staff → Staff**, click **Add Staff** to create the employee's HR profile. This is separate from a login account. If the employee needs to sign in, use **Create Login Account** from the profile, or **Activate Existing User** when the person already has a login but no HR record. See the [HR Guide](HR_GUIDE.md#2-staff-records) for the current linking workflow.

### My Growth and My Team *(v5.358.0)*
These appear in **HR & Staff** if your school has switched on Staff Performance & Development. Nothing here is scored.

- **My Growth:** add an achievement, suggest objectives, set development goals, read your check-ins and add your view. You see everything recorded about you here. Your line manager sees it too. HR can look only with a written reason.
- **Objectives:** one of you suggests, the other agrees. Changing an agreed objective needs agreeing again.
- **My Team** (line managers): open a person to recognise good work, agree objectives, promise support, and plan or write up a check-in. Support you promised stays at the top until you mark it as given.
- **My work in the school’s records** *(v5.359.0)*: what Msingi already holds about your work this term, such as topics covered or registers taken. It is not scored, and each record says what it does not show. You see it as the term goes; your line manager sees it after the term ends. If something is wrong, it is corrected where the record is kept.
- **Someone without a login:** go through the page together and record what they agreed in person.

### Deleting Staff *(v5.289.0)*
In **HR & Staff → Staff**, tick the staff and choose **Delete Selected**. (On the **Teachers** page, **Remove** does the same but keeps the record, marked inactive.)

- Their **login is switched off** and they are **signed out** everywhere. It moves to **Settings → Users → Removed users**, where it can be reactivated.
- The login is the one linked to the staff record, even if its email differs from the email on the record.
- Someone who is **also a parent** at the school keeps parent access only.
- A staff member who **still teaches a subject, has timetable lessons or is a form teacher is not deleted**. The result says what they still have. Hand those over first (**Timetable → Allocation → Change**, which can move their lessons too), then delete. This stops a class from quietly losing its teacher.
- Someone with role history or a line manager on record is **kept as inactive** instead of being deleted for good. A line manager can't be deleted until the people who report to them have another one *(v5.357.0)*.
- You can't delete your own record, and only an administrator can delete an administrator.
- Each deletion is recorded in the audit log (who, whom, when).

---

## 15. Reports & Analytics

### Available Reports
Navigate to **Reports**. Each is its own tab, loading live as soon as you open it — there's no separate "Generate" step:
- **Overview**: student gender/class breakdown
- **Attendance**: by class, by date range
- **Academic** *(2026-09)*: average score and pass rate per subject, filterable by class and subject, with a toggle to compare the current period against last term or the same term last year. What you see here depends on your role: school leadership sees the whole school; a teacher sees only their own assigned classes — labeled clearly at the top of the tab either way.
- **Behaviour**: incidents by type, house standings
- **Finance**: collection summary, outstanding balances, invoice status
- **Enrollment**: recent admissions, class sizes

Use the **CSV** export button on the current tab to download what you're looking at.

### Report Cards *(fully redesigned in v4.6)*
Student-level term reports are generated from **Report Cards → Generate & Publish**. Each card includes:
- Subject-by-subject breakdown (continuous assessment + exam scores + weighted final score)
- Grade, GPA points, and descriptor per subject
- ★ Best-in-class indicator per subject
- Class ranking (with notation if ranking uses a subject strategy, e.g. Best 7)
- Attendance summary (days present / absent / total / percentage)
- Class teacher remark and principal's comment
- Signature areas for class teacher and principal
- Footer with generation timestamp, version number, and batch ID

#### Report Card Versioning
Every published report card is **permanently stored as an immutable versioned snapshot**. If corrections are made and the card is republished:
- A new version is created (v1 → v2 → v3…)
- The old version is marked "Superseded" but **never deleted**
- Superseded PDFs show a diagonal watermark
- Administrators can view the full version history

#### Publish Batch Audit Trail
Administrators can view a log of every report card publish run: when it ran, who triggered it, how many students were processed, and whether it succeeded or failed. Navigate to **Reports → Report Cards → Publish History**.

#### Class Bulk PDF
Administrators can download a single merged PDF containing all students in a class — useful for printing the full batch. Navigate to **Reports → Report Cards → Download Class PDF**.

---

## 16. Settings

### Your Profile & Password

Every staff member — regardless of role — can access their own profile from the **avatar menu** in the top-right corner of any page. Click your avatar and select **My Profile**.

#### What you can update yourself

| Section | Fields |
|---|---|
| **Photo** | Upload a new photo (JPG/PNG/WebP, max 10 MB) or remove existing |
| **Password** | Enter your current password, then your new password twice |
| **Personal details** | Address, date of birth, qualifications, specialization |
| **Next of kin** | Name, phone number, relationship |

> **HR-managed fields** (department, contract type, employment status, national ID, NSSF/SHA/KRA pin) are controlled by your HR administrator and do not appear on this form.

#### Changing your password

1. Click your avatar → **My Profile**
2. Scroll to the **Security** card
3. Enter your current password, then the new password twice
4. Click **Save Password**

> Your new password must be at least 8 characters. After saving, a confirmation email is sent to your address.

#### If you don't have your current password

If you were given a temporary password that you haven't yet changed, just sign in with it — you will be prompted to set a permanent password immediately. If you have lost access entirely, contact your school administrator. They can generate a new temporary password for you from **Settings → Users** — no email delivery required.

---

> **Admin / Superadmin, or anyone given that section** — the settings below are managed by school administrators, who can hand individual sections to other staff (next paragraph).

### Giving someone part of Settings

Each Settings tab is its own row under **Settings → Roles & Permissions → Settings**, with View / Edit / Delete, for a role or for one person (**Per User**). Give only the rows a person needs; they see only those tabs, and the server refuses the rest.

| Row | Opens |
|---|---|
| **School** | School tab: profile, branding, regional & houses, academics & staff, portals, admissions & payments, email/SMTP; school sections; admission numbers |
| **Academic setup** | Changing grading and report settings and report-card templates (reading them stays open to staff who need it) |
| **Users & invites** | Users tab: invite, edit role, remove, reactivate, reset passwords; parent link codes |
| **Manage Roles & Permissions** | Roles & Permissions tab and custom roles. Only given deliberately; nobody can grant more than they hold themselves |
| **Modules** | Turning modules on and off |
| **Notifications** | Which alerts are sent, and how |
| **Smart reminders** | Smart Reminders tab |
| **Message templates** | Message Templates tab |
| **View System Info** | System tab |
| **View Audit Log** | Audit Log tab. Only given deliberately |

**Subscription** stays with admins (it's the school's contract), and everyone has **Account**. Roles that existed before these rows keep exactly the Settings access they had until you edit and save them.
#### What used to be "admin only" *(v5.279.0)*
Some actions used to depend on the role's **name** (Admin, HR, Principal and so on), so a custom role with every box ticked was still refused. They now follow these rows. Roles that had the action by name keep it, and any other role gets it by ticking the row. Rows marked *new* are checked strictly: only a tick on that row grants them, never general access to the module.

| Action | Row to tick |
|---|---|
| HR Staff tab and HR overview | HR → **Staff Tab & HR Overview** *(new)* |
| Mark payroll paid; edit or delete it once confirmed | HR → **Release Payroll** *(new)*: Edit to mark paid or edit, Delete to delete |
| See every staff member's documents | HR → **Manage Staff Documents**, with **Edit** (View alone shows only their own) |
| Open another staff member's payslip | HR → **View Payroll** |
| Add, edit, delete, archive academic years; move to a new year | Settings → **Academic setup** |
| School profile | Settings → **School** |
| Register the M-Pesa paybill | Finance → **Configure M-Pesa Integration** |
| Principal's remark on report cards and in report settings | Report Cards → **Write the Principal's Remark** *(new)* |
| Unlock published report-card comments | Report Cards → **Unlock Published Comments** *(new)* |
| Report Cards → Settings tab | Report Cards → **Configure Approval Workflow** or **Configure Publication Policy** |
| Create exams; move an exam to in progress or completed | Exams → **Exams: create and edit exams** |
| Cancel an exam | Exams → **Exams: cancel or delete exams** |
| Exams → Configuration and Kindergarten Templates tabs | Exams → **Configuration** and **Kindergarten Templates** |
| Export the behaviour incident log | Behaviour → **Export Incident Log** *(new)* |
| Behaviour → Categories tab | Behaviour → **Edit Records; Add and Edit Categories** (deleting one needs **Delete Records and Categories**) |
| Edit school houses | Settings → **School** |
| Growth Profile records, projects, recommendations, verification | Growth Profile → **Add / Edit / Delete Records**, **Projects**, **Recommendations**, **Verify** |
| Every teacher's lesson plans | Lesson Plan → **Manage All Lesson Plans** *(new)*: View to see them and the Lesson Plan Overview, Edit to change, Delete to delete. Before v5.298.0 this row had no effect. |
| Group analytics (all schools in your organisation) | Analytics → **Group Analytics** *(new)* |

**If you ticked "everything" for a role before v5.279.0,** open it again and tick the rows marked *new*: they didn't exist yet. Users then refresh the page.

**Still reserved:**
- **Superadmin:** backups, granting the Admin role, resetting another admin's password.
- **Admin:** choosing the attendance and behaviour officers, subscription, full data export, overriding the fee block on report cards.

**These stop everyone, including admins, because they protect records:**
- a subject not on the class curriculum;
- a learner not enrolled in the elective;
- marks locked by a published report card;
- an archived year.

### School Profile
Update school name, short name, code, type, address, contact details, timezone, currency, and active curriculum tracks.

### Academic Year & Terms
Configure academic year dates, term boundaries, and set the current active term.

### Academic Config *(new in v4.6)*
> **Admin / Superadmin only** — navigate to **Settings → Academic Config**

| Setting | What it controls |
|---|---|
| **Grading Schema** | Grade bands (e.g. A = 80–100), GPA points, descriptors, remarks |
| **Pass Mark** | Minimum passing score (default 40%) |
| **Assessment Weights** | How much each assessment type contributes to the final score (must sum to 100%) |
| **Ranking Method** | Standard (1,2,2,4) or Dense (1,2,2,3) |
| **Ranking Strategy** | All subjects / Best N subjects / Compulsory subjects only |
| **Report Template** | Which sections appear on the PDF (GPA, deviation, attendance, comments, rank) |
| **Signature Labels** | Customise "Class Teacher" and "Principal" signature line text |
| **Footer Note** | Text printed at the bottom of every report card |

> **Important**: changes to the grading schema or weights take effect on the **next publish run** only. Already-published report cards retain the config that was active when they were published — they are never retroactively recalculated.

### Importing past years' results *(new in v5.278.0)*
> **Admins, and roles with the Past Results row ticked** (Settings → Roles & Permissions → Exams).

Use this when your school moves onto Msingi with earlier years' results kept in Excel.

**Before you start**
1. Add each past year with its terms under **Settings → Academics**. Don't archive it until its results are in, because archiving locks the year's marks.
2. Make sure every student in the sheets is on the system. Import learners who have left with **Students → Import**, setting their status (graduated / transferred / withdrawn).
3. Classes and subjects must exist with the names (or codes) used in your sheets.

**Importing a sheet**
1. Go to **Exams & Assessment → Past Results**.
2. Choose the **academic year**, **term** and **assessment** (for example End-Term), and what the marks were **out of**.
3. Pick the **class**, or leave it blank if your file has a `class` column. **Download template** gives a sheet with that class's subjects as columns.
4. Save your Excel sheet as **CSV UTF-8**:
   - columns: `admissionNumber`, then one column per subject (its name or code);
   - optional columns: `name`, `class`, `stream`;
   - each cell: a score, or ABS / MIS / EXM / INC, or empty.
5. Click **Check file**. Nothing is saved yet. You see how many marks are new, already there or locked, and every row with a problem, with the reason.
6. Click **Import**. Each student's class for that year is saved too (shown on their profile under Grades → Class history).

If a mark is already there, it is kept unless you choose **Replace it**. Marks on a published report card are never changed. Every import appears under **Past imports** and can be **undone**.

To issue report cards for a past year, open **Report Cards**, pick that year and class, then generate and publish as usual.

- Publishing a past year's report cards does **not** notify parents. Only the current year does.
- To **correct** a past mark, import the corrected sheet again with **Replace it**. The Markbook may refuse past marks for subjects the class or student no longer takes.
- Past report cards use today's assessment types, weights and grade scale.

### Academic Year Close / Archive *(new in v4.6.1)*
> **Admin / Superadmin only** — this action is **irreversible** without direct database access.

Use **Archive Academic Year** at the end of a school year to permanently close all records for that year.

**What archiving does:**
| Action | Detail |
|---|---|
| Freezes all exams | Every exam not already `archived` or `cancelled` is set to `archived` — no more result entries |
| Locks report card snapshots | All published, current snapshots are flagged `yearArchived: true` — already distributed, but immutable |
| Prevents new grade entries | Any attempt to create or bulk-import grades for this year is rejected with an error message |
| Blocks exam results | Submitting results for any exam from this year is rejected, even if the exam was somehow unlocked |
| Writes audit entry | A full `ACADEMIC_YEAR_ARCHIVED` entry is recorded with cascade counts and the reason you provided |

**To archive a year:**
1. Go to **Settings → Academic Config**
2. Click **Archive Academic Year**
3. Select the academic year from the dropdown
4. Enter a reason (required — becomes part of the permanent audit record)
5. Click **Confirm Archive**

> Once an academic year is archived, grade and result entry for that year are permanently blocked server-side. To reopen a year requires direct database intervention by a platform operator.

### Branding *(Super Admin only)*

Personalise the look and feel of Msingi for your school.

**App Identity**
- **Logo** — upload PNG/SVG/JPG (max 2 MB). Displayed in the sidebar header. Transparent background recommended.
- **Favicon** — upload a square image (max 512 KB). Shown in browser tabs and bookmarks.
- **App Name** — rename "Msingi" to your school's system name. Appears in the sidebar and browser title bar.

**Theme Colors**
- Choose from 6 quick presets (Ocean Blue, Emerald, Violet, Rose, Amber, Cyan) or set custom colors.
- **Primary Accent** — buttons, links, badges, active sidebar item.
- **Sidebar Background** — the left navigation panel color.
- A live mini-preview updates as you adjust colors.
- Click **Save Branding** to apply. **Reset to Default** restores Msingi defaults.

**Login Page Animation**
- Choose a canvas background effect for the login screen: **None · Particles · Aurora · Water · Clouds · Fire**.
- Set an **Effect Color** to tint the animation.
- Click **Save Login Page** to persist.

**Login Page Content**
- Edit the welcome title and subtitle shown on the sign-in form.
- Edit the tagline and footer text shown on the left panel.
- Edit the titles and descriptions of the 4 feature highlight cards.

**Social Media Links**
- Add URLs for Facebook, X/Twitter, Instagram, LinkedIn, WhatsApp, and YouTube.
- Links appear as circular icon buttons on the login page left panel. Leave blank to hide.

### Role Permissions
Fine-grained control over what each role can see and do. Sub-module permissions available (e.g. allow Teachers to view Finance but not create invoices).

### Behaviour Settings
Sub-tabs:
- **Behaviour Matrix**: read-only browser of all 120 standard SAA BPS v2 items grouped by category, with type filter and search
- **Categories**: manage the categories used in the Log Incident modal. The 8 SAA BPS v2 groups are pre-seeded as defaults (labelled *SAA BPS v2 Default*). You can:
  - **Edit** any category to rename it or change its icon/colour
  - **Delete** any category (existing incidents are not affected)
  - **Add Custom Category** — creates a new category with a fixed point value (not linked to the standard matrix)
- **Merit Milestones**: view and adjust milestone thresholds and badges
- **Demerit Stages**: view and adjust stage thresholds and responsible staff
- **Houses**: manage house names, colours, and badges
- **Key Stages**: configure grade groupings
- **Detention Types**: define detention sessions (name, day, time, location)

---

## 17. Role Reference

| Role | Key Access |
|---|---|
| **Superadmin** | Full access to everything including system settings and all data |
| **Admin** | All modules; cannot access raw system configuration |
| **Deputy Principal** | Behaviour (full + appeals escalation), Students, Attendance, HR view |
| **Discipline Committee** | Behaviour (full + appeals escalation), Students view |
| **Section Head** | All students in their section; behaviour logging; attendance |
| **Teacher** | Own classes: attendance, academics, behaviour logging, communication |
| **Finance** | Finance module (full); read-only Students and Reports |
| **Parent** | Own children only: dashboard summary, attendance, academics, behaviour, communication |
| **Student** | Own record only: dashboard, behaviour history + appeals, timetable, exams |

### What Students Can Do
- View their own merit/demerit history
- See their current stage and milestone progress
- Submit appeals against active demerits
- Track appeal status and staff resolution
- View today's timetable with lesson timings (e.g. 8:00–9:00 Mathematics)
- **Join online lessons** directly from the student dashboard when Emergency Online Learning Mode is active — each lesson shows a Join button with the teacher's Zoom or Meet link, plus the passcode if one is set

### What Parents Can Do
- View their children's attendance, grades, and behaviour
- Add notes to pending appeals for their children
- See who logged each behaviour entry and in which subject, and reply to that teacher and the form teacher on the entry itself
- Receive automated notifications (absences, milestones, demerit stages, invoices)
- Send messages via the Communication module
