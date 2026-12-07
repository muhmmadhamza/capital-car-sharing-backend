const router = require('express').Router();
const c = require('../controllers/adminCustomer.controller');
const validate = require('../middleware/validate');
const baseRules = require('../validators');
const rules = require('../validators/adminCustomer');

// Mounted by admin.routes.js at /api/admin/customers, AFTER its authenticate + authorize('admin'),
// so every route here is admin-only. Customers and partners receive 403.
const both = (...fns) => (req) => fns.flatMap((f) => f(req));

router.get('/', validate(rules.list), c.list);
router.get('/:id', validate(baseRules.idParam()), c.get);
router.get('/:id/reservations', validate(both(baseRules.idParam(), rules.bookingHistory)), c.reservations);
router.patch('/:id/suspend', validate(both(baseRules.idParam(), rules.suspend)), c.suspend);
router.patch('/:id/activate', validate(both(baseRules.idParam(), rules.reactivate)), c.activate);
router.patch('/:id/reactivate', validate(both(baseRules.idParam(), rules.reactivate)), c.reactivate);

module.exports = router;
