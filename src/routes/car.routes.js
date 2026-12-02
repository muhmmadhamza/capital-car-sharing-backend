const router = require('express').Router();
const c = require('../controllers/car.controller');
const validate = require('../middleware/validate');
const rules = require('../validators');
const settings = require('../services/settings.service');

// settings.refresh loads the current booking rules before the (synchronous) search validator reads them.
router.get('/', settings.refresh, validate(rules.carSearch), c.list);
router.get('/:id', validate(rules.idParam()), c.get);
router.get('/:id/availability', validate(rules.idParam()), validate(rules.availabilityQuery), c.availability);

module.exports = router;
