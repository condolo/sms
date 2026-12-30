/* ============================================================
   Msingi — /api/inventory  (Inventory — Module 2, milestone 1)
   Sub-routes:
     /api/inventory/categories — school-editable category catalogue
     /api/inventory/items      — inventory items (non-library assets/consumables)

   Plan: core | RBAC: inventory:{view,manage,transact,requisition,workflow}
   (see server/config/moduleRegistry.js)

   Version 1 is deliberately lightweight per the module spec — flat
   categories (no nested items, unlike Behaviour's category→items model;
   there's no per-category numeric value here to carry), no asset-tag/
   serial-number tracking, no depreciation. Categories/Items follow the
   Behaviour-categories precedent for auto-seeding sensible defaults on
   a school's first read rather than the Departments precedent (which
   ships with none) — a fixed starter set (ICT, Laboratory, Sports, ...)
   is the useful default here the way BPS categories were for Behaviour.
   ============================================================ */
const express = require('express');
const { z }   = require('zod');
const { patchOf } = require('../utils/zod-patch');
const { v4: uuidv4 } = require('uuid');

const { authMiddleware } = require('../middleware/auth');
const { moduleGate }     = require('../middleware/module-gate');
const { rbac, hasPermission, hasExplicitSubGrant } = require('../middleware/rbac');
const { planGate }       = require('../middleware/plan');
const { tenantModel, tenantContext } = require('../utils/tenant-model');
const { ok, created, paginate, parsePagination, E, strParam } = require('../utils/response');
const { PURCHASE_ORIGINS } = require('../utils/purchase-origin');
const AuditService = require('../services/audit');
const {
  getWorkflowConfig, saveWorkflowConfig, resolveStep, resolveAssigneeLabel,
} = require('../utils/workflow-config');
const { createSystemMessage } = require('../utils/notify-dispatch');
const { isFullFinance } = require('../utils/full-finance');
const { withBudget } = require('../utils/purchase-requests');
const { isAdmin } = require('../utils/finance-kit');

const REQ_WORKFLOW_KEY = 'inventory_requisition';

const router  = express.Router();
const PLAN    = planGate('inventory');
const MODGATE = moduleGate('inventory');

function _validate(schema, data) {
  const r = schema.safeParse(data);
  if (!r.success) return { error: r.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })) };
  return { data: r.data };
}

/* ══════════════════════════════════════════════════════════════
   CATEGORIES
   ══════════════════════════════════════════════════════════════ */
const CategorySchema = z.object({
  name:        z.string().min(1).max(100).trim(),
  description: z.string().max(300).optional(),
  isActive:    z.boolean().default(true),
});

const DEFAULT_CATEGORY_NAMES = ['ICT', 'Laboratory', 'Sports', 'Furniture', 'Office', 'Cleaning', 'Kitchen'];

async function _ensureDefaultCategories(schoolId, ctx, userId) {
  const Categories = tenantModel('inventory_categories', ctx);
  const count = await Categories.countDocuments({ schoolId });
  if (count > 0) return;
  await Categories.insertMany(DEFAULT_CATEGORY_NAMES.map(name => ({
    id: uuidv4(), schoolId, name, isActive: true,
    createdBy: userId || 'system', updatedBy: userId || 'system',
  })));
}

router.get('/categories', authMiddleware, PLAN, MODGATE, rbac('inventory', 'read', 'view'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    await _ensureDefaultCategories(schoolId, tenantContext(req), userId);

    const filter = { schoolId };
    if (req.query.isActive) filter.isActive = req.query.isActive === 'true';

    const docs = await tenantModel('inventory_categories', tenantContext(req))
      .find(filter).sort({ name: 1 }).limit(200).select('-__v').lean();
    return ok(res, docs);
  } catch (err) { console.error('[inventory/categories GET]', err); return E.serverError(res); }
});

router.post('/categories', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(CategorySchema, req.body);
    if (error) return E.validation(res, error);

    const Categories = tenantModel('inventory_categories', tenantContext(req));
    const existing = await Categories.findOne({ schoolId, name: data.name }).lean();
    if (existing) return E.conflict(res, `A category named '${data.name}' already exists.`);

    const doc = await Categories.create({
      ...data, id: uuidv4(), schoolId, createdBy: userId, updatedBy: userId,
    });
    return created(res, doc.toObject ? doc.toObject() : doc);
  } catch (err) { console.error('[inventory/categories POST]', err); return E.serverError(res); }
});

