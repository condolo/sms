# Msingi — School Administrator Guide

> **Audience:** The Super Admin or IT Administrator for a school registered on Msingi. This guide covers first-time setup, managing your school's data, staff roles, and day-to-day administration.

---

## Table of Contents

1. [First Login & Portal Access](#1-first-login--portal-access)
2. [Initial Setup Checklist](#2-initial-setup-checklist)
3. [Managing Academic Years & Terms](#3-managing-academic-years--terms)
4. [Sections & Classes](#4-sections--classes)
5. [Subjects & Curriculum](#5-subjects--curriculum)
6. [Staff Management & Roles](#6-staff-management--roles)
7. [Student Enrollment](#7-student-enrollment)
8. [Role Permissions](#8-role-permissions)
9. [Your Subscription Plan](#9-your-subscription-plan)
10. [Branding & School Profile](#10-branding--school-profile)
11. [eLearning Settings — Emergency Online Learning Mode](#11-elearning-settings--emergency-online-learning-mode)
12. [Custom Email Sending (SMTP)](#12-custom-email-sending-smtp)
13. [Data Export & Backup](#13-data-export--backup)
14. [Demo School (Msingi)](#14-demo-school-msingi)
15. [Report Cycles — Mid-Term and End-of-Term](#15-report-cycles--mid-term-and-end-of-term)
16. [Kindergarten / Competency-Band Report Cards](#16-kindergarten--competency-band-report-cards)
17. [Getting Help](#17-getting-help)

---

## 1. First Login & Portal Access

After completing the onboarding wizard, you will receive a confirmation screen with a **"Go to My Portal"** button. Click it — your session is saved automatically.

If you return later:

1. Go to `https://yourschool.msingi.io` (or your custom URL if on Enterprise)
2. Enter your admin email and password
3. You can also click **"Remember me"** to stay signed in

### Quick Demo Access (for testing)

Visit **[demo.msingi.io](https://demo.msingi.io)** to explore the system using the built-in demo environment with realistic data. One-click role cards let you sign in as any user type without entering credentials — see [Section 14](#14-demo-school-msingi) for details.

---

## 2. Initial Setup Checklist

After your school is created, complete these steps before inviting staff:

- [ ] **Update school profile** — Settings → School Profile (logo, motto, address, phone, website)
- [ ] **Verify academic year** — Settings → School Profile → Academic Years (a default year is pre-created as Active; edit its term dates to match your school calendar)
- [ ] **Confirm/edit sections** — Settings → Sections (KG, Primary, Secondary, A-Level are pre-created — edit to match your school)
- [ ] **Add classes** — Classes module → Add your year groups / form levels
- [ ] **Add subjects** — Subjects module → Add your curriculum subjects
- [ ] **Add staff** — HR → Staff → Add Staff, then Create Login Account (see §6) — or Settings → Users → Invite User for a bare login with no HR profile
- [ ] **Assign roles** — Assign each staff member an appropriate role
- [ ] **Enroll students** — Students module → Enroll or import via Admissions

---

## 3. Managing Academic Years & Terms

Go to **Settings → School Profile**, scroll to the **Academic Years** panel.

### How the year lifecycle works

Every academic year has one of three statuses:

| Status | What it means |
|---|---|
| **Draft** | Created, not yet activated. Term dates can be edited freely. Can be deleted. |
| **Active** | The current running year. Term dates can still be adjusted. Cannot be deleted. |
| **Locked** | Archived. Grades, exams, and report cards are permanently frozen. No edits allowed. |

Only **one year can be active at a time**. All past years become locked when you transition to a new one.

### Creating a new draft year

1. Go to **Settings → School Profile → Academic Years**
2. Click **New year**
3. Enter the year name (e.g. `2026-2027`), start date, end date, and number of terms
4. Click **Create draft year**

The year appears in the list with a **Draft** badge. You can edit its term dates before activating it.

### Editing term dates

1. Click the **pencil icon** on any non-locked year
2. Enter start and end dates for each term
3. Click **Save term dates**

> ⚠️ Locked years are read-only — the pencil icon does not appear.

### Starting a new academic year (transition)

When you are ready to end the current year and begin the next:

1. Make sure you have created a **draft** year for the incoming period and set its term dates
2. Click **Start this academic year** on the draft year
3. Review the confirmation dialog — it shows exactly what will be locked and what will be activated
4. Enter a reason (optional) and click **Lock current & activate new year**

**What happens automatically:**
- The active year is permanently locked
- All exams for the old year are frozen
- All published report cards for the old year are marked year-archived
- Grade entries for the old year are blocked
- The new year becomes active and its term dates are synced school-wide
- A full audit log entry is written

> ⚠️ **This action is irreversible.** Once a year is locked, it cannot be unlocked. Ensure all grades, report cards, and exam results for the old year are final before transitioning.

### What happens if I need to correct data in a locked year?

Contact your Msingi platform administrator. Corrections to locked-year data require a platform-level operation and are subject to audit review.

---

## 4. Sections & Classes

### Sections

Sections group classes by school division (e.g. KG, Primary, Secondary). Go to **Settings → Sections**.

Default sections created at registration:

| Code | Name | Typical levels |
|---|---|---|
| KG | Kindergarten | PP1, PP2, Reception |
| PRI | Primary | Grade 1–8 / Year 1–6 |
| SEC | Secondary | Form 1–4 / Year 7–11 |
| AL | A-Level | Form 5–6 / Year 12–13 |

Edit, rename, or delete sections to match your school structure.

### Classes

Go to **Classes** module → **Add Class**.

Each class needs:
- **Name** (e.g. `Grade 5A`, `Form 3B`)
- **Section** (link to a section above)
- **Level** (numeric, used for sorting — e.g. Grade 5 = 5)
- **Homeroom Teacher** (optional at creation, assign later)
- **Capacity** (max students)

### One class with streams, or a class per stream *(2026-12)*

Streams of one class share its subjects and, in kindergarten, its indicators. If each group needs its own indicators (e.g. KG Emerald, KG Ruby and KG Pearl), make each one a class in the same section.

If the streams already have children and marks, do not move the children by hand. Open the class and use **Move to its own class** on the stream: it takes this year's registers, marks, comments, indicators and report cards with the children, shows what will move first, and can be undone. Do it after school hours, and before publishing if report cards should show the new class name. Steps: [User Guide](USER_GUIDE.md), "Moving a Stream to Its Own Class".

---

## 5. Subjects & Curriculum

Go to **Subjects** module → **Add Subject**.

Each subject needs:
- **Name** and **Code** (e.g. `Mathematics`, `MATH`)
- **Type**: Core / Elective / Co-curricular
- **Curriculum** (Cambridge / IB / National / Custom)
- **Applicable sections** (which school divisions offer this subject)

Subjects are then added to each class in **Subjects → Curriculum**. Students can be enrolled only in subjects their class offers. If a student changes class and keeps a subject the new class does not offer, Msingi asks what to do, and lists it under **Subjects → Warnings** until you decide.

---

## 6. Staff Management & Roles

### Configuring Staff Roles & Responsibilities

The **Roles & Responsibilities** section in the Add/Edit Staff form is fully customisable per school. By default it includes: Head of Department, Class Teacher / Form Tutor, Timetabler, Exam Officer, Deputy Head, and Head of School.

To customise for your school's structure:

1. Go to **Settings → School** and scroll to **Staff Roles & Responsibilities**
2. Click **Add Role** to enter a new responsibility (e.g. *KS3 Academic Coordinator*, *Pastoral Lead*, *Boarding Supervisor*)
3. Click the **×** next to any role to remove it
4. Changes take effect immediately in the Add/Edit Staff form — no page refresh needed

> **A responsibility name can't duplicate a real account role.** Names like "Principal" or "Section Head" are rejected outright (400, with an explanation) if entered here — those are real roles granted through **Settings → Roles & Permissions**, and a Roles & Responsibilities tag must never be able to be mistaken for one, since it carries no access of its own. Pick a more specific variant instead — e.g. *Deputy Head Primary* rather than *Deputy Principal*, or *Acting Section Head* rather than *Section Head*.

> **Existing assignments are preserved.** If a staff member already has a role assigned (e.g. `hod`) and you remove it from the list, the value remains on their record — it just no longer appears as a selectable option.

> **Staff Type vs Roles & Responsibilities** — Staff Type (Teacher, Administrator, Librarian, etc.) is the HR/payroll employment category and is a single value per person. Roles & Responsibilities are functional duties — a person can hold several at once (e.g. a teacher who is also HOD and Form Tutor).

### Adding a staff member — two things, not one

A staff member has two separate records: an **HR profile** (department, staff type, qualifications, national ID, next of kin — everything HR tracks) and a **login account** (what lets them actually sign in). Creating one doesn't automatically create the other. Two ways to add someone, depending on which you need:

**The full way — via HR (recommended for anyone who's actual staff):**
1. Go to **HR → Staff → Add Staff** and fill in their personal/employment details. This creates their HR profile — they now appear in the staff directory, but **cannot sign in yet**.
2. Open their profile — it shows an amber **"No login account"** notice with a **Create Login Account** button. Click it, confirm their email and role, and send.
3. Msingi generates a secure password and emails it to them automatically. They can log in immediately.

**The quick way — via Settings (a bare login, no HR profile):**
1. Go to **Settings → Users → Invite User**
2. Enter full name (optional), email address, and assign a role
3. Click **Send Invite** — same automatic secure-password email as above
4. The staff member can log in immediately, but has **no HR profile** — nothing shows up under HR → Staff for them. Use this only for accounts that genuinely don't need HR tracking; if you invite someone this way whose email already has an HR profile, Msingi blocks it and tells you to use Create Login Account from their profile instead, so the two records don't end up disconnected.

**The other way round — someone already has a login but no HR profile:** this happens most often to a school's very first account, or anyone promoted to superadmin before HR existed for them. Go to **HR → Staff → Activate Existing User**, pick them from the list (search by name or email), and it opens the Add Staff form pre-filled with their name and email — the email is locked, since that's what links the new HR profile back to their EXISTING login rather than creating a second, disconnected one. Fill in the rest of their employment details and save; no new login is created and no email is sent, since they can already sign in.

> **If the email doesn't arrive** — use the Set Password flow below to generate or type a new password you can share directly.

### Setting a user's password (admin only)

If a staff member never received their welcome email, has forgotten their password, or you need to set a specific password for them:

1. Go to **Settings → Users**
2. Hover over the user's row — a **key icon** (🔑) appears on the right
3. Click the key icon to open the **Set Password** dialog
4. **Optional**: type a specific password in the field, or leave it blank to auto-generate a strong random one
5. Click **Set Password**
6. The dialog shows the new password — copy it and share it securely (phone, WhatsApp, in person)
7. A copy is also emailed to the user automatically; the dialog tells you whether the email was delivered

> **The password is shown once.** Copy it before closing the dialog.

> **No forced change**: the user can log in immediately with this password. They are not required to change it on first login — it is a fully usable password. The platform's 90-day rotation policy applies to everyone: all users are prompted to update their password after 90 days regardless of how it was set.

> **Note:** A regular admin cannot set the password of another admin or superadmin. Only a superadmin can do this.

### Available roles

| Role | Access level |
|---|---|
| **Super Admin** | Everything — full platform control for your school |
| **Admin (Principal)** | Full school access, all modules |
| **Deputy Principal** | Most modules including behaviour and reports |
| **Section Head** | Students, classes, and reports for their section |
| **Teacher** | Their classes, attendance, gradebook, timetable |
| **Exams Officer** | Exams and gradebook management |
| **Admissions Officer** | Admissions module |
| **Finance** | Finance module only |
| **HR** | HR & Payroll module only |
| **Timetabler** | Timetable builder only — including working days and timetable rules, teacher availability, locking lessons, the Lessons to place checklist and generating a timetable automatically (see the [Timetabler Guide](TIMETABLER_GUIDE.md)). To let another role generate, tick both **Manage Whole-School Timetable (Admin Console)** and **Generate Timetable (automatic)** under Settings → Roles & Permissions → Timetable |
| **Discipline Committee** | Behaviour & Pastoral module |
| **Parent** | Read-only: their children's data, events, messaging |
| **Student** | Read-only: own profile, events, timetable |

Dedicated, role-specific guides exist for the four specialist roles above — hand the relevant one to whoever holds that role instead of this general guide: [Finance Guide](FINANCE_GUIDE.md), [HR Guide](HR_GUIDE.md), [Exams Officer Guide](EXAMS_OFFICER_GUIDE.md), [Timetabler Guide](TIMETABLER_GUIDE.md). For the full admissions-to-enrollment workflow (not just the summary in §7 below), see the [Admissions Guide](ADMISSIONS_GUIDE.md).

### Assigning multiple roles

A user can have more than one role (e.g. a teacher who is also section head). In Settings → Users, click the user and add additional roles. Permissions are the **union** of all assigned roles.

### What staff can edit themselves

Every staff member has access to their own **Profile page** (click their avatar in the top-right corner → **My Profile**). From there they can:

- Upload or remove their profile photo
- Change their password (current password required)
- Update their personal details: address, date of birth, qualifications, specialization, next of kin

HR-managed fields (department, contract type, employment status, national ID, NSSF/SHA/KRA numbers) can only be changed by the HR team — they are not visible on the self-edit form.

---

## 7. Student Enrollment

### Individual enrollment

1. Go to **Students → Enroll Student** (or the button on the Dashboard)
2. Fill in personal details, date of birth, gender
3. Select class
4. Add parent/guardian contact
5. **Admission Number** *(2026-09)* — leave blank to auto-generate the next number in your school's sequence, or type one in if this student already has one (a physical register, a previous system). Only fill this in when they already have a real number — typing one in doesn't reserve it for later, and a number already in use by another student is rejected right away rather than silently duplicated.
6. Save — student is immediately active

### Via Admissions

For a formal application workflow, **Admissions → New Application** tracks a child through nine pipeline stages: Enquiry → Application → Assessment → Interview → Offer → Acceptance → Enrolled (Withdrawn/Rejected close the pipeline at any point). **Full Names** are always required. By default, so are **Gender, Date of Birth**, and **at least one parent** (Mother or Father — see below) — but each of those four is a toggle your school controls (see below), not a fixed rule. Optional either way: House selection, Allergies, Emergency Contact, ID/Passport numbers for either parent, previous school.

**Mother and Father are entered separately**, each with their own name, email, phone, and ID/Passport number — not a single combined "parent" field. **By default, email is required for any parent you name** (phone is optional) — this is what lets that parent get their own portal login later (see Student portal accounts, below); a parent entered with a name but no email will be rejected at save time, unless your school has relaxed this. Pick which parent is the **Primary Contact** — that one drives the "Registration Date"/"Start Date" style school communications; it doesn't limit which parent can later get a portal account.

> **Choosing what's required.** Go to **Settings → School Profile → Admission Requirements** to turn Gender, Date of Birth, "at least one parent," and "named parent's email" on or off independently for your school. Every toggle defaults to on (the behaviour above), and whatever you choose applies the same way here, on the bulk-import CSV below, and at the enroll step — one setting, everywhere, not something you'd need to configure three times.

**Enrolling an applicant.** Once an application reaches **Acceptance**, its detail panel shows an **Enroll Student** button — a deliberate, explicit click, not an automatic effect of changing the stage dropdown, because it creates a real, permanent Student record. Enrolling:
- Assigns the student's **permanent admission number** at that exact moment — admission numbers are never assigned earlier, on the application itself.
- Carries every field across automatically: names, DOB, gender, class/stream/house, Mother/Father details, Allergies and Emergency Contact (filed under the student's Medical tab).
- Is safe to click twice — enrolling an already-enrolled application returns the same student record rather than creating a duplicate.
- Is blocked with a clear error if the application is missing Date of Birth or Gender (only possible on an application started before your school's Msingi setup) — update the application first, then enroll.

The application and the resulting student record stay linked, so you can always trace an enrolled student back to their original application.

### Bulk import (CSV)

Available from **Students → Import**. Upload a CSV of up to 500 students per batch — the system validates every row first and, right there in the same panel once it finishes, reports how many were created, how many rows matched a student who already exists (by admission number — left unchanged, not updated, not an error), and the exact reason for any row that was genuinely rejected. Rows that don't supply their own admission number are auto-assigned the next free number in your school's sequence — checked against every existing student first, so it can't collide even if some of your other students were imported with their own real-world numbers out of sequence.

The template mirrors the Admissions form field-for-field, including the same **Admission Requirements** settings (Settings → School Profile) — by default, Date of Birth and Gender are required on every row, and the same Mother/Father-with-mandatory-email rule applies (or use the older combined `parentName`+phone/email columns instead, if that's what your existing records use — either is accepted, but at least one must be filled in unless your school has turned that requirement off). House, Allergies, and Emergency Contact columns are optional and land in the same places as on the Admissions form. Opening fee columns are optional and only needed when migrating student balances from another system — download the template from the Import screen for the full column list with example rows.

**Part-time learners in the import** *(v5.343.0)*. Schools with **Regular and part-time learners** switched on (Settings → School Profile) can fill five optional columns:
- `learnerType`: `regular` or `part_time`. Blank means regular.
- `learningMode`: `centre`, `virtual` or `homeschool`.
- `partTimeDays`: the days and hours they come, separated by `;`, for example `Mon 16:00-18:00; Sat 09:00-12:00`. Use 24-hour times; two times on one day are fine.
- `partTimeRate` and `partTimeRateBasis` (`hour`, `day`, `week`, `month` or `term`): what the learner pays.

Only someone with Finance access (Create or Edit) can import a rate. For anyone else, a row with a rate is refused, and the reason is shown. Rates are kept apart from the student record, as when set on the profile, and each one is recorded in the audit log. If the switch is off, these columns are ignored, and the import says so once.

### Finding and resolving duplicate students *(2026-09)*

If two student records ever end up sharing the same admission number — most often from data brought in before this platform started checking for it — a **Duplicates** button appears in the toolbar on the Students page (admins only), showing how many groups need attention. Opening it shows every group side by side: name, class, gender, house, status, parent contact, how many invoices/payments are attached to each, and when each was added. One record in each group is marked **Suggested** — whichever has more invoices/payments attached (the one actually in use), or whichever was added first if neither has any — but that's only a suggestion; review each group before removing anything.

Every group opens pre-checked and pre-selected on its suggested record, so a school with many duplicates doesn't mean reviewing them one at a time — uncheck any group you're not ready to resolve yet, or click a different student card in a group to keep that one instead (its **Keeping** badge moves with your click). Use **Select all** / **Deselect all** to work through the whole list quickly. One **Remove Duplicates** bar at the bottom shows the running total ("3 groups, 5 records") and asks for a single confirmation before resolving every selected group in one go.

**What actually happens on confirm:** the removed record's attendance, exam results, behaviour history, invoices, payments, and everything else tied to it are moved onto the kept record first — nothing is left behind and nothing real is thrown away — and only then is the now-empty duplicate record itself permanently deleted. This cannot be undone, so take a moment on each group to check which record actually has the right class, house, and parent contact before confirming — the more complete one isn't always the one the system suggests. One thing worth knowing: if both records already had their own entry for the same thing (say, two separate invoices for the same term), the kept record ends up with both after merging — a quick look in Finance afterward catches this.

### Editing a student's details, including admission number *(2026-09)*

Open **Students → [student] → Edit** to correct any field, including the **Admission Number** itself — useful for fixing a typo, or reconciling a record with the number the student actually has on their physical file. Changing it is checked the same way a new one is at enrollment: a number already in use by another student is rejected with a clear error rather than silently creating the kind of duplicate the Duplicates tool above exists to clean up.

### Student portal accounts

Each student can have a **student login** (signs in with their admission number) and, once a parent's email is on file, a **parent login** — created individually from that student's profile (**Students → [student] → Portal** tab) or in bulk:

1. From the **Students** list, select the students who need portal access (checkbox column).
2. Click **Grant Portal Access**. Any number of students works in one click — the system batches large selections automatically.
3. A CSV of one-time login credentials (name, admission number, temporary password) downloads automatically. **Save this file before closing the result banner** — passwords are never stored in readable form and cannot be recovered afterward. Print it, or share each row individually with the relevant student/parent.
4. Every account requires a password change on first login, so a slip changing hands after the student has already logged in poses no risk.
5. If a student loses their credentials before ever logging in, reset just that one account from their Profile → Portal tab rather than re-running the bulk action.

**Onboarding a whole school at once** *(2026-09)*: instead of selecting students one by one, click **Activate All Portals** (top toolbar) to create an account for every active student who doesn't already have one — useful right after importing a full student list. It works exactly like the selection-based flow above (same random one-time password per student, same forced change on first login, same automatic credentials CSV) — an account that's already active is never touched or reset, whichever way you grant access. If your organisation has more than one school sharing one login, this covers whichever school is currently selected — switch schools and run it again for the other one.

**Mother and Father can each have their own independent login (2026-09).** If both a Mother's and a Father's name+email are on the student's record, the Profile → Portal tab shows two independent account cards — **Mother's Portal Account** and **Father's Portal Account** — created and reset separately. Neither parent needs to share a password with the other to see the child's information. A record that only ever had one combined parent contact (no Mother/Father split) still shows the single, original **Parent Portal Account** card — nothing changes for those.

Siblings share one parent account automatically, per parent: put the same parent's email on each sibling's profile, then create that parent's account from each sibling's Portal tab in turn — the second and later clicks link that child to the parent's existing account (and reset its password) instead of creating a duplicate. This works independently for Mother and Father — e.g. Mother's account can cover all her children while Father's covers only his, if that's how a family is actually set up. The parent must log out and back in to see a newly linked child.

### Deactivating a student

**Students → [student] → Portal → Deactivate Student.** Marks the student withdrawn/graduated/transferred; all academic records are preserved and the student is excluded from the next billing snapshot. A deactivated student can be restored at any time from the same tab (**Reactivate**), which restores active status and portal access.

---

## 8. Role Permissions

Go to **Settings → Roles & Permissions**.

Each role has a permission matrix — you can customise what each role can **View**, **Create**, **Edit**, and **Delete** within each module.

> **Super Admin** always has full access and cannot be restricted.

#### Exams: one row for each tab *(v5.354.0)*

Everything on the Exams page is under **Exams**, in the order of its tabs. Each row shows only the boxes that do something.

| Row | V | E | D |
|---|---|---|---|
| Exams | see the list | create and edit | cancel or delete |
| Markbook | see marks | enter and edit marks | delete marks |
| Mark List | own classes; whole school; download (three rows) | | |
| Review | | approve, return, lock and unlock marks | |
| Reminders | see deadlines | send reminders to teachers | |
| Kindergarten Templates | | create, edit, delete | |
| Past Results | | import earlier results | |
| Configuration | | assessment types, weights, grade scales, schedule, locking | |

- **A usual teacher** has: see exams, see marks, enter and edit marks, Mark List for their own classes, and see reminders. Leave **Configuration**, **Review**, **Past Results** and **cancel or delete exams** off unless that person runs exams.
- Turning Configuration off does not affect the Markbook: teachers still see the assessment names and weights.
- Your earlier ticks still apply. The new rows (Mark List, Reminders, Kindergarten Templates, Past Results) start as whatever decided them before, until you save.
- **Check roles you created from "Teacher"**, such as driver, chef or security: they began with a teacher's ticks.

#### Every module works the same way *(v5.355.0)*

- **Each action needs its own row.** Delete ticked on "View Classes" does nothing; tick "Delete Class".
- Each row shows only the boxes that do something: V to see, E to add or change, D to delete.
- **Check these for teachers:** Delete Lesson Plan, Delete Own Messages and Saved Groups, Edit, Grade and Delete Assignments.
- Correcting a register is part of **Mark and Correct Attendance**. Changing the timetable or who teaches what needs **Manage Whole-School Timetable**.
- Assigning a student to a stream changes the student's record, so it needs **Edit Student**.

### Customising permissions

1. Select a role from the list
2. Toggle permissions per module
3. Save — takes effect immediately (no logout required)

### What people see *(2026-12)*

A person sees only what their role is ticked for: the menu, tabs, buttons, links and Dashboard cards. Every row counts by itself.

- A module appears when its main **View** row (or another row with a page of its own) is ticked. Ticking only Export or Delete does not show the module.
- **Reports** tabs also need the module their figures come from. The Finance report needs Finance.
- **Staff Tab & HR Overview** does not include payroll. Tick **View Payroll** for that.
- The Behaviour Officer and the Attendance Conflict Resolver see their module without a tick.
- If someone says a button has gone, open their role and tick the row for it.

### Staff Performance & Development *(v5.357.0)*

Off until an Admin switches it on in **Settings → Modules**. It adds **HR → Line managers**: who each person reports to, job descriptions, and a history of role, department and contract changes from that day on. *(v5.358.0)* Everyone with a staff record also gets **My Growth**, and line managers get **My Team**. Nothing is scored. Reviews come later.

A good order: switch it on, complete staff types, choose line managers, then publish role expectations in **HR → People & Growth**.

**Records by role** *(v5.359.0)*: in Role expectations, tick the records that fit each role. Then open **People & Growth → Records** and choose the day from which each one can be relied on. Choose a day when staff were already keeping that record properly: nothing before it is counted, and a record with no day is never shown. Link each Transport driver to their staff record on the same page. This uses the **Role Expectations** row.

The parts below are for an Admin only, until you tick them for a role under **Staff Performance & Development**. Full HR rights do not include them.

| Row | V | E |
|---|---|---|
| Line Managers, Job Descriptions & Role History | see | change |
| Role Expectations | see drafts and published sets | write, publish, withdraw |
| People & Growth | progress by group; open one record with a reason | - |
| Recognition | see all | recognise any colleague |

Switching it off hides it and keeps what was recorded.

### Renaming a role *(2026-09)*

Hover a role in the list and click the pencil icon — this works for both custom roles and Msingi's own built-in roles (Teacher, Finance, Deputy Principal, etc.). Renaming only changes the **name shown throughout the app**; it never changes what that role can access, and staff already assigned to it keep their access unaffected. A built-in role's rename can be reset back to its default name from the same dialog. A custom role can also be deleted entirely (trash icon); a built-in role can only be **hidden** from the invite form (eye icon) — existing staff already on it keep their access, and it can be restored at any time.

### Who can move a stream to its own class *(2026-12)*

Admins can always do it. To let one other person do it, choose **Per User**, pick the person, and tick **Edit** on **Classes → Move a Stream to Its Own Class**, then **Save Permissions**. It is off for every other role, and the right to edit classes does not include it.

### Who can take attendance for which classes *(2026-11)*

Ticking **Attendance → Mark Attendance** lets a role *use* Attendance, but on its own it does not decide **which classes** they see. By default a person sees only:
- classes and streams they have a **Teaching Assignment** for, and
- streams where they are the **Form Teacher** or **Assistant Form Teacher** (Classes → class → stream).

Admin, Principal and Deputy Principal always see every class. To let any other role or person mark **every** class (for example a Senior Teacher who covers registers), tick **Attendance → All Classes (not just assigned)**: View lets them see every class's register, Edit lets them mark it too. It is off by default for every role. The timetable does not need to be set up for any of this.

### Co-teaching, streams taught together, and option subjects on timetables *(2026-11)*

- **Two teachers in the same lessons.** Give each teacher their own teaching assignment, then link them under Teachers → Assignments → **Teach together** (people icon). Each keeps the same access as before: attendance, Markbook and lesson plans follow their own assignment. On the timetable, both are named on every lesson and both are checked for clashes.
- **Streams taught together** (e.g. 7i + 7ii PE) are linked the same way. Each stream keeps its own register.
- **Option subjects** appear on a student's (and their parents') timetable only if the student is enrolled in that option under Students → Subjects. Enrol students in their options so their timetables are complete, and so the automatic timetable can run options side by side.
- Full steps: [Timetabler Guide](TIMETABLER_GUIDE.md) §16.
- **Students' free lessons** *(2027-01)*: to keep students busy, turn on **Most free lessons a student has in a day** in Timetable → Days & rules (off by default). **Timetable → Student days** lists who has too many and why. Free periods then show to students and parents as Private study.

### Parent replies on behaviour entries — who receives them *(2026-11)*

Parents now see the name of the staff member who logged each behaviour entry (display name only, never email or phone) and the subject, and can reply on the entry. A reply goes to:
- the staff member who logged the entry, and
- the child's stream **Form Teacher** and **Assistant Form Teacher** (Classes → class → stream), if they are different people.

So that replies reach someone, make sure each stream has a form teacher set and that teachers' HR records are linked to their login accounts. If neither the logger nor a form teacher has an active account, the parent is told to use **Messages** instead. Replies arrive in staff **Messages** and the bell; the email follows your **New Message** notification setting (Settings → Notifications), the same as any other direct message. Admin, Principal, Deputy Principal, HOD and the Discipline Committee can open and answer any entry's conversations from **Behaviour → Incidents**; other staff only see the ones they're part of. No new permission needs ticking.

### Full school finance: who may do what *(2026-12)*

Income, Expenses, Budget, Accounts and Reports are off until an Admin switches them on from **Finance**. School fees keep working as before.

1. Open **Finance** and switch the sections on.
2. In **Settings → Roles & Permissions → Finance**, tick what each role needs: Income, Expenses, Record Payments of Expenses, Budgets, Money Accounts & Transfers, Finance Reports, and Reverse or Refund Payments. Only Admins have these until you tick them. Parents and students can never have them. **V** opens the section, **E** lets them add and change, and **D** lets them void or cancel. Tick **V** together with **E**. Record Payments of Expenses and Reverse or Refund Payments have only **E**, and are used from inside the section, so tick **V** on Expenses or Income too.
3. In **Finance → Settings**, set who approves expenses. Nobody can approve an expense they recorded themselves, so choose at least two people.
4. For requisitions, set the approval steps in Inventory too. The people who approve them also need to see Inventory.

A person with Finance Reports sees the totals of all finance, including total salaries, but not one person's pay. The [Finance guide](FINANCE_GUIDE.md) covers the daily work.

### Renaming an assessment type *(2027-01)*

In **Exams → Configuration → Assessment Types** you can change a type's code and name, for example HW to PR (Presentation). You choose the term it starts from. Earlier terms, and their report cards, keep the old name. No marks move. If the school already typed a new name over the old one, check the "Earlier terms keep" boxes before saving: they are filled in from your published reports.

### Who can review submitted marks *(2026-10)*

Teachers enter marks directly in **Exams → Markbook**; the current workflow does not require a submit-for-review step. Report-card publication locks the relevant marks. The **Review** tab remains for reviewing submission records and handling locked-mark correction/unlock workflows. The **Review / Approve Mark Submissions** Grades permission controls applicable review actions; check the Review screen's displayed status and action before making a correction. Do not tell teachers they must submit marks for approval before they can continue entering them (see changelog v5.177.0).

---

## 9. Your Subscription Plan

Go to **Settings → Billing & Plan** to view your current plan.

**Plans differ by WHO can log in, not which modules you have.** Every plan — Base, Student, or Family — includes the full ERP: Finance & Invoicing, HR & Payroll, M-Pesa integration, Timetable Builder, Behaviour & Pastoral, everything. The tier only decides whether students and/or parents also get their own portal login. This is enforced server-side in `server/middleware/plan.js`'s `FEATURE_PLAN` — every ERP module is gated at the base tier; only `student_portal` and `parent_portal` sit above it. (Source of truth for pricing: `server/config/pricing.js`.)

### Plan comparison

| Tier | Rate | Adds | Includes |
|---|---|---|---|
| **Base** | KSh 250 / student / term | Admin + teacher dashboards | The full ERP — students, classes, admissions, attendance, exams, timetable, behaviour, finance & invoicing, HR & payroll, M-Pesa, library, transport, hostel, report cards, messaging |
| **Student** | KSh 300 / student / term | + Student portal | Everything in Base, plus student login (admission number or school email): lessons progress, timetable, report cards, attendance, fee balance |
| **Family** | KSh 350 / student / term | + Parent portal | Everything in Student, plus parent login accounts: child progress, curriculum coverage, fees, parent–teacher messaging |

A one-time setup fee (KSh 45,000–75,000, by student headcount) applies separately at onboarding. Enterprise-only platform features (API access, SSO, white-label, multi-campus, advanced analytics) are negotiated individually and aren't part of the per-student tiers above.

### Free trial

All new schools start on a **30-day free trial** on their chosen plan. No payment is required until the trial ends.

### Upgrading your plan

Contact Msingi via the **Plans page** at [msingi.io/plans](https://msingi.io/plans) or click **Contact Us** → choose your plan to pre-fill the inquiry form. Enterprise pricing is available on request.

### What happens if I exceed my trial?

After the 30-day trial, locked modules will return to the free-tier access unless a subscription is activated. Your data is never deleted.

---

## 10. Branding & School Profile

Go to **Settings → School Profile**.

You can update:
- **School name** and **short name** (shown in sidebar)
- **Logo** — upload a PNG or JPG (shown in sidebar, reports, and the header of every email Msingi sends to your staff and parents — see below)
- **Motto**
- **Address, phone, email, website**
- **Curriculum type** (Cambridge, IB, National, Custom)
- **Timezone** and **currency**

These settings are used across reports, letters, and the app header.

**Your logo in emails:** once uploaded, every notification Msingi sends on your school's behalf (behaviour incidents, fee invoices, exam results, welcome credentials, password resets, and more) shows your own logo at the top instead of the generic Msingi mark — "Powered by Msingi" stays in the small print at the bottom. If you haven't uploaded a logo yet, those emails show your school's name instead, never a broken image. A change here (upload or remove) takes effect on the next email sent — no need to wait or log out.

---

**M-Pesa:** a Paybill or Till number can belong to one school only. If another school in Msingi already uses it, saving is refused.

## 11. eLearning Settings — Emergency Online Learning Mode

Go to **Settings → School Profile** and scroll to the **Emergency Online Learning Mode** section.

### What it does
When you turn this ON, every teacher's timetable slot immediately shows a **Join** button using that teacher's saved personal meeting link (Zoom PMI or Google Meet). Students also see Join buttons for each lesson in their Student Dashboard — with the correct time (e.g. 8:00–9:00 Mathematics) and a passcode row if one is set.

This is designed for days when the school cannot be physically accessed — unplanned closures, bad weather, public health events — and you need all lessons to move online instantly.

### Before turning it ON
Ensure every active teacher has saved at least one meeting link in their profile:
1. Ask each teacher to go to **Profile → Online Meeting Links**.
2. Paste their Zoom PMI URL and/or Google Meet URL and click **Save Meeting Links**.

The settings page shows an amber reminder about this when the toggle is ON.

### Turning it ON/OFF
Toggle **Emergency Online Learning Mode** and click **Save Settings**. The change takes effect immediately — no page refresh needed.

---

## 12. Custom Email Sending (SMTP)

By default, all system emails from your school (welcome messages, password resets, attendance alerts, report card notifications, etc.) are sent from the Msingi platform address (`support@msingi.io`) with your school's name as the display name.

If you want emails to come from your own domain — e.g. `noreply@greenwood.ke` or `info@mla.ac.ke` — you can configure your own SMTP server.

### Setting up custom SMTP

1. Go to **Settings → School Profile**
2. Scroll to the **Email / SMTP** section
3. Toggle **Use custom SMTP for school emails** on
4. Fill in the fields:

| Field | What to enter |
|---|---|
| **From name** | Your school's display name (e.g. `Greenwood Academy`) |
| **From email address** | The address emails will appear to come from (e.g. `noreply@greenwood.ke`) |
| **SMTP host** | Your mail server hostname (e.g. `smtp.gmail.com`, `mail.yourschool.ke`) |
| **Port** | `587` with STARTTLS is recommended. Use `465` for SSL/TLS. |
| **Security** | Match the port: STARTTLS for 587, SSL/TLS for 465 |
| **SMTP username** | Your email account username (usually the full email address) |
| **Password** | Your email account password or App Password |

5. Enter a test recipient email address and click **Test** — a test message will be sent. Check the inbox to confirm delivery.
6. Click **Save SMTP** to activate.

> ❗ **Custom SMTP is the school's only sender.** If it is unreachable or misconfigured the email is **not** delivered, and the platform sender is never used as a fallback. The failure is listed on the Email/SMTP card with the specific error and when it last happened, so a mail-server outage cannot stay invisible.

> ℹ️ **If your custom SMTP fails, you'll see it.** The Email/SMTP card's badge turns red — **"Custom SMTP failed — sends blocked"** — with the specific error and when it last happened, the moment a real send fails. The badge goes back to green automatically the next time a send through your own server succeeds — click **Send Test Email** below after fixing your host/port/credentials to clear it immediately.

### Using Gmail as your school SMTP

If your school email runs on Google Workspace (Gmail):

1. Enable **2-Step Verification** on the sending account: [myaccount.google.com → Security](https://myaccount.google.com/security)
2. Go to **App passwords** and generate one for "Mail" / "Other"
3. Use the 16-character App Password (without spaces) as the **Password** field — **not** your regular Gmail password
4. Set **SMTP host** to `smtp.gmail.com`, **Port** to `587`, **Security** to `STARTTLS`

### Removing custom SMTP

Click **Remove Custom SMTP** at the bottom of the SMTP section to revert to the platform sender. All future emails will go through `support@msingi.io` again.

### The platform sender's daily allowance

A school without custom SMTP sends through the Msingi platform sender. That sender allows **10 notification emails per school per UTC day** — announcements, reminders, digests and alerts. Account, security and payment email (sign-in codes, password resets, welcome credentials, invoices, receipts and payslips) is **not** counted, so a school that used all 10 notifications can still sign users in, reset passwords and send receipts. A shared platform-wide safety limit also applies to **all** platform-sender mail, account, security and payment email included; if it is reached, platform sending pauses until midnight UTC. Platform-sent mail therefore cannot be guaranteed once that shared limit is used up — configuring your own SMTP removes both limits. Configuring your own SMTP in this section removes both limits for your school. Alternatively, for **KES 1,000/month**, Msingi sets up dedicated Cloudflare email sending on your own school domain with no daily cap — email sales@msingi.io to activate it.

### Troubleshooting

| Error shown | Likely cause | Fix |
|---|---|---|
| *"SMTP_ENCRYPTION_KEY is not set on the server"* | Platform admin has not set the encryption key in Render | Contact the platform administrator — this is a server configuration issue, not a settings error on your side |
| Test email not received | Wrong host / port / credentials | Double-check the SMTP host and port; for Gmail ensure you are using an App Password, not your account password |
| *"Authentication failed"* | Incorrect username or password | Re-enter credentials; for Gmail check App Password is correct and 2FA is enabled on the account |

---

## 13. Data Export & Backup

### Exporting data

Most modules have an **Export** button (top-right of the list view) that downloads a CSV or PDF.

| Module | Export format |
|---|---|
| Students | CSV (full profile) |
| Attendance | CSV per class per term |
| Grades / Report Cards | PDF (printable) |
| Finance | CSV (invoices, payments) |
| HR | CSV (staff records) |

### Full data backup

Your data is stored in MongoDB Atlas with automated cloud backups. As an extra precaution:

1. Go to **Settings → Data**
2. Click **Export All Data** — downloads a ZIP of all your school's data as JSON
3. Store the file in a secure location

This export can be re-imported if you ever need to restore.

---

## 14. Demo School (Msingi)

**Msingi Demo School** is the built-in demo environment at `demo.msingi.io`. It contains realistic sample data including 20 students, 9+ teachers, timetables, behaviour records, finance records, and admissions.

The demo school always runs on the **Enterprise plan** so you can explore every feature without restriction.

### Accessing the demo

Visit **[demo.msingi.io](https://demo.msingi.io)** and use the **Quick Login** panel to sign in as any role with one click:

| Role | Email | What you can explore |
|------|-------|----------------------|
| Admin | `admin@demo.msingi.io` | Everything — full system |
| Deputy Principal | `principal@demo.msingi.io` | Academic, timetable, behaviour |
| Teacher | `teacher@demo.msingi.io` | Attendance, grades, messages |
| Finance Officer | `finance@demo.msingi.io` | Invoices, payments, reports |
| Parent | `parent@demo.msingi.io` | Child's records, messages |
| Student | `student@demo.msingi.io` | Own profile, timetable, grades |

Password for all demo accounts: **`Demo2025!`**

> ⚠️ The demo school uses **shared sample data**. Any changes you make are visible to all demo users but your real school's data is completely separate and unaffected.

---

## 15. Report Cycles — Mid-Term and End-of-Term

If your school runs more than one assessment cycle within the same term — a Mid-Term progress report, then a full End-of-Term one — the numeric Report Cards screen (Report Cards → Generate & Publish) has a **Report Cycle** selector next to Class/Stream/Term/Year.

- **"Whole Term (default)"** — exactly today's behavior. One report per class/term/year; publishing a new one replaces (supersedes) whatever was published before it.
- **Picking an explicit cycle** (e.g. "MT" / "ET" — the same assessment types already configured under Settings → Assessment Types) makes that publish **independent**: it does not replace, hide, or affect a report published under a different cycle for the same term. Parents and students will see **both** reports in their portal, clearly labelled, once both are published.
- Comments are also independent per cycle — writing an End-of-Term comment never overwrites, and does not need unlocking, a Mid-Term comment that was already published. Each cycle's comment is its own, separate draft.
- The **report label** field (next to the cycle selector) is what actually prints on the report header in place of "Term X" — e.g. type "Mid-Term Report" for the MT cycle and "End of Term Report" for the ET cycle, so the two printed reports are clearly distinguishable, not just internally.
- Switching the Report Cycle selector re-scopes the whole screen — Generate, Publish, the comment editor, and the published/locked status badge all reflect only the cycle currently selected.

> ℹ️ **Kindergarten/competency-band classes get this too *(2026-11)*, through the Markbook's own Assessment picker — not a second selector.** In the Markbook (Exams → Markbook), a Kindergarten class's teacher already has to pick an Assessment (e.g. "MT" or "ET") before entering any competency scores, same as a numeric teacher does. That same choice now decides the cycle: indicators and scores entered under "MT" and under "ET" coexist independently, exactly like the numeric path. The first time a teacher opens a new cycle for a class/subject, the indicator list is pre-filled from whichever cycle was most recently used — editable and deletable, with scores starting blank — so the content taught doesn't need retyping, only re-scoring. See §16's "Markbook — teachers enter scores" for the full walkthrough.

## 16. Kindergarten / Competency-Band Report Cards

Early-years classes are usually assessed differently from the rest of the school: instead of one numeric mark out of 100 per subject, each subject has a short list of **indicators** ("Can identify primary colours", "Able to count to 20"), each scored and matched to a **Performance Band** (e.g. Excellent / Good / Needs Support) rather than a plain percentage. Msingi supports this as a complete, separate workflow alongside the ordinary numeric one — a school can run both at once, side by side, for different classes.

### How the system decides which classes use this

**There is no "this is a Kindergarten class" switch anywhere in Msingi** — not a class type, not a tick-box, not something the class's name triggers. A class named "Kindergarten" that has nothing configured for it below is graded the ordinary numeric way, exactly like every other class. The *only* thing that puts a class onto the competency-band workflow is whether a **Kindergarten Template** has been assigned to it — either:

- **directly** to that specific class, or
- as the **default template for its Section** (so every class in, say, your "Early Years" section picks it up automatically, with no need to configure each class one by one).

Everywhere in the app that needs to know — the Markbook (does this class get indicator entry or the ordinary mark grid?) and Report Cards (does this class generate through the numeric pipeline or the Kindergarten one?) — asks this exact same question, so the two always agree. If you ever see a class behaving unexpectedly (e.g. the Markbook still shows the ordinary numeric grid for a class you expected to use indicators), the first thing to check is **which template is actually assigned to that class or its Section** — not the class's name.

### 1. Configuration — build the template

Go to **Exams → Kindergarten Templates** (a dedicated tab, alongside Configuration — deliberately, since this is what defines the Markbook's indicator-entry structure; the report card only ever reads it, it's never configured from the Report Cards module).

- Create a template, give it a name (e.g. "KG Competency Report 2026").
- **Assign it to classes first** — either pick specific classes directly, or mark it as the **default for a Section** so it covers every class in that section automatically. Do this before adding subjects: it's what scopes the subject picker below to only that class's real curriculum, instead of showing every subject in the school.
- Define your **Performance Bands** (label, the grade it maps to, a colour) — a subject can use the template's own bands, or you can override them for just that one subject if it genuinely needs different labels.
- Add subjects — the picker only offers subjects actually in the curriculum of the class(es) you assigned above. A **"Load from curriculum"** button lets you pull in every curriculum subject at once instead of adding them one by one — it only ever adds subjects you haven't already listed, never removes or changes one that's already there. (There's no stream-level curriculum — a class's subjects are the same across every stream of it; streams only matter later, in the Markbook, for who enters marks.)
- **Band-only scoring** *(new 2026-10-23)*: a toggle, off by default, next to Performance Bands. On, teachers scoring this template pick a band only — no number is typed or shown, and the subject's grade is the band nearest the average of the bands picked across its indicators, not a percentage lookup. It's set at the template level and can be overridden per subject in either direction (e.g. a template that's band-only everywhere except one subject that still wants a numeric score, or vice versa). The report card's **overall** grade always follows the template's own setting regardless of any individual subject's override, so there's one unambiguous rule for that single figure even when subjects are mixed.

This screen only decides **which subjects use indicator-based entry and the performance bands** — not the indicators themselves (changed 2026-10-19; see below). Adding a subject here is what makes the Markbook switch to indicator entry for it; the actual "Can identify primary colours"-style indicator text is added by the subject teacher, in the Markbook, every term.

A template is not reachable, and not selectable, from the ordinary numeric report-card template settings (Report Cards → Settings) — that screen's layout picker intentionally does not offer "Kindergarten" as an option, so a class can never be pointed at the wrong renderer by accident.

### 2. Markbook — teachers enter scores

Once a class has a template assigned, its Markbook automatically switches: instead of the usual mark grid, teachers see an "Indicators for this term" panel for each subject they teach, where they add the actual indicators themselves (2026-10-19) — "Can identify primary colours," "Able to count to 20," whatever the content taught that term actually was. Indicators are scoped to that exact class + subject + term, so they're free to change from one term to the next as the content changes; nothing carries over automatically. Below that, teachers open each student and pick a Performance Band per indicator (which pre-fills the expected score, still overridable) or type a score directly, up to the indicator's own maximum, and save — **unless the subject is set to band-only (above)**, in which case there's no maximum score to set on the indicator and no number to type anywhere: picking the band is the entire entry, and the server derives the stored score from the band itself rather than trusting a typed number.

This was changed directly on your request: the person configuring the template doesn't know every subject's actual content for the term, and it varies — so the admin screen only decides *which* subjects use this entry mode, never the indicator text itself.

- A subject's overall percentage is **earned ÷ possible** across its indicators — not assumed out of 100 — so a subject with a 20-point and a 10-point indicator is scored correctly rather than averaged incorrectly.
- Deleting an indicator that already has a student score against it is refused — remove the scores first. Editing text/score is always safe.
- There's no submit-for-review step (removed 2026-10-13) — a teacher can freely edit scores for every student, including one added to the class after the rest, right up until the report card is published. Publishing locks every mark entry automatically. If a correction is needed afterward, an admin can unlock it from the Review tab (a reason is required); it automatically re-locks 24 hours later unless an admin acts again first, the same flow the numeric Markbook uses.
- **Mid-Term and End-of-Term coexist *(2026-11)*.** The Markbook's own Assessment picker (above the "Indicators for this term" panel, same one the numeric Markbook uses) decides the cycle — select "MT" to work on Mid-Term, "ET" for End of Term. Switching to a cycle that's never been used for this class/subject shows the other cycle's indicator list pre-filled automatically, editable and deletable without affecting the original; **scores always start blank** for a new cycle — only the indicator text carries over, since a fresh assessment needs fresh scoring. A cycle that's already locked (published) never blocks a different cycle's entry.
- Comments on a Kindergarten report card are **class-teacher only** — there's no per-subject comment, unlike the numeric path. Only the stream's form teacher (or the principal's own remark field) can write anything shown on the published report.

### 3. Report Cards — generate and publish

Go to **Report Cards → Generate & Publish**, pick the class and term exactly as you would for any other class. The screen itself detects whether the class has a Kindergarten template assigned and switches to the matching preview and Publish flow automatically — there is nothing separate to find or switch on here.

The published report shows, per subject, every indicator with its band and score, a subject average, and an overall average/grade — rendered through its own dedicated layout (not reused from the numeric templates), available as PDF and HTML, with the same authenticity verification (QR code / reportId) every other Msingi report card has. For a band-only subject, the subject-average and (if the template itself is band-only) the overall-average lines show the nearest band's label instead of a percentage, and the numeric grading-scale legend is omitted wherever every figure on the page is band-only — there's nothing numeric left for it to explain.

**Labelling a Mid-Term vs. End-of-Term report, and publishing both independently *(2026-11)*.** The generator screen has the same **Report Cycle** selector and **report label** field described in §15 — pick the cycle that matches whatever Assessment was selected in the Markbook when the scores were entered, and type a label (e.g. "Mid-Term Report") before generating. Publishing under a different cycle (e.g. "End of Term") creates a second, independently-visible report — it does not replace the first, and parents/students see both, each correctly labelled.

**A larger front page *(v5.311.0)*.** The report card's front page (logo, school name and contacts, report title, photo and the student's details) is drawn about one and a half times bigger, filling about three quarters of the page. This applies to Primary, Secondary and Kindergarten reports, including ones already published, and it still prints on one page. Nothing needs setting up. The details come from School Settings (name, logo, motto, address, phone, email, website) and Report Card Settings (the principal's title).

**Switching the signature or stamp off *(v5.310.0)*.** Report Cards → Settings → General has **Show Principal's Signature** and **Show School Stamp**. Both are on by default. Turning one off hides it on every report card (all layouts, Kindergarten included), including reports already published, and keeps the uploaded image so you can turn it back on. Kindergarten reports follow these switches and also *Show Student's Photo*, *Show Class Teacher's Remark* and *Show Principal's Comment*. Their score, grade and average columns are set on the Kindergarten template.

**Signature, stamp and the principal's title *(v5.309.0)*.** Kindergarten reports show the principal's signature and the school stamp, uploaded once in Report Card Settings, on the principal's sign-off block, the same as Primary and Secondary reports. A published report keeps the signature and stamp it was published with. To call the principal something else, such as "Team Leader" or "Head of School", change **Settings → General → Principal's signature label**: it is used in the report header, the comment heading and under the signature, on every report card. It is one title for the whole school. The name comes from School Settings.

**Only subjects with indicators print *(v5.308.0)*.** One template can serve several Kindergarten classes, each taking only some of its subjects. A report shows a subject only when that child's class has indicators for it in that term and report cycle. There is no need to make a template per class, or to remove subjects from the template. A subject with indicators but no marks yet for a child still shows, with dashes, so a missed entry is visible before publishing.

### Things worth knowing

- **A class can be moved between the two systems** by changing which template (if any) is assigned to it — but do this only between terms/report cycles, since marks already entered under one model don't convert to the other.
- **Report Cards → Settings** (the general numeric template settings) and **Exams → Kindergarten Templates** are two separate, independent configuration screens, in two separate modules — changes in one never affect the other.
- If a class has a Kindergarten template assigned but a teacher opens the Markbook and still sees the ordinary numeric grid, the template assignment is the first thing to re-check (directly on the class, or on its Section's default) — the two are never supposed to disagree, but a template that was deleted or un-defaulted after the class was set up will fall back to the numeric Markbook until a new one is assigned.

---

## 17. Getting Help

### In-app Help Centre

Click **Help Centre** in the sidebar (bottom of the navigation) for searchable guides, FAQs, and video walkthroughs.

### Changelog

Click **Changelog** in the sidebar to see what's new in the latest version.

### Contact Support

| Channel | Details |
|---|---|
| Email | support@msingi.io |
| Response time | Within 24 hours (business days) |
| Priority support | Enterprise plan — 4-hour SLA |

### Reporting a bug

Email support@msingi.io with:
- Your school name and admin email
- A description of the issue
- Steps to reproduce
- Screenshot if possible

---

*Last reviewed: 2026-11-02 (second pass, same day) — §15 and §16 updated now that Kindergarten gained the same independent-cycle behavior the numeric path got earlier today: §15's "do not have this selector yet" note replaced with how it actually works (the Markbook's existing Assessment picker IS the cycle selector — no second control), §16's "Markbook — teachers enter scores" gained a bullet on Mid-Term/End-of-Term coexisting (indicators pre-fill from the other cycle, scores always start blank), and §16's "Report Cards — generate and publish" label note corrected from "cosmetic only" to the real behavior — checked directly against `server/routes/indicator-marks.js`, `server/utils/kg-report.js`, `server/routes/report-cards.js`, and `client/src/pages/exams/components/IndicatorMarkbook.jsx`. Earlier, same day — new §15 "Report Cycles — Mid-Term and End-of-Term" added for the numeric path's new Report Cycle selector (independently-visible, non-superseding reports per cycle within a term, each with its own comments and label) — Kindergarten/competency-band report cards renumbered from §15 to §16 to make room, checked directly against `server/routes/report-cards.js` and `client/src/pages/grades/components/ReportCardsTab.jsx`. Earlier, 2026-10-23 — §15 (now §16) gained band-only scoring: an opt-in per-template toggle (overridable per subject) that removes the typed/numeric score entirely for a subject — the teacher only picks a Performance Band, the server derives the stored score from the band, and the subject/overall grade is the band nearest the average of the picked bands rather than a `grade_boundaries` percentage lookup; the published report shows the band label instead of a percentage for any band-only figure, checked directly against `server/utils/rc-template-scale.js`, `server/utils/kg-report.js`, `server/routes/indicator-marks.js`, and `client/src/pages/exams/components/RCTemplatesSection.jsx`/`IndicatorMarkbook.jsx`. Earlier, 2026-10-19 — §15 updated: Kindergarten indicators (the actual "Can identify primary colours"-style competency text) moved out of the Kindergarten Templates screen and into the Markbook, added by the subject teacher per class+subject+term instead of the admin pre-authoring them in the template — raised directly: the person building the template doesn't know every subject's content for the term, and it varies. The template still decides which subjects use indicator entry and the performance bands. Earlier, 2026-10-14 — §15's Configuration step re-ordered: Assign to Classes now comes before adding subjects, since the subject picker is scoped to the assigned class's real curriculum (previously it offered every subject in the school) — raised directly, with a screenshot. Earlier, 2026-10-13 — §15's Configuration step moved: Kindergarten Templates is no longer under Report Cards at all — it's now **Exams → Kindergarten Templates**, alongside Configuration, since that screen defines the Markbook's indicator-entry structure and the report card only ever reads it. Raised directly: configuration belongs with the rest of assessment setup, not with report-card generation. Earlier, same day: §15 corrected and extended: the "submits marks for review" line was stale (the 2026-10-13 mark-submission workflow redesign removed that step — see §9's own update in USER_GUIDE.md), replaced with the real autonomous-entry/lock-at-publish behavior; added that Kindergarten report comments are class-teacher only, no per-subject comment (enforced server-side via resolveRcTemplate on the subject-comment route, 2026-10-13); and documented the new "Load from curriculum" button on the Kindergarten Templates screen, which pulls a class's existing subjects in from `class_subjects` instead of re-picking every subject by hand. Earlier, same day: new §15 "Kindergarten / Competency-Band Report Cards" added, covering the Configuration (Kindergarten Templates) → Markbook → Generate & Publish workflow and, explicitly, how the system decides which classes use it: solely by whether a Kindergarten Template is assigned to the class or its Section's default — there is no class-type flag — confirmed against `server/utils/rc-template-scale.js`'s `resolveRcTemplate`, `client/src/pages/exams/ExamsPage.jsx`'s Markbook switch, and `client/src/pages/grades/components/ReportCardsTab.jsx`'s pipeline switch, via a full-codebase audit that also found and fixed two real gaps in that guarantee (server/routes/indicator-marks.js now re-verifies a submitted templateId is actually assigned to the class, and server/routes/report-card-templates.js now rejects `layoutKey:"kindergarten"` server-side, not just in the UI dropdown). Earlier: 2026-09-28 — §6's "Adding a staff member" gained "The other way round" subsection for the new HR → Staff → Activate Existing User action (gives an existing login account a real HR profile without retyping or risking a duplicate), checked directly against `server/routes/teachers.js` and `client/src/pages/hr/HRPage.jsx`. Earlier: 2026-09-11 — §7's "Student portal accounts" gained an "Onboarding a whole school at once" note for the new Activate All Portals action, checked directly against `server/routes/students.js` and `client/src/pages/students/StudentList.jsx`. Earlier the same day: §7's "Finding and resolving duplicate students" corrected: resolving a group now merges the removed record's attendance/exam/behaviour/finance history onto the kept one instead of only cleaning up invoices and payments, checked directly against `server/utils/student-merge.js` and `server/routes/students.js`. Earlier the same day: §7 gained an "Editing a student's details, including admission number" subsection — the field on the edit form had always been there but silently discarded any change, checked directly against `server/routes/students.js`. Earlier the same day: §7's "Finding and resolving duplicate students" updated for bulk selection: every group now opens pre-selected, with Select all/Deselect all and one shared confirm-and-remove bar instead of a per-group confirmation, checked directly against `server/routes/students.js` and `client/src/pages/students/StudentList.jsx`. Earlier the same day: §7 gained that subsection for the new Students-page Duplicates tool. Earlier: 2026-09-10 — §7's "Individual enrollment" gained a step for the new optional Admission Number field, and the Bulk import (CSV) paragraph's "can never collide" claim was made actually true (auto-generated numbers are now checked against every existing student, not just the counter's own position) — checked directly against `server/utils/counters.js` and `server/routes/students.js`. Earlier the same day: §8's "Renaming a role" wording ("shown throughout the app") re-verified after HR's staff list and a user's own Profile page were wired up to the same rename — previously only Settings itself reflected a rename, checked directly against `client/src/pages/hr/HRPage.jsx` and `client/src/pages/profile/ProfilePage.jsx`. Earlier the same day: §8 gained a "Renaming a role" subsection: built-in roles (Teacher, Finance, etc.) can now be renamed, not just custom ones, checked directly against `client/src/pages/settings/SettingsPage.jsx` and `server/routes/settings.js`. Earlier the same day: Bulk import (CSV) section updated: a duplicate admission number is now reported as "already exists" rather than silently creating a second student record, checked directly against `server/routes/import-export.js`. Earlier: 2026-09-07 — §7 updated for the new per-school Admission Requirements settings (Settings → School Profile). Also checked directly against the live server code (plan tiers, Admissions/Mother-Father fields, portal accounts), not carried forward from a prior draft. §2 and §6 corrected 2026-09-05 — staff creation via HR → Staff had been omitted entirely in favor of Settings → Users alone, and the Settings button name itself was wrong ("Add Staff" — the real button is "Invite User").*
