# Msingi — Timetabler Guide

> **Audience:** Staff assigned the **Timetabler** role. Covers building the class timetable, rooms, cover/substitution, bell schedules, and conflict detection. Every plan includes the full Timetable module — access here is a role permission, not a subscription tier (see the School Administrator Guide, §9).

---

## Table of Contents

1. [What You Can Access](#1-what-you-can-access)
2. [Views](#2-views)
3. [Adding and Editing Slots](#3-adding-and-editing-slots)
4. [Conflict Detection](#4-conflict-detection)
5. [Bell Schedules](#5-bell-schedules)
6. [Rooms](#6-rooms)
7. [Cover / Substitution](#7-cover--substitution)
8. [Publishing](#8-publishing)
9. [Lessons to Place](#9-lessons-to-place)
10. [Days & Rules](#10-days--rules)
11. [Locking a Lesson](#11-locking-a-lesson)
12. [Importing a Timetable](#12-importing-a-timetable)
13. [Teacher Availability](#13-teacher-availability)
14. [Lessons per Week, Double Lessons and Room Types](#14-lessons-per-week-double-lessons-and-room-types)
15. [Generating a Timetable Automatically](#15-generating-a-timetable-automatically)
16. [Teaching Together and Subject Time Rules](#16-teaching-together-and-subject-time-rules)
17. [Subject Allocation](#17-subject-allocation)

---

## 1. What You Can Access

The **Timetabler** role has full access (view, create, update, delete) to **Timetable**, including entering the **subject allocation** (who teaches what, lessons per week; see §17), plus read/create/update on **Classes**, view-only on **Teachers** (profiles), full create/update/delete on **Events**, and messaging access. You do not have access to Grades, Exams, Finance, or HR by default.

The Timetable module has these views: **Class Grid, Subject allocation, Lessons to place, Generate, Teacher View, Institution, Rooms, Cover/Subs** (Rooms and Cover/Subs are shown to Timetabler and Admin roles only).

---

## 2. Views

- **Class Grid** — the weekly grid for one class at a time: every period, every day, editable directly.
- **Lessons to place** — see §9.
- **Teacher View** — the same grid, but for one teacher across all their classes — read-only, for checking a teacher's own load. Each lesson shows the class (and stream) first.
- **Institution** — a school-wide overview across every class at once.
- **Rooms** — see §6.
- **Cover/Subs** — see §7.

**Colours** (v5.328.0). A class's timetable is coloured by subject and a teacher's by class, on screen and in print. Rooms are coloured by subject; a double-booking is outlined in red. Common subjects have the same colour in every class. Colours are chosen for you and can't be changed.

---

## 3. Adding and Editing Slots

From **Class Grid**, click an empty period to add a slot, or click an existing one to edit it. Set the subject, teacher, and room. The system checks for conflicts as you save (see §4) — a slot that would put a class, teacher or room in two places at once is refused, with the reason. Saving a lesson without changing its class, day, period, teacher or room (for example, only locking it) is never refused because of an older clash elsewhere.

---

## 4. Conflict Detection

The toolbar always shows a live conflict count — **"No conflicts"** in green, or **"N conflicts"** in amber/red if any exist. Click it to open the Conflicts panel and see exactly which slots clash (a teacher scheduled in two places at once, a room double-booked, etc.) so you can resolve them before publishing.

---

## 5. Bell Schedules

Click **Bell** to define the actual period times each day maps to (start/end time per period). Most schools run one standard schedule for all classes, but a class or section can have its own custom schedule where needed — shown with a small dot marker in the list.

---

## 6. Rooms

Go to **Rooms** to maintain your school's room registry (name, capacity, type) — this is the same list that populates the room dropdown when adding a slot, and it's also viewable per-room via **Room View**, which shows what's scheduled in each room across the week so you can spot idle or over-booked spaces. A room can't be booked for two lessons at once: adding, editing, bulk saving and importing all refuse it. Clashes left over from before this check show in red.

**Home room for** (edit a room). This lists the classes, or individual streams, that are normally taught in that room. The automatic timetable puts their ordinary lessons there.
- Each class or stream can have only one home room.
- A stream without its own home room uses its class's.
- Option subjects use the class's home room when it's free.
- Lessons needing a special room type (a lab, say) go to a room of that type instead.
- If the home room is taken at a time, the lesson is still placed, without a room, and the result counts these.

---

## 7. Cover / Substitution

Go to **Cover/Subs** for the substitution sheet — when a teacher is away, assign a covering teacher to their affected slots for that day without permanently editing the timetable itself. Each substitution is tracked against its own version/term, so history isn't lost.

---

## 8. Publishing

Once the timetable for a term is finalized, click **Publish Now** from the Publish Timetable dialog. Publishing makes the current version visible to teachers, students, and parents on their own dashboards — draft changes made after publishing don't show up for them until you publish again.

**What gets published.** The draft is one timetable for the whole school, and the dialog says how many lessons it will publish. Lessons are tagged with the academic year they were added in, and moving to a new year doesn't remove last year's lessons. If the draft still has lessons from another academic year, the dialog shows them and, by default, leaves them out (untick the box to include them). Lessons saved before they carried a year are always included. Lessons are **not** split by term: a lesson keeps the term it was added in, and a timetable usually carries on from one term to the next, so publishing "one term" would drop lessons that are still taught.

**The term label is a label.** It shows on portal headers and print pages and in Publish History. It is filled in with the current term, and it does not choose which lessons are published.

Publishing is refused while a lesson has no time, or when nothing has changed since the last publish. Double bookings and rule warnings are listed for you to review, but they don't block publishing.

**Restore an earlier version.** Open **Cover/Subs → Publish History**. The last 10 versions keep all their lessons; older ones keep only their history line ("History only"). Click **Restore to draft** on a version to replace the draft with it, locked lessons included. For a version published "this year only", only that year's lessons are replaced and lessons from other years stay as they are. Your current draft is saved in Publish History first ("Draft saved before restoring …"), so you can restore that entry to undo. A restore changes only the draft: staff, students and parents keep the live version until you publish again. The entry marked **Live** is the version people see now.

---

## 9. Lessons to Place

The **Lessons to place** tab is your checklist. For every class (or stream) and subject it shows:

| Column | Meaning |
|---|---|
| **Needed** | Lessons per week, from the assignment (**Subject allocation → Lessons/wk**, §17). Two teachers sharing a class and subject are added together. |
| **Placed** | Lessons for that subject on the draft timetable this academic year. A whole-class lesson counts for every stream. |
| **To place** | What's left. |
| **Status** | **To place**, **Too many**, **Done**, or **No target** (no Periods/wk set, so it can't tell). |

- Filter by status, or switch to **By teacher** to see each teacher's total load against their placed lessons.
- Click a row to open that class's grid.
- **On the timetable, but no teaching assignment** lists lessons nobody's assignment asks for — add the assignment, or check the subject name matches.

The list is only as good as the assignments: set **Periods/wk** on every assignment first.

---

## 10. Days & Rules

Click **Days & rules**.

**Working days.** Choose the days lessons can go on. The default is Monday to Friday; tick **Saturday** if the school teaches on Saturdays. The grids, the day picker when adding a lesson, and the import all follow this setting.

Removing a day doesn't delete anything: lessons already on that day stay visible so you can move or remove them, and you're told how many there are.

**Rules.** How a good timetable looks. The automatic timetable follows them; editing by hand is never blocked. Each rule can be switched off.

| Rule | Default |
|---|---|
| Most lessons a teacher teaches in a day | On, 6 |
| Most times a class has the same subject in a day (a double counts once) | On, 1 |
| Most free lessons a student has in a day (*v5.356.0*) | Off, 1 |
| Keep each teacher's lessons together, with few free periods in between | On |
| Spread each subject across the week | On |
| Put chosen subjects in the morning where possible | Off (pick the subjects) |
| Use each teacher's preferred room when it's free | On |

A teacher over the lessons-a-day limit shows as a **rule warning** in the publish bar and the Publish window (with teachers marked unavailable, §13, and lessons placed against a subject time rule, §16). Publishing still goes ahead.

**Subject time rules** are set at the bottom of this window — see §16.

---

## 11. Locking a Lesson

Open a lesson and tick **Lock this lesson** to pin it (assembly, games, a shared lab session). A locked lesson shows a padlock, and it can't be edited, moved or removed until you untick the box. Replacing a class's timetable in one go, or importing over it, leaves it alone. The automatic timetable (§15) plans around locked lessons.

---

## 12. Importing a Timetable

Click **Import** to load lessons from a spreadsheet (template provided, up to 500 rows). Each row goes through the same checks as adding a lesson by hand. A row is skipped, with the reason shown, if it would put a class, teacher or room in two places at once, is on a day that isn't a working day, or would overwrite a locked lesson. The other rows are still imported.

Two optional columns: **streamName** with streams joined by **+** (e.g. `7i + 7ii`) for streams taught together, and **alsoTeaching** for co-teachers, separated by **;** (each must be a teacher at the school).

A third optional column, **sharedWith** (*v5.321.0*), is for one lesson taught to several classes: give each class its own row at the same time with the same subject, teacher and room, and name the other classes in it, separated by **;**. A class named there without a matching row is reported. **Export** writes the same columns, so an exported timetable imports back unchanged.

---

## 13. Teacher Availability

In **Teacher View**, pick a teacher and click **Availability**. Tick the periods the teacher can't teach, or **Whole day** for a day off (part-time staff, a regular commitment elsewhere). Add a note if useful, then **Save**. The toolbar then shows, for example, "Not available: Mon all day · Fri 07:30–08:30".

Times are saved as clock times, so one entry works for every section's bell schedule. The automatic timetable will keep these times free. If a lesson already sits in an unavailable time, it shows as a rule warning, never as a block.

---

## 14. Lessons per Week, Double Lessons and Room Types

These are set outside the Timetable module, and both the **Lessons to place** list and the automatic timetable read them:

- **Lessons per week and Double lessons** — **Subject allocation** (§17): type them in the row's **Lessons/wk** and **Doubles** boxes. Each double lesson uses two of the week's periods, so 5 periods with 1 double means one double and three singles. Assignments with no lessons per week show **No lessons/wk**.
- **Room needed** — Subjects → edit a subject → **Room needed** (Lab, Hall, Sports ground, Library, Classroom, Other, or Any room). For example, set Chemistry to Lab. Make sure the rooms themselves have the right type under **Rooms**.

---

## 15. Generating a Timetable Automatically

**Timetable → Generate** builds a section's timetable (or chosen classes') for you, from the teaching assignments.

**Before you start:** set **Periods / Week** (and double lessons) on the assignments you want placed (section 14), mark rooms with their type and subjects with the room they need, enter teacher availability (section 13), and check **Days & rules** (section 10). Lock any lesson that must stay exactly where it is (section 11).

1. Choose **A section** (recommended) or **Chosen classes**, then click **Check**. You'll see:
   - how many lessons will be placed;
   - how many unlocked draft lessons of those subjects will be replaced;
   - how many other lessons (subjects with no periods per week set) stay where they are;
   - anything that can't fit. Red means part of the timetable won't fit, for example a teacher needs more lessons than they have free periods, a class needs more lessons than it has periods, or no room of a needed type exists. Amber means worth knowing, for example assignments left out because they have no periods per week.
2. Click **Generate** (or **Generate anyway** if there are red items: it places everything it can). It takes up to about 10 seconds.
3. Check the result:
   - how many lessons were placed, and how many times a rule had to be bent (a teacher over their daily limit, a subject twice in a day, gaps in a teacher's day);
   - every lesson it couldn't place, with the reason;
   - a preview of each class's week (purple = double lesson).
4. Click **Apply to draft**, then confirm. This replaces the unlocked draft lessons of the subjects it placed, in those classes only.
   - Locked lessons stay.
   - Lessons of subjects with no periods per week stay.
   - Other sections stay.
   - Nothing reaches teachers, students or parents until you **Publish** (section 8).
5. Changed your mind? Under **Recent runs**, **Undo** removes the generated lessons and puts the replaced ones back. Only the most recently applied run can be undone.
   - If you've changed any generated lesson by hand since applying, Undo lists them first and asks: **Undo anyway** (removes them too) or **Keep my changes**.
   - If a lesson Undo would put back now clashes with something added since, Undo refuses and lists it, so you can move it first. Clashes your timetable already had before applying don't block Undo.
   - The newest 30 runs are kept (and always the one Undo works on); older ones are removed automatically.

If applying fails part-way (for example a connection drop), the draft is put back as it was and you see "Applying failed, so nothing was changed". Just try again.

**What it never breaks:**
- a class, teacher or room is never in two places at once (a whole-class lesson blocks every stream);
- a teacher is never placed in a time they marked unavailable;
- a subject that needs a lab (or other room type) only gets a free room of that type that is big enough for the class;
- a double lesson always uses two back-to-back periods with no break between them.

If one of these can't be met, the lesson is left unplaced and listed with the reason, rather than placed wrongly.

**Option subjects (electives).** A subject that isn't compulsory for a class (Classes → subjects, "compulsory" unticked) is an option. Its students come from any stream and are the ones enrolled in it under Students → Subjects.
- **An option is taught to the whole class or per stream** (*v5.352.0*). In Subject allocation, choose the stream when adding a teacher, or use **Move to stream** on a whole-class row. Each stream's lessons are then placed separately and may run at the same time as another stream's. For one set of lessons shared by both streams, link the rows with **Together**.
- **Two options can run in the same period** (an option block, e.g. Physics | History | Business) when no student takes both. Before this, you couldn't put two lessons of one class in the same period at all, even by hand. Now adding a lesson, bulk save and import all allow it under the same rule.
- **To see which options can share a period**, open **Subject allocation → Options that can run together** (*v5.351.0*) and choose the class. It also says when the same teacher has both, which students take both, and which options have lessons but nobody enrolled.
- **An option never runs beside a whole-class lesson**, nor beside a stream lesson that any of its students are in.
- **If nobody is recorded as taking an option**, Check warns you. The generator then keeps that option apart from every other lesson of the class, so it can never put a student in two places. Enrol students in their options first to get proper option blocks.

**What it tries to follow** (from Days & rules): a teacher's most lessons per day, a subject at most N times a day, no gaps in a teacher's day, subjects spread across the week, chosen subjects in the morning, preferred rooms.

**Students' free lessons** (*v5.356.0*). Turn on **Most free lessons a student has in a day** in Days & rules, then generate.
- **Check** says how many students in a class cannot reach it because their subjects add up to too few lessons a week. The generator cannot create lessons: give subjects more lessons a week, assign missing teachers, or add a subject.
- **Generate** then evens out each student's days as far as teachers and rooms allow.
- **Student days** (its own tab for the draft, or **Show student days** under a generated timetable) lists each student's lessons and free lessons per day and why anyone has too many. **Who is free when** lists the students free at each time, so you can arrange who looks after them.
- Part-time, virtual and homeschool students are not counted.
- While the rule is on, students and parents see free periods as **Private study** in the published timetable.

**If the timetable changed after you generated** (for example someone added a lesson in another section that now clashes), **Apply** is refused with the reason. Generate again.

**Who can use it:** the scheduling roles (Admin, Principal, Deputy, Timetabler), or a role that has both **Manage Whole-School Timetable (Admin Console)** and **Generate Timetable (automatic)** ticked under Settings → Roles & Permissions → Timetable. Both are required: the Generate screen is part of the admin console.

**How well it fills a timetable.** Measured on a realistic full secondary school (24 or 36 classes, 36 lessons a week each, doubles, a lab subject, teachers at up to 36 of 40 periods, some unavailable on Friday afternoons), it placed every lesson, in under a second per pass. It bent the "most lessons a day" rule only where the numbers made it unavoidable. Your school's result depends on its own data, and the result screen always shows exactly what was placed and what wasn't.

---

## 16. Teaching Together and Subject Time Rules

**Two teachers in the same lessons (co-teaching).** In **Subject allocation** (§17), add the second teacher to the row, click **Together** next to one teacher, and choose **Teach together** next to the other.
- From then on, every lesson of that subject has both teachers.
- It appears on both teachers' timetables.
- Neither teacher can be put anywhere else at that time, and both must be free for the automatic timetable to place it.
- Each teacher keeps their own assignment, so attendance, marks and lesson plans work for both as before.

**Streams taught together.** For example, 7i and 7ii have PE at the same time. Do the same from either stream's row in Subject allocation: **Together** lists the other streams' teachers of that subject in the class. The lessons are then for both streams: they appear on both streams' timetables and block both, while other streams (7iii) can have their own lessons at that time. Each stream still takes its own register. You can combine streams and teachers too, e.g. 7i (Ann) and 7ii (Ben) taught together by both.

**Several classes in one lesson** (*v5.321.0*). For example, one teacher takes Year 12 and Year 13 Pure Maths together.
- **By hand:** when adding or editing a lesson, choose the other classes under **Also for other classes** (up to 10 classes in all), and streams if only some of a class attend.
- **For the automatic timetable:** in Subject allocation, give each class its own row with the same teacher, then use **Together** on one of them. Generate all the linked classes in the same run. If you leave one out, that subject is not generated and Check tells you.
- **Times must match.** Every class needs the subject in its curriculum and a lesson period at exactly that time in its own bell schedule. The period number can differ. If one class can't take the lesson, nothing is saved and the message names it.
- It is one lesson for the teacher and the room, and is counted once. Each class keeps its own register and marks.
- Moving, locking or changing it changes it for every class. **Remove** asks whether to take out only this class or all of them.
- **Change teacher** on a linked row changes every linked class.
- If a bell schedule is changed later so the classes no longer meet at the same time, the timetable shows a warning until you fix it.

- **One set of lessons:** linked assignments share one Periods/Week; it follows the assignment you link from, and changing it on one changes all. **Lessons to place** counts the set once.
- **Undoing a link:** click **Together** again and choose **Separate**.
- **By hand:** when adding or editing a lesson, use **Also teaching** for co-teachers and **Taught together with** (under Stream) for extra streams. Picking a subject whose assignments are linked fills both in for you.
- **Assistant teacher** is different: it's shown on the lesson but isn't checked for clashes. Use **Also teaching** for a real co-teacher.

**Subject time rules** (Days & rules, at the bottom). Say when a subject must not be taught. Click **Add a subject…**, choose the subject and click **Add**, then tick the lessons it can't go in (1 = the class's first lesson of the day; breaks aren't counted) and/or the days. Save.
- Examples: PE not in lesson 1; Chemistry not on Friday.
- The automatic timetable never breaks these: Check warns when a subject needs more lessons than its rules leave room for, and a lesson that can't fit says so.
- A lesson you place by hand in a barred time is allowed, but shows as a rule warning until you move it.

**Cover.** If one teacher of a co-taught lesson is away, no cover is needed, because the other teacher is there. Cover only lists lessons the absent teacher teaches alone. Cover now works on every working day, including Saturdays if your school has them.

---

## 17. Subject Allocation

**Timetable → Subject allocation** is the one place to see and enter who teaches what. The school decides the allocation; the timetabler enters it here. It is the only place they are entered: a teacher's profile (**Teachers → a teacher → Assignments**) shows the same records read-only, with **Edit in Subject allocation** to jump here filtered to that teacher. One place means the allocation can't be updated two different ways.

**What you see.** One row for every subject in each class's curriculum (Subjects → Curriculum). A subject that is compulsory for a class with streams has one row per stream. Each row shows its teacher (or teachers), lessons per week, double lessons, how many lessons are on the draft timetable, and a status:
- **No teacher**: nobody is assigned yet.
- **No lessons/week**: a teacher is assigned but lessons per week isn't set, so Lessons to place and the automatic timetable can't use it.
- **Needs a stream**: the teacher is assigned to the whole class, but this class needs a teacher per stream.
- **To place / Too many / Done**: lessons on the timetable against lessons per week.

**The coloured boxes** (*v5.326.0*). Each box at the top is a count and a filter in one: click it to see only those subjects. A subject can be in more than one box.

| Box | What it means | What to do |
|---|---|---|
| **Needs attention** | Everything not finished: every subject in the boxes below except Done and All subjects | Start here |
| **No teacher** | Nobody is assigned | Assign teacher |
| **No lessons/week** | A teacher is assigned, but lessons per week is missing for at least one of them | Type it in **Lessons/wk** |
| **To place** | Fewer lessons on the draft timetable than lessons per week | Place them, or use Generate |
| **Too many** | More lessons on the draft timetable than lessons per week | Remove the extra, or raise lessons per week |
| **Needs a stream** | The teacher is on the whole class, but each stream needs its own | Move to stream |
| **Teacher away** | The teacher is on leave, inactive, has left, or has no staff record | Change the teacher, or plan cover |
| **Done** | Teacher set and lessons on the timetable match lessons per week | Nothing |
| **All subjects** | Every row | |

Too many, Needs a stream and Teacher away appear only when there is something in them. The numbers follow the section, class, department and search you choose. The bar down the side of each class is red if a subject has no teacher, amber if anything else needs attention, green when all is done. The **Teachers** panel lists every active teacher, including those with **no classes**; click a teacher to see only their rows.

**Only subjects the class takes** (*v5.326.0*). A subject that is not in a class's curriculum can't be given a teacher or a lesson there: not by hand, by import, by the generator or by restoring an old version. A subject can't be removed from a class's curriculum while a teacher is assigned to it or it has lessons on this year's timetable; the message says who and how many. Assignments left from before this rule are listed in a yellow notice at the top, with **Remove**. Activities that are not subjects in the Catalog (Assembly, Supervision) can still be imported.

**Entering the allocation.**
- **Assign teacher / Add teacher**: pick a teacher (those who teach that subject are listed first). Add a second teacher for co-teaching, then click **Together** to link them (§16).
- **Lessons/wk** and **Doubles**: type the number and click away or press Enter. Doubles count two periods each, so they must fit in lessons per week.
- **Change**: choose the new teacher, then confirm. The allocation keeps its lessons per week, doubles and "taught together" link. **Also move the lessons** (ticked by default) hands that teacher's draft lessons for this subject in this class to the new teacher. It is checked first: if the new teacher is busy at any of those times, nothing changes and the clashes are listed, so you can move those lessons first or change the teacher without moving lessons. Moved lessons go live only when you publish.
- **Remove** (×): takes the teacher off that class and subject.
- **Move to stream** (*2026-11-25*): shown on a row marked **assigned to the whole class / Needs a stream**. That teacher was assigned before the class had a stream, or before the subject was compulsory there. Move them to their stream (lessons per week, doubles and room are kept), or remove them if they don't teach it. To assign someone else, use the row that names the stream. If the class says some students are not in a stream yet, put them in their stream first: a stream teacher doesn't see them. Topics already ticked and lesson plans made for the whole class stay with the stream (*v5.283.0*).

**What it affects, and what it never touches.** Who teaches a class decides who can take its register, enter its marks and see its lesson plans **from then on**. A teacher also has access through lessons under their name on the timetable, so after a change the old teacher keeps access until their lessons for that subject are moved or removed. Registers, marks, lesson plans and coverage already recorded are never changed or deleted.

**Who can use it.** Admin, principal, deputy, timetabler, and any role granted "Manage Whole-School Timetable". A staff member who is only *tagged* "Timetabler" as a responsibility can't. Heads of department are consulted and give the allocation to the timetabler; they see it but don't enter it. Teachers who have left or are inactive can't be given an assignment.

---

*Last reviewed: 2026-11-15 (v5.273.0); Move to stream added 2026-11-25 (v5.282.0) — checked directly against `client/src/pages/timetable/` (incl. `components/AllocationView.jsx`, `components/PublishModal.jsx`, `components/CoverTab.jsx`), `server/utils/allocation.js`, `server/utils/timetable-versions.js`, `client/src/pages/teachers/TeacherList.jsx`, `server/routes/timetable.js`, `server/routes/timetable-generate.js`, `server/routes/teaching-assignments.js`, `server/routes/rooms.js`, `server/utils/lesson-audience.js` and `server/utils/elective-groups.js`.*

## Part-time Sessions

For schools with **Regular and part-time learners** switched on (Settings → School). Part-timers often have their own sessions rather than joining a class's lessons, often in the evening or at the weekend.

Go to **Timetable → Part-time sessions → Add session**:

1. Choose the **subject**, the **teacher** and one or more **learners**. Only current part-timers are listed.
2. Choose **Every week** (a day, and the dates it runs from and until) or **Once** (a date).
3. Set the **start and end times**. Any time works: these sessions aren't tied to the bell schedule.
4. Optionally choose a **room** and add a note. Then **Save**.

A session isn't saved if its teacher, one of its learners or its room is already in another session at that time, or if the teacher (or room) has a timetable lesson then. The message says which. If a session is outside a learner's own days and hours, it's saved with a note naming the learner and their hours.

Each learner's sessions show on their profile's **Timetable** tab. Each teacher's sessions show on their own timetable under **My part-time sessions**.

### Who enters the learner's marks

A session's teacher also enters the learner's marks and report comment for that subject, for the term, even when the class has another teacher for it. So a learner can have only one session teacher per subject: a session with another teacher for the same learner and subject is refused. If sessions stop during the term, the session teacher keeps that term's marks.

### Marking sessions

Each session's teacher marks it from their own timetable, under **Mark my part-time sessions**: pick the day, mark each learner **Present, Late, Absent or Excused**, then **Save marks**. To mark for someone else (e.g. a teacher who is away), use **Part-time sessions → Mark a day**.

What the marks mean for billing:
- **Present** and **Late** are billed.
- **Absent** is not billed.
- **Excused** is not billed once the office confirms it. Until then, it's held for review.
- A session nobody marked is held for review, never billed automatically.

A session can't be marked ahead of its date, or for a day it doesn't run.