router.put('/categories/:id', authMiddleware, PLAN, MODGATE, rbac('inventory', 'update', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(CategorySchema), req.body);
    if (error) return E.validation(res, error);

    const doc = await tenantModel('inventory_categories', tenantContext(req)).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...data, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Category not found');
    return ok(res, doc);
  } catch (err) { console.error('[inventory/categories PUT]', err); return E.serverError(res); }
});

router.delete('/categories/:id', authMiddleware, PLAN, MODGATE, rbac('inventory', 'delete', 'manage'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const inUse = await tenantModel('inventory_items', tenantContext(req)).countDocuments({ schoolId, categoryId: req.params.id });
    if (inUse > 0) return E.badRequest(res, `Cannot delete — ${inUse} item(s) still use this category. Reassign or remove them first.`);

    const deleted = await tenantModel('inventory_categories', tenantContext(req)).findOneAndDelete({ id: req.params.id, schoolId });
    if (!deleted) return E.notFound(res, 'Category not found');
    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[inventory/categories DELETE]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   ITEMS
   ══════════════════════════════════════════════════════════════ */
const ITEM_STATUSES = ['active', 'inactive', 'discontinued'];
const ItemSchema = z.object({
  itemCode:     z.string().min(1).max(50).trim(),
  name:         z.string().min(1).max(200).trim(),
  categoryId:   z.string().min(1),
  categoryName: z.string().max(100).optional(), // denormalized, resolved server-side if omitted
  quantity:     z.number().int().min(0).default(0),
  unit:         z.string().max(30).trim().default('pcs'),
  location:     z.string().max(200).optional(), // store/location
  status:       z.enum(ITEM_STATUSES).default('active'),
  // Purchase details — 2026-09, school-requested. Deliberately a single
  // snapshot on the item itself (its most recent/original purchase), not
  // tracked per restock — matches this module's existing "deliberately
  // lightweight" scope (see the file header: no depreciation, no per-
  // batch cost history). A restock via a 'receive' transaction below
  // still only ever moves `quantity`; it never touches these fields.
  purchaseDate:  z.string().optional(),                    // ISO date (YYYY-MM-DD) the item was bought
  origin:        z.enum(PURCHASE_ORIGINS).optional(),      // where it was sourced from — shared list, see utils/purchase-origin.js
  supplier:      z.string().max(200).trim().optional(),    // company/vendor bought from — free text, not a linked entity (by design, for now)
  purchaseValue: z.coerce.number().min(0).optional(),       // what was paid, in the school's own currency (Settings) — no separate currency field here, same convention Finance already uses
  photo:         z.string().optional(),                     // base64 data URI — same pattern as student/staff photos, no separate file storage
});

router.get('/items', authMiddleware, PLAN, MODGATE, rbac('inventory', 'read', 'view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    const _cat = strParam(req.query.categoryId);
    const _st  = strParam(req.query.status);
    if (_cat) filter.categoryId = _cat;
    if (_st)  filter.status     = _st;
    if (req.query.search) {
      const rx = new RegExp(req.query.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ name: rx }, { itemCode: rx }];
    }

    const Items = tenantModel('inventory_items', tenantContext(req));
    const [docs, total] = await Promise.all([
      Items.find(filter).sort({ name: 1 }).skip(skip).limit(limit).select('-__v').lean(),
      Items.countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) { console.error('[inventory/items GET]', err); return E.serverError(res); }
});

router.get('/items/:id', authMiddleware, PLAN, MODGATE, rbac('inventory', 'read', 'view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const doc = await tenantModel('inventory_items', tenantContext(req)).findOne({ id: req.params.id, schoolId }).select('-__v').lean();
    if (!doc) return E.notFound(res, 'Item not found');
    return ok(res, doc);
  } catch (err) { console.error('[inventory/items GET/:id]', err); return E.serverError(res); }
});

router.post('/items', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(ItemSchema, req.body);
    if (error) return E.validation(res, error);

    const ctx = tenantContext(req);
    const Items = tenantModel('inventory_items', ctx);

    const existing = await Items.findOne({ schoolId, itemCode: data.itemCode }).lean();
    if (existing) return E.conflict(res, `An item with code '${data.itemCode}' already exists.`);

    if (!data.categoryName) {
      const category = await tenantModel('inventory_categories', ctx).findOne({ id: data.categoryId, schoolId }).select('name').lean();
      if (!category) return E.badRequest(res, 'Unknown categoryId.');
      data.categoryName = category.name;
    }

    const doc = await Items.create({
      ...data, id: uuidv4(), schoolId, createdBy: userId, updatedBy: userId,
    });
    const plain = doc.toObject ? doc.toObject() : doc;

    AuditService.log({
      action: 'inventory.item_created', actor: req.jwtUser, schoolId,
      target: { type: 'inventory_item', id: plain.id, label: plain.name },
      details: { itemCode: plain.itemCode, categoryName: plain.categoryName, quantity: plain.quantity }, req,
    });

    return created(res, plain);
  } catch (err) { console.error('[inventory/items POST]', err); return E.serverError(res); }
});

