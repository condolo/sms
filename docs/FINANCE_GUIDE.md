# Msingi — Finance Officer Guide

> **Audience:** School finance/accounts office staff and administrators responsible for school billing. This is the single operational guide for Finance. Access is controlled by role permissions; special actions may require separate explicit grants even when the Finance page is available.

---

## Table of Contents

1. [What You Can Access](#1-what-you-can-access)
2. [Fee Structures](#2-fee-structures)
3. [Generate and issue invoices](#3-generate-and-issue-invoices)
4. [Term Billing](#4-term-billing)
5. [Early Payment](#5-early-payment)
6. [Transport Fares](#6-transport-fares)
7. [Extra-Curricular Activities](#7-extra-curricular-activities)
8. [Invoices](#8-invoices)
9. [Recording and reconciling payments](#9-recording-and-reconciling-payments)
10. [Opening balances and invoice CSV import](#10-opening-balances-and-invoice-csv-import)
11. [M-Pesa Integration](#11-m-pesa-integration)
12. [Overdue Accounts and Reminders](#12-overdue-accounts-and-reminders)
13. [Summary Dashboard](#13-summary-dashboard)
14. [Exporting Finance Data](#14-exporting-finance-data)
15. [Reversals, refunds and unmatched M-Pesa](#15-reversals-refunds-and-unmatched-m-pesa)
16. [Income, Expenses, Budget, Accounts and Reports](#16-income-expenses-budget-accounts-and-reports)

---

## 1. What You Can Access

The built-in **Finance** role is normally configured for finance operations, but each school's grants can differ. The Finance page includes **Overview, Invoices, Overdue, Payments, Fee Structure, Extra-Curricular,** and **Term Billing**. Tabs or actions can be unavailable when permissions are missing. Ask an authorized administrator to check the Finance module grants in **Settings → Roles & Permissions**.

Three actions use explicit Finance permissions; a general Finance grant does not imply them. Ask an authorized administrator to check the corresponding grant under **Settings → Roles & Permissions → Finance**:

- **Run Term Billing** — preview and create term invoices.
- **Confirm Early Payment** — confirm qualifying term-invoice discounts and change their deadline before confirmation.
- **Manage Extra-Curricular Activities & Enrolments** — create or change activities, and enrol or end students.

Invoice creation/import, recording payments, fee-structure management, voiding invoices, and M-Pesa configuration also have their own controls. Grant only the actions needed for the staff member's work. The permission save guard may prevent an administrator from granting a capability they do not themselves hold; see the latest Settings/Finance entries in the changelog if permission saving is rejected.

If you can't see an action, ask an authorized administrator to check its permission. Do not repeat an import or payment action to work around a missing control.

---

## 2. Fee Structures

Go to **Finance → Fee Structure**.

A fee structure is a reusable template — a term's tuition, a trip fee, a uniform charge — that you generate invoices *from*, rather than typing the same amount onto every student one at a time.

1. Click **Add Fee Structure**
2. Name it clearly (e.g. `Term 2 2025 — Full Fee`) and add a description
3. Add one or more **line items** (e.g. `Tuition Fee` — amount)
4. Choose who it applies to:
   - **All active students**
   - **Specific classes**
   - **Specific sections**
   - **Specific students**
5. Save

**Fee structures do not repeat by themselves.** There is no "one-time" or "per term" setting. A termly fee is created by generating the structure again for that term. A one-time fee is generated once.

### Fee Settings: fee types, discounts, and reminders

From **Finance → Fee Structure → Fee Settings**, authorized staff can maintain:

- **Fee Types** used to label invoice line items. Existing invoice lines retain their stored fee-type key; changing or removing a catalogue label does not rewrite old invoices. Mark a type refundable only when it represents a refundable deposit under the school's policy.
- **Discount Policies** for sibling tiers, Director's-family and referral flags, and early payment. Set a policy active only after confirming its percentage/tier rules and which student/family records qualify. Policies apply when invoices are generated or payment is recorded, depending on the policy type.
- **Overdue Invoice Reminders**: enable/disable reminders, set days before due date, due-date reminder, and repeat interval. Email/in-app channels are controlled separately in Notification Settings. Term Billing invoices are excluded by default; opt in only if the school wants reminders sent for those invoices.

## 3. Generate and issue invoices

### Generating invoices from a structure

Click **Generate Invoices**. This creates one invoice per matching active student. Students who **already have an invoice from that same structure are skipped**, so it's safe to re-run after adding new students mid-term.

### Admission charges (automatic on enrolment)

A fee structure can be set to generate an invoice automatically when a student is enrolled. This applies only to fee structures scoped to **All active students**.

Invoices generated by an admission auto-rule are **drafts**. Review the student, line items, amount and due date in **Invoices**, then issue the invoice. Issuing sends the normal invoice-created notification through the school's notification settings. Do not assume a draft invoice has been sent to the guardian.

**Limits:** admission auto-generation applies only to fee structures scoped to all students. A refundable fee-type label does not refund anything by itself: record the money given back as in §15.

## 4. Term Billing

Go to **Finance → Term Billing**. Term billing adds each student's **transport fare** and **extra-curricular activities** to their invoice for one term.

1. Choose the **academic year and term**.
2. Click **Preview**. Nothing is created yet. The preview lists:
   - **Will be billed** — each student, the charges, and the total. It also shows the **due date**, which is the end of the term's first week (the seventh day counting the term's first day as day 1).
   - **Not billed** — each student who was left out, with the reason, for example: no transport fare type chosen, the route has no fare for it, or the activity is inactive.
3. Check the list. Fix anything under **Not billed** in Transport or Extra-Curricular, then preview again.
4. Click **Create term invoices**. Each billed student gets one invoice for the term.

**Running it again is safe.** Students already billed for that term are skipped. Changes made after a run — a new enrolment or a changed fare — are **not** added to the invoice for that term. A new invoice is needed for those.

Each new term invoice notifies guardians through the school's notification settings, as a normal invoice does.

---

### Part-time learners *(v5.322.0, attendance from sessions v5.341.0)*

Only for schools that turned on **Regular and part-time learners**. In **Finance → Part-time**, choose the dates and click **Show learners**. Each learner is billed at their own rate, as a draft invoice.

- **What they attended** comes from the session marks when the learner had part-time sessions in those dates: **Present** and **Late** are billed (Late in full); **Absent** is not; **Excused** is not billed once you confirm it. Otherwise it comes from the register.
- **To review** lists sessions nobody marked and Excused marks waiting for you. Tick the Excused ones and click **Confirm Excused**. A session nobody marked is for its teacher to mark; ask them, or someone who manages the timetable.
- A learner billed per hour, day or week can't be billed for those dates while anything is left to review. A monthly or termly rate doesn't depend on attendance, so it can be billed anyway.
- A learner added to a session part-way through is only counted from the day they were added. The weeks before that are not theirs, so they never show as to review.
- If a teacher changes a confirmed Excused mark, it needs confirming again.

## 5. Early Payment

Early payment is paid **by the first day of the term**. It gives a discount on the term's invoice.

- Each term invoice has an early-payment deadline, which is the **term's first day**, and a discount percentage from the school's early-payment policy.
- **A payment does not apply the discount automatically** for term invoices. The bursar confirms it.
- The panel **Early payment (bursar confirms)**, under **Term Billing**, lists each term invoice with its deadline, discount and status.
  - **Change date** moves the deadline, before the discount is confirmed.
  - **Confirm early payment** applies the discount. The system checks that a payment was received on or before the deadline. If none was, confirmation is refused, with the date in the message.
- After confirmation, the discount and deadline are locked.

For fee-structure invoices (not term invoices), early payment still applies automatically when a payment lands before the deadline.

---

## 6. Transport Fares

Transport charges come from the **route**, and each student takes one of two fare types.

- **Routes** (Transport page, **Routes** tab) have a **one-way fare** and a **two-way fare** per term. Set one or both. A route with no fare for a type can't bill students who choose that type.
- **Assigning students** (Transport page, **Assignments** tab, then **Assign Student to Route**) requires a **fare type** (one-way or two-way), offered only if the route has that fare. The **Direction** (to school, from school, both) is only a pickup label and does not change the amount.
- **Several students at once:** choose a class, search by name or admission number, tick the students, and save. Each student gets their own assignment. Students already on the route are skipped and reported. The route's seats must cover everyone you save.

A transport assignment with no fare type, or a route with no fare for it, is never billed silently. It appears under **Not billed** in Term Billing with the reason.

---

## 7. Extra-Curricular Activities

Go to **Finance → Extra-Curricular**.

- **Activities and amounts:** each activity has a name and an amount per term. Add an activity with **Add activity**. Use **Deactivate** to stop an activity from being billed. Deactivating does not remove existing enrolments.
- **Students enrolled:** choose a class, search, and tick one or more students. Choose the activity, the **From** date and an optional **To** date, and click **Enrol**. Each student gets their own enrolment. Students already in that activity are skipped and reported.
- **End an enrolment** with **End** and a date. The record is kept for history. Term Billing charges the activity's full term amount when an active enrolment overlaps any part of that term; it does not prorate by the start/end dates.

Enrolled students are billed in Term Billing for each term they're enrolled in.

---

## 8. Invoices

Go to **Finance → Invoices**.

Each invoice shows its status: **unpaid**, **partial**, **paid**, or **void**. Status is computed automatically from `amountPaid` against the invoice total — you never set it directly.

Use the academic-period and status filters to find invoices; search by invoice or student. Open/print an invoice to verify the student, line items, total, payments, balance, and due date before following up. An invoice list is not a substitute for reconciling the Payments ledger.

Invoices created by **Term Billing** show the title *Term billing — [term name]*. A balance brought forward from before, if your school has one, appears as a separate invoice.

### Voiding an invoice

Available on any invoice that is **not already paid or void**. Click the void icon → confirm. **This cannot be undone** — use it for a genuine billing error (wrong student, duplicate, wrong amount), not as a way to "cancel" a payment plan. A voided invoice keeps its full history but stops counting toward totals or appearing as overdue.

---

## 9. Recording and reconciling payments

Go to **Finance → Payments → Record Payment**, or from a specific invoice.

Fields: student/invoice, **Amount**, **Payment Method** (Cash, M-Pesa, Bank Transfer, Cheque, Card, Other), **Payment Date**, and optional notes. Save — the invoice's `amountPaid` and status update immediately, and a receipt is available from the Payments list.

> **M-Pesa payments made via STK Push or paybill may be reconciled automatically** (see §11) and appear here without manual entry. Check the Payments list and invoice balance before making a manual entry, so an already-reconciled payment is not recorded a second time.

Balances are worked out from the payment records. A payment you record is what changes the balance, so always record a payment rather than changing an invoice's amount paid by any other means.

---

## 10. Opening balances and invoice CSV import

For migration balances, use **Finance → Invoices → Import**. This is separate from the student CSV import and can create invoices for students who are already in Msingi.

1. Download the Finance template from the Import panel. Use the student's exact **admissionNumber**, invoice **title**, line **description**, **amount**, optional **amountPaid**, and optional **dueDate** (`YYYY-MM-DD`).
2. Each row creates one invoice with exactly one line item. Multiple rows for the same student create multiple separate invoices; use clear titles/descriptions to distinguish them.
3. Check that `amountPaid` does not exceed `amount`. A positive `amountPaid` also creates a matching payment record with method **Other** so the invoice balance and payment ledger agree.
4. Upload the CSV, review the import results and row errors, then reconcile the created invoices and payments in Msingi before using the balances operationally.

This import is for historical/opening data: it does not set an academic year or term, and it does not send the usual new-invoice notification. Existing-student rows that do not resolve to an admission number in this school are rejected. **The import creates new invoices; it is not an update or upsert and rerunning a file can create duplicates.** Reconcile the file and results first; do not rerun blindly. Maximum 500 rows per batch. For new students being created in bulk, the student import also supports optional opening-fee columns; do not re-import students just to add balances to already-onboarded students.

For ordinary current-term fees, use **Fee Structure → Generate Invoices** or **Term Billing** rather than the migration import.

## 11. M-Pesa Integration

Configured once by a School Admin at **Settings → School Profile → M-Pesa Integration** (Daraja API). If you need this set up or changed, that's who to ask — Finance staff use it day-to-day but the credentials themselves are an admin-level setting.

What it enables: **STK Push** payments (parent enters their M-Pesa PIN on their phone to pay directly) and **automatic C2B reconciliation** (a parent paying your paybill/till number directly is matched to the right invoice without anyone typing it in).

Fields an admin configures: Consumer Key, Consumer Secret, Paybill/Till Number, STK Push Passkey, Environment (Sandbox for testing / Production for live), and a Public Callback Base URL. Credentials are stored encrypted per school. Safaricom's callback URL for C2B registration is `/api/mpesa/callback`.

---

## 12. Overdue Accounts and Reminders

Go to **Finance → Overdue** for a live list of every unpaid or partially-paid invoice past its due date, sorted so the most overdue balances surface first. Use this for fee-collection follow-up calls or reminder messages, rather than filtering the full Invoices list by hand.

**Automatic guardian reminders** are sent on the schedule in **Finance → Fee Settings → Overdue Invoice Reminders**: a reminder before the due date, one on the due date, then repeats while still unpaid.

- **Term invoices are not included in automatic reminders by default.** To include them, turn on **Also remind guardians about term invoices** in the same settings. Turn it on only if you want guardians emailed about term invoices.
- Reminders follow each school's notification settings for the channel (email or in-app).

---

## 13. Summary Dashboard

Go to **Finance → Overview** for the headline numbers: total invoiced, total collected, total outstanding, and the collection rate for the current period — the same figures that feed the platform Dashboard's Fee Collection card.

---

## 14. Exporting Finance Data

The **Overdue** view has an **Export CSV** action. The **Invoices** view has a CSV **Import** action, and **Payments** supports printing individual receipts; those views do not currently provide the same list-export button. Use exports only for an authorized business purpose, store downloaded files securely, and reconcile them against the live records before relying on them as a ledger.


---

## 15. Reversals, refunds and unmatched M-Pesa

These need the **Reverse or Refund Payments** permission for reversals, which an Admin ticks. Nothing is ever deleted: the first entry, the correction, the reason and who did it all stay on record. Families are not notified, so tell them yourself.

- **Payment entered by mistake:** **Payments → Reverse or refund → Entered by mistake**. The invoice owes the money again.
- **Money given back:** the same button, **Money was given back**. Enter how much, when and how, and say whether the invoice still owes it. For a deposit returned to a learner who is leaving, choose that it stays settled.
- **Refund entered by mistake:** click **Undo refund** on its row. If the invoice was paid again since, undo that payment first.
- **M-Pesa with a wrong invoice number:** **Payments → Unmatched M-Pesa**. Click **Match** and choose the invoice. One payment for two children can be matched in parts. **Set aside** money that will never be matched, with a reason.

---

## 16. Income, Expenses, Budget, Accounts and Reports

These sections are off until an Admin switches them on from **Finance** and ticks the permissions for you. The Finance menu then opens into Overview, Fees, Income, Expenses, Budget, Accounts, Reports and Settings. The screens in §2 to §13 are then under **Fees**.

### How the parts connect

| What happens | Where you record it | Where it shows by itself |
|---|---|---|
| A family pays fees | Fees → Payments, or M-Pesa | Income, the account, Reports |
| Hall hire or another extra service | Income → Invoices | Income once it is paid |
| A donation | Income → Other income | Income, the account, Reports |
| Something is bought | Expenses → New expense | The budget; the account once it is paid |
| An approved requisition | Expenses → Requests to buy → Record purchase | The budget it was asked for |
| Salaries | HR → Payroll, marked as paid | Expenses, the account, Reports |
| Money moves between accounts | Accounts → transfer | Both accounts; never income or spending |

### Setting up

1. **Settings:** income and expense categories, and who approves expenses.
2. **Accounts:** each bank, cash and M-Pesa account, with its balance on the day you start.
3. **Accounts → Balances:** which account each kind of payment goes into.

### Example: Sports Day

1. **Budget → New budget**, for the activity Sports Day. Choose its dates and an amount for each category.
2. Record each cost under **Expenses → New expense** and choose the Sports Day budget.
3. The budget shows what is spent and what is left. Going over shows a warning; it does not stop the expense.

### Uploading a bank or M-Pesa statement

**Accounts → Statements → Upload statement**, as CSV. **Download template** gives the layout. The file is a draft until you confirm its lines, one by one or with **Confirm all ready**. A line that is already in Msingi is pointed out, so it is not counted twice.

### What counts, and what does not

- Income counts on the day money is received, not when it is invoiced.
- Refundable deposits, and amounts brought in by Import as already paid, are shown apart and are not income.
- Invoices for extra services never show on a learner's fees, report card or parent portal, and get no automatic reminders.
- You see salary totals for a month, not each person's pay.
- Learners who paid fees cannot be permanently deleted while these sections are on. Mark them as transferred, graduated or inactive.

The [User Guide](USER_GUIDE.md) describes each button.

---

*§15 and §16 added 2026-12-30, for v5.329.0 to v5.335.0.*

*Last reviewed: 2026-10-16 — reconciled with `CHANGELOG.md` through v5.194.0, including Finance v5.169.0–v5.169.3 and the Finance permission-save/backfill fixes v5.179.0–v5.180.0. Checked against the Finance UI, CSV importer, finance/transport/extra-curricular routes, and term-billing rules. Finance is the single detailed accounts-office guide; see [module-flows/finance.md](module-flows/finance.md) only for a short pointer and source map.*
