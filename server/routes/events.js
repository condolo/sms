/* ============================================================
   Msingi — Events & Calendar Route
   /api/events — School events, calendar entries
   ============================================================ */
const express        = require('express');
const { v4: uuidv4 } = require('uuid');
const { authMiddleware }   = require('../middleware/auth');
const { tenantMiddleware } = require('../middleware/tenant');
const { rbac }             = require('../middleware/rbac');
const { moduleGate }       = require('../middleware/module-gate');
const { tenantModel, tenantContext } = require('../utils/tenant-model');

const router = express.Router();
router.use(authMiddleware, tenantMiddleware, moduleGate('events'));

/* GET /api/events — list events for this school.
   ongoing=1 with `from`: also events that began earlier and have not ended.
   limit: the first N only; `total` is always the full count. */
router.get('/', rbac('events', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { from, to, type, category } = req.query;
    const Event = tenantModel('events', tenantContext(req));

    const filter = { schoolId };
    if (type)     filter.type = type;
    if (category) filter.category = category;
    if (from || to) {
      filter.startDate = {};
      if (from) filter.startDate.$gte = from;
      if (to)   filter.startDate.$lte = to;
    }

    if (from && !to && req.query.ongoing) {
      delete filter.startDate;
      filter.$or = [{ startDate: { $gte: from } }, { endDate: { $gte: from } }];
    }

    const all = await Event.find(filter).sort({ startDate: 1 }).lean();
    const limit = parseInt(req.query.limit, 10);
    res.json({ events: limit > 0 ? all.slice(0, limit) : all, total: all.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/events/birthdays?month=5&year=2026 — list birthdays for given month */
router.get('/birthdays', rbac('events', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const month    = parseInt(req.query.month) || (new Date().getMonth() + 1);
    const monthStr = String(month).padStart(2, '0');
    const pattern  = new RegExp(`^\\d{4}-${monthStr}-`);

    const Student = tenantModel('students', tenantContext(req));
    const Teacher = tenantModel('teachers', tenantContext(req));

    const [students, teachers] = await Promise.all([
      Student.find({ schoolId, dateOfBirth: { $regex: pattern } }).lean(),
      Teacher.find({ schoolId, dateOfBirth: { $regex: pattern } }).lean(),
    ]);

    const birthdays = [
      ...students.map(s => ({
        id:          s.id,
        name:        [s.firstName, s.lastName].filter(Boolean).join(' '),
        dateOfBirth: s.dateOfBirth,
        day:         parseInt(s.dateOfBirth?.split('-')[2] ?? 0, 10),
        type:        'student',
        meta:        s.className || s.class || s.stream || null,
        photoUrl:    s.photoUrl  || null,
      })),
      ...teachers.map(t => ({
        id:          t.id,
        name:        [t.title, t.firstName, t.lastName].filter(Boolean).join(' '),
        dateOfBirth: t.dateOfBirth,
        day:         parseInt(t.dateOfBirth?.split('-')[2] ?? 0, 10),
        type:        'staff',
        meta:        'Teacher',
        photoUrl:    null,
      })),
    ].filter(b => b.day > 0).sort((a, b) => a.day - b.day);

    res.json({ birthdays });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/events/:id */
router.get('/:id', rbac('events', 'read'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const event = await tenantModel('events', tenantContext(req)).findOne({ id: req.params.id, schoolId }).lean();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json({ event });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* POST /api/events — create event */
router.post('/', rbac('events', 'create', 'create'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { title, description, startDate, endDate, allDay, type, category, location, color, audience,
            meetingLink, meetingPasscode, platform } = req.body;
    if (!title || !startDate) return res.status(400).json({ error: 'title and startDate are required' });

    const event = await tenantModel('events', tenantContext(req)).create({
      id: `evt_${uuidv4().slice(0, 8)}`,
      schoolId, title, description, location,
      startDate, endDate: endDate || startDate,
      allDay: allDay !== false,
      type: type || 'general',
      category: category || 'general',
      color: color || '#4f46e5',
      audience: audience || ['all'],
      // Online meeting fields (optional — only set for online_class events)
      ...(meetingLink     ? { meetingLink }     : {}),
      ...(meetingPasscode ? { meetingPasscode } : {}),
      ...(platform        ? { platform }        : {}),
      createdAt: new Date().toISOString(),
    });
    res.status(201).json({ event });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* PUT /api/events/:id — update event */
router.put('/:id', rbac('events', 'update', 'edit'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const event = await tenantModel('events', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...req.body, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json({ event });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* DELETE /api/events/:id */
router.delete('/:id', rbac('events', 'delete', 'delete'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const result = await tenantModel('events', tenantContext(req)).deleteOne({ id: req.params.id, schoolId });
    if (!result.deletedCount) return res.status(404).json({ error: 'Event not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