router.put('/items/:id', authMiddleware, PLAN, MODGATE, rbac('inventory', 'update', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(patchOf(ItemSchema), req.body);
    if (error) return E.validation(res, error);

    // quantity is server-owned once transactions exist — it only ever
    // moves through the transaction ledger (milestone 2), never a direct
    // field edit, so the historical trail stays trustworthy.
    delete data.quantity;

    const ctx = tenantContext(req);
    if (data.categoryId && !data.categoryName) {
      const category = await tenantModel('inventory_categories', ctx).findOne({ id: data.categoryId, schoolId }).select('name').lean();
      if (!category) return E.badRequest(res, 'Unknown categoryId.');
      data.categoryName = category.name;
    }

    const doc = await tenantModel('inventory_items', ctx).findOneAndUpdate(
      { id: req.params.id, schoolId },
      { $set: { ...data, updatedBy: userId, updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!doc) return E.notFound(res, 'Item not found');
    return ok(res, doc);
  } catch (err) { console.error('[inventory/items PUT]', err); return E.serverError(res); }
});

router.delete('/items/:id', authMiddleware, PLAN, MODGATE, rbac('inventory', 'delete', 'manage'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const ctx = tenantContext(req);

    const hasHistory = await tenantModel('inventory_transactions', ctx).countDocuments({ schoolId, itemId: req.params.id });
    if (hasHistory > 0) {
      return E.badRequest(res, 'This item has recorded stock transactions and cannot be deleted — set its status to discontinued instead.');
    }

    const deleted = await tenantModel('inventory_items', ctx).findOneAndDelete({ id: req.params.id, schoolId });
    if (!deleted) return E.notFound(res, 'Item not found');

    AuditService.log({
      action: 'inventory.item_deleted', actor: req.jwtUser, schoolId,
      target: { type: 'inventory_item', id: req.params.id, label: deleted.name }, req,
    });

    return ok(res, { id: req.params.id, deleted: true });
  } catch (err) { console.error('[inventory/items DELETE]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   STOCK TRANSACTIONS — the movement ledger. Append-only: no PUT,
   no DELETE. A mistake is corrected with an offsetting adjustment,
   never by editing or removing the original entry.
   ══════════════════════════════════════════════════════════════ */
const TXN_TYPES    = ['receive', 'issue', 'return', 'adjustment'];
const SIGN_BY_TYPE  = { receive: 1, issue: -1, return: 1 }; // adjustment's sign comes from `direction` instead

const TransactionSchema = z.object({
  itemId:    z.string().min(1),
  type:      z.enum(TXN_TYPES),
  quantity:  z.number().int().positive(),
  direction: z.enum(['increase', 'decrease']).optional(), // required only for type:'adjustment'
  reason:    z.string().max(500).optional(),
  date:      z.string().optional(), // ISO date; defaults to today
});

router.get('/transactions', authMiddleware, PLAN, MODGATE, rbac('inventory', 'read', 'view'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    const _item = strParam(req.query.itemId);
    const _type = strParam(req.query.type);
    if (_item) filter.itemId = _item;
    if (_type) filter.type   = _type;

    const _df = strParam(req.query.dateFrom);
    const _dt = strParam(req.query.dateTo);
    if (_df || _dt) {
      filter.date = {};
      if (_df) filter.date.$gte = _df;
      if (_dt) filter.date.$lte = _dt;
    }

    const Txns = tenantModel('inventory_transactions', tenantContext(req));
    const [docs, total] = await Promise.all([
      Txns.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Txns.countDocuments(filter),
    ]);
    return ok(res, docs, paginate(page, limit, total));
  } catch (err) { console.error('[inventory/transactions GET]', err); return E.serverError(res); }
});

router.post('/transactions', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'transact'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(TransactionSchema, req.body);
    if (error) return E.validation(res, error);

    let sign;
    if (data.type === 'adjustment') {
      if (!data.direction) return E.badRequest(res, "direction ('increase' or 'decrease') is required for adjustment transactions");
      if (!data.reason?.trim()) return E.badRequest(res, 'A reason is required for adjustment transactions');
      sign = data.direction === 'increase' ? 1 : -1;
    } else {
      sign = SIGN_BY_TYPE[data.type];
    }
    const delta = sign * data.quantity;

    const ctx   = tenantContext(req);
    const Items = tenantModel('inventory_items', ctx);

    const item = await Items.findOne({ id: data.itemId, schoolId }).select('name unit quantity').lean();
    if (!item) return E.badRequest(res, 'Unknown itemId.');

    // Atomic $inc with a guard condition — avoids a lost-update race
    // between two concurrent transactions on the same item (both reading
    // the same starting quantity, one silently overwriting the other's
    // decrement). The guard (quantity >= -delta) only bites for negative
    // deltas (issue / decrease-adjustment); it's always satisfied for
    // positive ones, so receive/return/increase never get blocked here.
    const updatedItem = await Items.findOneAndUpdate(
      { id: data.itemId, schoolId, quantity: { $gte: -delta } },
      { $inc: { quantity: delta }, $set: { updatedAt: new Date().toISOString() } },
      { new: true }
    ).lean();
    if (!updatedItem) {
      return E.badRequest(res, `Insufficient stock — only ${item.quantity} ${item.unit} available.`);
    }

    let doc;
    try {
      doc = await tenantModel('inventory_transactions', ctx).create({
        id: uuidv4(), schoolId,
        itemId: data.itemId, itemName: item.name,
        type: data.type, quantity: data.quantity, delta,
        direction: data.type === 'adjustment' ? data.direction : undefined,
        reason: data.reason ?? '',
        date: data.date || new Date().toISOString().slice(0, 10),
        performedBy: userId, createdAt: new Date().toISOString(),
      });
    } catch (ledgerErr) {
      // The item quantity already moved (atomically, above) but the
      // ledger entry explaining it failed to write — roll the quantity
      // back rather than leave an unexplained change with no audit
      // trail. A full multi-document Mongo transaction (see
      // report-cards.js's snapshot writes for that pattern) would avoid
      // needing this rollback at all, but brings session-lifecycle and
      // standalone-MongoDB-fallback complexity this module's "keep V1
      // lightweight" mandate doesn't justify for what's a rare failure
      // window between two sequential writes — not the concurrency race,
      // which the $inc guard above already owns on its own.
      await Items.updateOne({ id: data.itemId, schoolId }, { $inc: { quantity: -delta } });
      throw ledgerErr;
    }
    const plain = doc.toObject ? doc.toObject() : doc;

    AuditService.log({
      action: 'inventory.transaction_recorded', actor: req.jwtUser, schoolId,
      target: { type: 'inventory_item', id: data.itemId, label: item.name },
      details: { type: data.type, quantity: data.quantity, delta, resultingQuantity: updatedItem.quantity, reason: data.reason },
      ...(data.type === 'adjustment' ? { severity: 'warn' } : {}), req,
    });

    return created(res, plain);
  } catch (err) { console.error('[inventory/transactions POST]', err); return E.serverError(res); }
});

/* ══════════════════════════════════════════════════════════════
   REQUISITIONS + PROCUREMENT
   Requisitions reuse the same configurable Workflow Engine already
   used by Leave/Payroll approval — no bespoke chain logic here, see
   server/utils/workflow-config.js. "Procurement" per the module spec
   ("not another inventory module... the final approval role") is just
   the LAST configured step; there is no separate procurement collection
   or route file. Once a requisition clears every step it becomes
   'approved' and is ready for /fulfill, which is the actual "Receive
   Stock → Inventory Updated" action — a normal 'receive' transaction
   tagged with the requisition it fulfilled.
   ══════════════════════════════════════════════════════════════ */
const REQ_MIN_STEPS = 1; // schools may configure as few as one approver (e.g. just "Procurement")

const RequisitionSchema = z.object({
  itemId:        z.string().optional(),        // omit for a brand-new item not yet in the catalogue
  itemName:      z.string().max(200).optional(), // free-text label when itemId is omitted; denormalized when present
  // Reported directly 2026-10-27: raising a brand-new item request had no
  // way to say what CATEGORY it belongs to — the field was fetched and
  // handed to the form but never actually wired up. For an existing item
  // its category is already known (inventory_items.categoryId); this is
  // only meaningful when itemId is omitted, same denormalization pattern
  // as departmentId/departmentName below.
  categoryId:    z.string().optional(),
  categoryName:  z.string().max(100).optional(),
  departmentId:  z.string().optional(),
  departmentName: z.string().max(150).optional(),
  description:   z.string().min(1).max(1000),
  quantity:      z.number().int().positive(),
  unit:          z.string().max(30).trim().default('pcs'),
  // v5.332.0, only while the school has full finance on: utils/purchase-requests.js
  estimatedCost: z.number().min(0).max(1e12).nullish(), // for the whole quantity
  budgetId:      z.string().max(60).nullish(),
});

/* What the request form may ask for. Budget names only, no amounts. */
router.get('/requisitions/finance-options', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'requisition'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    if (!await isFullFinance(schoolId)) return ok(res, { on: false, budgets: [] });
    const budgets = await tenantModel('budgets', tenantContext(req)).find({ schoolId, kind: 'activity', active: { $ne: false } }).sort({ name: 1 }).select('id name -_id').lean();
    return ok(res, { on: true, budgets });
  } catch (err) { console.error('[inventory/requisitions/finance-options GET]', err); return E.serverError(res); }
});

