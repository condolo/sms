# Msingi — HR Guide

> **Audience:** Staff assigned the **HR** role. Covers staff records, leave requests and approval, payroll, and staff documents. Every plan includes the full HR module — access here is a role permission, not a subscription tier (see the School Administrator Guide, §9).

---

## Table of Contents

1. [What You Can Access](#1-what-you-can-access)
2. [Staff Records](#2-staff-records)
3. [Leave](#3-leave)
4. [Payroll](#4-payroll)
5. [Documents](#5-documents)
6. [Recruitment](#6-recruitment)
7. [Everyone's Own Self-Service View](#7-everyones-own-self-service-view)

---

## 1. What You Can Access

The built-in **HR** role has HR-class access to the staff directory and HR management screens. Other roles can receive specific HR capabilities through **Settings → Roles & Permissions → HR & Payroll**; those grants are separate and do not automatically grant the full staff directory or every HR tab. The staff directory itself is controlled by the **Teachers** module permission. The built-in Admin and Superadmin roles have the HR management floor. Custom roles may be granted specific leave, payroll, document, export, or workflow capabilities as described below.

Depending on your role and grants, the page can show **Staff, Leave/My Leaves, Payroll/My Payslip,** and **Documents** tabs. Staff members can use the HR page for their own leave requests even when no HR management permissions are granted; payroll and document tabs require their respective access.

---

## 2. Staff Records

Go to **HR → Staff**. This is the staff **directory** — everyone's HR profile (department, staff type, employment details, qualifications). It is a **different list from Settings → Users** (login accounts) — a person can be in one, the other, or both, and creating one doesn't create the other. See below.

### Adding a staff member (the HR way — this is the recommended path)

1. Click **Add Staff** and fill in their personal and employment details. This creates their HR profile — they now appear in this directory, but **cannot sign in yet**.
2. Open their profile. If they have no login, you'll see an amber **"No login account"** notice with a **Create Login Account** button, pre-filled with their name and email from the profile you just created.
3. Click it, confirm their role, and send — Msingi generates a secure password and emails it to them automatically, the same as Settings → Users' Invite User flow. They can log in immediately.
4. Once they have a login, that same panel instead shows a green **"Has a login account"** notice.

**Import Staff** (next to Add Staff) does the same thing in bulk from a CSV — one row per staff member, HR profiles created for everyone in the file.

This is genuinely the fuller path: it's the only way to capture department, staff type, qualifications, and the HR fields below in the same flow. **Settings → Users → Invite User** (School Administrator Guide, §6) works too, but only ever creates a bare login with no HR profile behind it — use that only for an account that deliberately doesn't need HR tracking. If you try to invite someone that way whose email already has an HR profile here, Msingi blocks it and points you back to this Create Login Account button instead, so the two records never end up silently disconnected.

- HR-managed fields — department, contract type, employment status, national ID, NSSF/SHA/KRA numbers — are edited from a staff member's HR record and are **not** visible on their own self-edit Profile page. That's deliberate: a staff member can update their own address or next-of-kin, but only HR changes their employment data.
- **Staff Type vs. Roles & Responsibilities:** Staff Type (Teacher, Administrator, Librarian, etc.) is a single HR/payroll category per person. Roles & Responsibilities (Head of Department, Class Teacher, Timetabler, Exam Officer, Deputy, Principal, or any custom role your school has added) are functional duties — one person can hold several.
- The Staff list's **All roles** filter is a Staff Type filter, not a live RBAC-role filter. A staff member can teach without having `staffType` set to “Teacher”; use subject/assignment information and the Teachers module when verifying who teaches. This distinction was clarified in changelog v5.162.0.
- Roles hidden in **Settings → Roles & Permissions** are omitted from new staff and approval-chain role pickers. Existing staff records and saved workflow steps keep their historical role labels; hiding a role does not erase or rewrite those records.
- **Line managers** *(v5.357.0)*: **HR → Line managers** appears if an Admin has switched on Staff Performance & Development and ticked its row for your role. Tick one or more people, choose their line manager and save. Click a name for their job description and role history. You cannot choose your own line manager.
- **People & Growth** *(v5.358.0)*, if its rows are ticked for your role. **Role expectations:** copy a starter set, edit it, choose the staff types, and publish. **Records** *(v5.359.0)*: choose the day from which each record can be relied on, and link drivers to staff records. **Progress:** how many people in each group had a check-in, and who is missing a staff type, line manager or login. **Open a record:** look at one person's record with a written reason, which is kept in the audit log. You cannot change it.
- **Deleting someone with a history** *(v5.357.0)*: they are kept as inactive instead of being deleted for good. A line manager cannot be deleted until the people who report to them have another one.
- **Setting a password** for someone who already has a login (forgotten password, welcome email never arrived) is done from **Settings → Users**, not here — see the School Administrator Guide, §6.

---

## 3. Leave

Go to **HR → Leave**. Pending requests are counted in the tab label so you can see at a glance how many are waiting on you.

Leave types: **Annual, Sick, Emergency, Maternity, Paternity, Unpaid.**

### Approving a leave request

If your school has configured a **leave approval chain** (multi-step sign-off — e.g. Head of Department, then Deputy Principal), the assigned person or role acts at each step. The request then waits for HR confirmation after the configured steps. The current approver must be the assigned person/role; a user who is not eligible at that step cannot advance it. If no chain is configured, an authorized leave approver can approve or reject the pending request directly. A rejection requires a reason. Check the displayed status and step before acting.

### Configuring the approval chain

Users with the **Configure Leave/Payroll Approval Workflow** grant (or the built-in HR/Admin/Superadmin management access) can set up the leave approval chain from the Leave tab. The grant is separately configurable in Settings; it is not limited to the built-in HR role. Choose the role or specific staff member for each step, set the order, and save. The configured chain steps are followed by HR confirmation. Hidden system roles are excluded from new role assignments; existing historical assignments may still display.

---

## 4. Payroll

Go to **HR → Payroll**. Select the **Pay Period** (month) at the top — every action below is scoped to that period.

### Starting a new period

Click **Copy from [previous month]** to duplicate last period's salary data (basic salary, allowance/deduction items) as a starting point for every staff member who already had a record — much faster than re-entering everything by hand each month. The result tells you how many records were copied.

### Adding or editing a pay record

Click **Add Entry** (or edit an existing one). Enter:
- **Basic Salary**
- **Allowances** — itemized, using the allowance types your school has configured (see Payroll Settings below)
- **Deductions** — itemized the same way
- **Apply statutory deductions (PAYE/NSSF/SHIF/Housing Levy)** — toggle this on to have Kenyan statutory deductions computed automatically from gross pay when you save. The net pay shown before saving does **not** include statutory deductions yet — the actual net pay is lower once they're applied.
  - NSSF is 6% of pay, on at most KSh 108,000 from February 2026 (KSh 72,000 before that). Msingi uses the limits of the pay month, also when you enter an older month later. A record already saved keeps its amounts until you save it again.
  - This needs the school's country in **Settings → School**, for example Kenya. Without it, nothing is deducted. If an outside office does your payroll, switch the deductions off in **Payroll Settings**.

### Payroll Settings

Click **Payroll Settings** to define the allowance and deduction *types* available in the itemized rows above (e.g. "Transport Allowance", "House Allowance", "Loan Deduction") — configure these once, then reuse them every period.

### Releasing payroll

Marking salaries as paid, and changing or deleting a record once it is confirmed, is for HR and Admin. An Admin can tick **Release Payroll** for someone else in **Settings → Roles & Permissions**.

### Payslips

Staff download their own payslip as a PDF from their self-service Payslip tab (§6) once you've saved their record for that period. You can also export the whole period's payroll as CSV from the Payroll tab's export button.

---

## 5. Documents

Go to **HR → Documents**. Upload per-staff files under one of four types: **Contract, Appraisal, Certificate, ID/Document,** or **Other**. Use this instead of emailing documents around — everything stays attached to the staff member's own record.

---

## 6. Recruitment

Go to **HR → Recruitment**. This is where a vacancy becomes a hire: create the vacancy, share its public link, and work the applications that come in.

### Creating a vacancy

1. Click **New vacancy** and fill in the job title (required), department, staff type/job family, contract type, location, number of positions, closing date, description and responsibilities.
2. Add the **requirements** a candidate should meet. Each one can be marked **mandatory**. A vacancy needs at least one requirement and supports up to 20.
3. Save. The vacancy is published as **Open** and gets a public application link. Use **Copy link** or **Open** on the vacancy card to share it (for example on social media or your website). The link looks like `/careers/<your-school>/<random token>` and needs no Msingi account to open. Open vacancies also appear automatically on your school's public careers page at `/schools/<your-school>/careers` and in the Careers section of your school page (`/schools/<your-school>#careers`), so families and candidates can find every role from one place.
4. **Edit** changes the vacancy later; **Close** stops accepting applications immediately (the public page then says the job is not available), and **Reopen** starts it again. Closing a vacancy never deletes applications. A vacancy also closes itself to applicants once its closing date has passed (in the school's timezone).

### What applicants see

The public page shows your school's branding, the job details and requirements, and a form: name, email, phone, cover letter, an optional resume (PDF, Word `.doc` or `.docx`, max 2 MB; the filename extension must match the file's content) and a Yes/No answer for every requirement. On submit the applicant sees a reference number like `JOB-2026-A1B2C3` and receives a school-branded **Application received** email with that reference; they never see their score or whether they were shortlisted.

Every public recruitment page shares your school's website header and footer: the school logo and name, links to Home, About, Classes, Careers and Contact, an **Enquire now** button when your public enquiry form is open, and on mobile an accessible menu. The job page has a back link to **All careers at <your school>** (`/schools/<your-school>/careers`), which lists every open vacancy; the school page shows a preview of up to three open roles. If you switch the HR module off, the school page and careers index still load but show no vacancies ("Careers are not open right now"); individual public job pages return 404 "Job not available".

### How automatic shortlisting works

Every application is scored against the requirements **as they were when the applicant applied**:

- **Match score (0–100%)** = the share of all requirements answered "Yes".
- **Shortlisted** only when **every mandatory requirement** was answered "Yes". Missing a mandatory requirement means **Not shortlisted**, even with a high score.
- The school can still override the decision by hand: **Shortlist**, **Not shortlisted** or **Reject**. Once someone is hired their status can no longer be changed this way.

### Interviews

Open an applicant and click **Schedule interview**: date and time, mode (in person, video or phone), location or meeting link, optional title, duration, notes, and **Remind these people** (pick up to 20 staff accounts from your school). Rounds are numbered in order (up to 10), and scheduling moves the applicant to **Interviewing**.

- **Emails to the candidate:** scheduling sends a school-branded **Interview invitation** with the date and time (school time), duration, mode, title, location or clickable meeting link, notes and reference. Saving a change to any of those details from **Edit details** sends an **Interview updated** email. Recording an outcome/feedback, changing the reminder people, or editing a rejected applicant's round sends no email. If the school's email cannot be sent (no SMTP configured, the daily platform allowance is used up, or a demo school), the round is still saved and the panel warns that the email could not be sent.
- **System reminders:** selected staff receive a reminder at **16:00 the day before** and **07:00 on the day** (school time) for each pending interview round — in-app, email and push according to **Settings → Notifications → HR & Payroll → Interview Reminder** (all three are on by default). Parent, guardian and student accounts are not eligible to be selected, and only the first 20 selections count. A manual **Run now** at another hour sends an immediate copy without consuming the scheduled 16:00/07:00 window. If a selected person is later deactivated, the edit form shows them as **No longer eligible** and removes them when you save. The **Settings → Smart Reminders** list shows the **Upcoming interviews** rule with Preview and Run now. Rounds with nobody selected, completed outcomes, rejected/hired applicants or deactivated users are skipped.

After each round record the outcome (**Passed, Failed, No-show** or back to Pending) and feedback. A **Failed** round automatically rejects the applicant. Once an applicant is **Hired**, their status can no longer be overridden and their interview rounds become read-only (the controls are hidden in the panel and the server refuses further changes). A rejected applicant cannot be scheduled for another round until you set their status back to **Shortlisted** (the panel hides Schedule interview and explains why; the server answers 409). On hired or view-only panels the saved interview feedback is still shown read-only.

### Hiring

When a candidate is successful, click **Hire as staff** in their panel. It opens the normal staff form prefilled with their name, email and phone (plus the vacancy's department, staff type and contract type when set); saving creates a real staff record (the same record HR → Staff lists, with the same validation as any staff member) and links it back to the application, which is marked **Hired**. The applicant's email is locked and is authoritative for the staff record.

If a staff record with the same email already exists, Msingi does not create a duplicate: it shows the existing record and offers **Link this staff record** instead (it only links when that record's email matches the applicant's). Hiring does not create a login account by itself — use **Create Login Account** from the staff record when the new employee needs system access.

**Permissions:** viewing recruitment needs *View Recruitment* (`hr__recruitment_view`); creating/editing vacancies, overriding status, scheduling interviews, picking reminder recipients and hiring need *Manage Recruitment* (`hr__recruitment_manage`). The built-in HR and Admin roles have both. These two are checked strictly: holding only the general HR permission (for example as a leave approver) does not grant recruitment or applicant data. The reminder email/in-app/push channels are school-wide settings under **Settings → Notifications** (the `interview_reminder` event).

---

## 7. Everyone's Own Self-Service View

Staff without HR-class management access see a self-service **My Leaves** view, scoped to their own requests, with any pending request for an approval step assigned to them also visible. The page may show **My Payslip** when the user is in the self-service view; users granted payroll-view access see the Payroll management tab instead. Payslip access and the visible tabs therefore depend on role/grants. A leave-view grant can allow an authorized role to see all leave requests; approvers may also see requests awaiting their step. Do not assume every HR-page list is self-scoped—use the tab and access level shown for your role.

---

*Last reviewed: 2026-10-16 — reconciled with `CHANGELOG.md` through v5.194.0 and checked against the current HR UI, routes, permission registry, and staff-role handling. Corrected the September 5 access and self-service descriptions against v5.110.0 and v5.154.0–v5.162.0: HR capabilities are separately granted, the old `staff` checkbox was removed, leave visibility can be explicitly granted, workflow configuration is grantable, hidden roles cannot be newly assigned, and the staff-type “Teacher” filter may not identify every teacher.*