router.get('/requisitions/workflow-config', authMiddleware, PLAN, MODGATE, rbac('inventory', 'update', 'workflow'), async (req, res) => {
  try {
    const { schoolId } = req.jwtUser;
    const config = await getWorkflowConfig(tenantContext(req), schoolId, REQ_WORKFLOW_KEY);
    return ok(res, config || { schoolId, workflowKey: REQ_WORKFLOW_KEY, steps: [], notifyOnly: [] });
  } catch (err) { console.error('[inventory/requisitions/workflow-config GET]', err); return E.serverError(res); }
});

router.put('/requisitions/workflow-config', authMiddleware, PLAN, MODGATE, rbac('inventory', 'update', 'workflow'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { steps, notifyOnly } = req.body;
    const doc = await saveWorkflowConfig(tenantContext(req), schoolId, REQ_WORKFLOW_KEY, { steps, notifyOnly }, userId, REQ_MIN_STEPS);
    return ok(res, doc);
  } catch (err) {
    if (err.statusCode === 400) return E.badRequest(res, err.message);
    console.error('[inventory/requisitions/workflow-config PUT]', err);
    return E.serverError(res);
  }
});

router.get('/requisitions', authMiddleware, PLAN, MODGATE, rbac('inventory', 'read', 'requisition'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { page, limit, skip } = parsePagination(req.query);

    const filter = { schoolId };
    const _status = strParam(req.query.status);
    if (_status) filter.status = _status;

    // Self-scope to the caller's own requisitions unless they also hold
    // broader inventory access — a requester sees their own requests,
    // not the whole school's queue. Same hasPermission()-based scoping
    // pattern already used by library/hostel/transport's self-view routes.
    const canSeeAll = await hasPermission(req, 'inventory', 'read', 'view');
    if (!canSeeAll) filter.requesterId = userId;

    const Reqs = tenantModel('inventory_requisitions', tenantContext(req));
    const [docs, total] = await Promise.all([
      Reqs.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
      Reqs.countDocuments(filter),
    ]);

    // Self-heal existing records written before the POST /requisitions fix
    // above: every requisition raised while req.jwtUser.name was (always)
    // undefined got requesterName permanently baked in as ''. Resolve those
    // in-memory for display rather than leaving the requester blank
    // forever — read-only, nothing is written back here, so this can't
    // race with anything. Same pattern as hr.js's GET /leave.
    const blank = docs.filter(d => !d.requesterName && d.requesterId);
    if (blank.length) {
      const ids = [...new Set(blank.map(d => d.requesterId))];
      const users = await tenantModel('users', tenantContext(req))
        .find({ id: { $in: ids }, schoolId }).select('id name').lean();
      const nameById = Object.fromEntries(users.map(u => [u.id, u.name]));
      for (const d of blank) {
        if (nameById[d.requesterId]) d.requesterName = nameById[d.requesterId];
      }
    }

    const seesBudgets = docs.some(d => d.budgetId) && (isAdmin(req.jwtUser) || await hasExplicitSubGrant(req, 'finance', 'budgets', 'read'));
    return ok(res, await withBudget({ ...tenantContext(req), schoolId }, docs, { userId, seesBudgets }), paginate(page, limit, total));
  } catch (err) { console.error('[inventory/requisitions GET]', err); return E.serverError(res); }
});

router.post('/requisitions', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'requisition'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const { data, error } = _validate(RequisitionSchema, req.body);
    if (error) return E.validation(res, error);

    const ctx = tenantContext(req);
    if (data.itemId && !data.itemName) {
      const item = await tenantModel('inventory_items', ctx).findOne({ id: data.itemId, schoolId }).select('name unit').lean();
      if (!item) return E.badRequest(res, 'Unknown itemId.');
      data.itemName = item.name;
      if (!req.body.unit) data.unit = item.unit;
    }
    if (data.categoryId && !data.categoryName) {
      const category = await tenantModel('inventory_categories', ctx).findOne({ id: data.categoryId, schoolId }).select('name').lean();
      if (category) data.categoryName = category.name;
    }
    if (data.departmentId && !data.departmentName) {
      const dept = await tenantModel('departments', ctx).findOne({ id: data.departmentId, schoolId }).select('name').lean();
      if (dept) data.departmentName = dept.name;
    }

    const { estimatedCost, budgetId, ...request } = data;
    const inFinance = await isFullFinance(schoolId);
    if (!inFinance && (estimatedCost || budgetId)) return E.badRequest(res, 'Costs and budgets are not switched on for this school');
    if (budgetId && !await tenantModel('budgets', ctx).exists({ schoolId, id: budgetId, kind: 'activity', active: { $ne: false } })) return E.badRequest(res, 'Choose one of the open budgets');

    // Reported directly 2026-10-27: every requisition ever raised had
    // requesterName permanently baked in as '' — req.jwtUser has no
    // `name` claim at all (userId, schoolId, role, roles, email, …),
    // so this always evaluated to undefined. Same bug, same fix shape
    // as hr.js's leave_requests (see that file's POST /leave) —
    // resolve the real display name from the users collection instead.
    const requester = await tenantModel('users', ctx).findOne({ id: userId, schoolId }).select('name').lean();

    const config = await getWorkflowConfig(ctx, schoolId, REQ_WORKFLOW_KEY);

    const doc = await tenantModel('inventory_requisitions', ctx).create({
      ...request, ...(inFinance ? { inFinance: true, estimatedCost: estimatedCost ?? null, budgetId: budgetId || null, expenseId: null } : {}), id: uuidv4(), schoolId,
      requesterId: userId, requesterName: requester?.name || '',
      status: 'pending', currentStepOrder: config ? 1 : null,
      createdBy: userId, createdAt: new Date().toISOString(),
    });
    const plain = doc.toObject ? doc.toObject() : doc;

    AuditService.log({
      action: 'inventory.requisition_raised', actor: req.jwtUser, schoolId,
      target: { type: 'inventory_requisition', id: plain.id, label: plain.itemName ?? plain.description },
      details: { quantity: plain.quantity, unit: plain.unit }, req,
    });

    if (config) await _notifyStep(req, config.steps[0], plain);

    return created(res, plain);
  } catch (err) { console.error('[inventory/requisitions POST]', err); return E.serverError(res); }
});

function _requisitionSummary(doc) {
  return `Requisition — ${doc.quantity} ${doc.unit} of ${doc.itemName ?? doc.description}, requested by ${doc.requesterName || 'a staff member'}.`;
}

/* In-app system message to the resolved step's eligible approvers —
   best-effort, never blocks the request itself. Same primitive hr.js's
   leave-approval chain already uses (_sendSystemMessage → the messages
   collection), not a new notification channel. */
async function _sendSystemMessage(req, recipientUserId, subject, body) {
  const { schoolId, userId: senderId } = req.jwtUser;
  await createSystemMessage({
    ctx: tenantContext(req), schoolId, eventKey: 'inventory_requisition', senderId,
    recipientUserId, subject, body,
    coalesceKey: `inventory_requisition:${recipientUserId}:${subject}`,
  });
}

async function _notifyStep(req, step, doc) {
  try {
    const { schoolId } = req.jwtUser;
    const eligible = await resolveStep(tenantContext(req), schoolId, step);
    for (const u of eligible) await _sendSystemMessage(req, u.id, 'Inventory requisition pending your approval', _requisitionSummary(doc));
  } catch (err) { console.error('[inventory/requisitions notify]', err); }
}

/* PATCH /api/inventory/requisitions/:id/advance — approve/reject the
   current chain step. Same shape as hr.js's /leave/:id/advance: no
   rbac() gate here at all — eligibility to act IS being a resolved
   approver for this specific step, a different (narrower, per-instance)
   authorization mechanism than a module-level RBAC grant. */
router.patch('/requisitions/:id/advance', authMiddleware, async (req, res) => { // rbac: workflow-step approver check below
  try {
    const { schoolId, userId, role, email: actorEmail } = req.jwtUser;
    const { status, notes } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return E.badRequest(res, 'status must be "approved" or "rejected"');
    }
    if (status === 'rejected' && !notes?.trim()) {
      return E.badRequest(res, 'A reason is required to reject a requisition');
    }

    const ctx  = tenantContext(req);
    const Reqs = tenantModel('inventory_requisitions', ctx);
    const existing = await Reqs.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Requisition not found');
    if (existing.status !== 'pending') return E.badRequest(res, 'This requisition has already been resolved');

    const config = await getWorkflowConfig(ctx, schoolId, REQ_WORKFLOW_KEY);
    if (!config) return E.badRequest(res, 'No approval chain is configured for this school');

    const stepOrder = existing.currentStepOrder;
    if (!stepOrder || stepOrder > config.steps.length) {
      return E.badRequest(res, 'This requisition is not at a configurable chain step');
    }
    const step = config.steps.find(s => s.order === stepOrder);
    if (!step) return E.serverError(res);

    const eligible = await resolveStep(ctx, schoolId, step);
    if (!eligible.some(u => u.id === userId)) {
      return res.status(403).json({ success: false, error: { code: 'FORBIDDEN', message: 'You are not an approver at this step' } });
    }

    const resolvedRoleLabel = await resolveAssigneeLabel(ctx, schoolId, step.assigneeType, step.assigneeValue);
    const actor = { userId, role, email: actorEmail };

    if (status === 'rejected') {
      const doc = await Reqs.findOneAndUpdate(
        { id: req.params.id, schoolId },
        { $set: { status: 'rejected', resolvedBy: userId, resolvedAt: new Date().toISOString(), notes: notes ?? '' } },
        { new: true }
      ).lean();
      AuditService.log({
        action: 'inventory.requisition_step_rejected', actor, schoolId,
        target: { type: 'inventory_requisition', id: doc.id },
        details: { comment: notes ?? '', stepOrder, resolvedRoleLabel }, req,
      });
      return ok(res, doc);
    }

    const nextStepOrder = stepOrder + 1;
    const clearedChain  = nextStepOrder > config.steps.length;
    const doc = await Reqs.findOneAndUpdate(
      { id: req.params.id, schoolId },
      clearedChain
        ? { $set: { status: 'approved', currentStepOrder: nextStepOrder, resolvedBy: userId, resolvedAt: new Date().toISOString() } }
        : { $set: { currentStepOrder: nextStepOrder } },
      { new: true }
    ).lean();

    AuditService.log({
      action: 'inventory.requisition_step_approved', actor, schoolId,
      target: { type: 'inventory_requisition', id: doc.id },
      details: { comment: notes ?? '', stepOrder, resolvedRoleLabel, clearedChain }, req,
    });

    if (!clearedChain) {
      const nextStep = config.steps.find(s => s.order === nextStepOrder);
      if (nextStep) await _notifyStep(req, nextStep, doc);
    }

    return ok(res, doc);
  } catch (err) { console.error('[inventory/requisitions PATCH advance]', err); return E.serverError(res); }
});

/* POST /api/inventory/requisitions/:id/fulfill — "Receive Stock →
   Inventory Updated": creates the actual receive transaction against
   the linked item once the requisition has cleared its full approval
   chain. Gated by the same permission needed to record ANY stock
   transaction (fulfilling one IS creating a receive transaction), not
   tied to the workflow chain itself — the chain decides who APPROVES a
   request, a separate operational permission decides who can actually
   move physical stock. */
router.post('/requisitions/:id/fulfill', authMiddleware, PLAN, MODGATE, rbac('inventory', 'create', 'transact'), async (req, res) => {
  try {
    const { schoolId, userId } = req.jwtUser;
    const ctx  = tenantContext(req);
    const Reqs = tenantModel('inventory_requisitions', ctx);

    const existing = await Reqs.findOne({ id: req.params.id, schoolId }).lean();
    if (!existing) return E.notFound(res, 'Requisition not found');
    if (existing.status !== 'approved') return E.badRequest(res, 'Only an approved requisition can be fulfilled');

    // A requisition raised for a brand-new item (no itemId at creation)
    // must be linked to a real catalogue item at fulfillment time —
    // either one just created via POST /items, or an existing one.
    // `newItem` makes it from the request itself, so nothing is typed twice (v5.332.0).
    let itemId = existing.itemId || strParam(req.body.itemId), madeId = null;
    if (!itemId && req.body.newItem) {
      if (!await hasPermission(req, 'inventory', 'create', 'manage')) return E.forbidden(res, 'Your role may not add stock items. Ask someone who can, then receive it');
      const { data, error } = _validate(ItemSchema.pick({ itemCode: true, categoryId: true }), { ...req.body.newItem, categoryId: strParam(req.body.newItem.categoryId) || existing.categoryId });
      if (error) return E.validation(res, error);
      const Items = tenantModel('inventory_items', ctx), name = (existing.itemName || existing.description).trim().slice(0, 200);
      const [category, code, twin] = await Promise.all([
        tenantModel('inventory_categories', ctx).findOne({ id: data.categoryId, schoolId }).select('name').lean(),
        Items.findOne({ schoolId, itemCode: data.itemCode }).select('name').lean(),
        Items.findOne({ schoolId, name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('itemCode').lean(),
      ]);
      if (!category) return E.badRequest(res, 'Choose a category for the new item');
      if (code) return E.conflict(res, `Code ${data.itemCode} is already used by ${code.name}`);
      if (twin) return E.conflict(res, `${name} is already a stock item (${twin.itemCode}). Choose it from the list instead`);
      madeId = itemId = uuidv4();
      await Items.create({ id: madeId, schoolId, itemCode: data.itemCode, name, categoryId: data.categoryId, categoryName: category.name, quantity: 0, unit: existing.unit || 'pcs', status: 'active', createdBy: userId, updatedBy: userId });
    }
    if (!itemId) return E.badRequest(res, 'itemId is required — link this requisition to a catalogue item before fulfilling.');

    const Items = tenantModel('inventory_items', ctx);
    const item  = await Items.findOne({ id: itemId, schoolId }).select('name unit quantity').lean();
    if (!item) return E.badRequest(res, 'Unknown itemId.');

    const now = new Date().toISOString();

    // Claim the requisition FIRST, atomically — this guard is what actually
    // prevents two concurrent /fulfill calls (a double-click, or a client
    // retry after a slow response) from both passing the plain status
    // check above and both receiving stock. Before this fix, the status
    // write at the end of this route had no guard of its own (just
    // `{id, schoolId}`), so two racing requests could both increment the
    // item's quantity and both write a 'receive' transaction for the same
    // requisition — a real double-count, not a cosmetic duplicate. Same
    // $gte/$gt-guard idiom POST /transactions already uses above, applied
    // to `status` instead of `quantity`: whichever write lands first flips
    // approved -> fulfilled and gets the doc back; every other concurrent
    // request gets null and is rejected before touching stock at all.
    const claimed = await Reqs.findOneAndUpdate(
      { id: req.params.id, schoolId, status: 'approved' },
      { $set: { status: 'fulfilled', itemId, itemName: item.name, fulfilledBy: userId, fulfilledAt: now } },
      { new: true }
    ).lean();
    if (!claimed) {
      if (madeId) await Items.deleteOne({ id: madeId, schoolId, quantity: 0 }); // someone else received it first
      return E.badRequest(res, 'This requisition was already fulfilled (or is no longer approved) — refresh and check its current status.');
    }

    const delta = existing.quantity;
    const updatedItem = await Items.findOneAndUpdate(
      { id: itemId, schoolId },
      { $inc: { quantity: delta }, $set: { updatedAt: now } },
      { new: true }
    ).lean();

    let txnDoc;
    try {
      txnDoc = await tenantModel('inventory_transactions', ctx).create({
        id: uuidv4(), schoolId,
        itemId, itemName: item.name,
        type: 'receive', quantity: existing.quantity, delta,
        reason: `Requisition ${existing.id} fulfilled`,
        requisitionId: existing.id,
        date: now.slice(0, 10),
        performedBy: userId, createdAt: now,
      });
    } catch (ledgerErr) {
      // Compensate BOTH the stock increment above AND the requisition claim
      // — a requisition whose stock move failed to log must not be left
      // stuck 'fulfilled' with no way to retry (the claim guard above only
      // matches status:'approved'), and the item's quantity must not stay
      // inflated for a receipt that was never actually logged.
      await Items.updateOne({ id: itemId, schoolId }, { $inc: { quantity: -delta } });
      await Reqs.updateOne(
        { id: req.params.id, schoolId },
        { $set: { status: 'approved' }, $unset: { fulfilledBy: '', fulfilledAt: '' } }
      );
      throw ledgerErr;
    }

    AuditService.log({
      action: 'inventory.requisition_fulfilled', actor: req.jwtUser, schoolId,
      target: { type: 'inventory_requisition', id: claimed.id, label: item.name },
      details: { quantity: existing.quantity, transactionId: txnDoc.id, resultingQuantity: updatedItem.quantity }, req,
    });

    return ok(res, claimed);
  } catch (err) { console.error('[inventory/requisitions POST /:id/fulfill]', err); return E.serverError(res); }
});

module.exports = router;
