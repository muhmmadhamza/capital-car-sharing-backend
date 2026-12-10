const router = require('express').Router();
const c = require('../controllers/customer.controller');
const { authenticate, authorize } = require('../middleware/auth');
const { requireVerifiedCustomer } = require('../middleware/requireVerifiedCustomer');
const { bookingLimiter } = require('../middleware/rateLimit');
const validate = require('../middleware/validate');
const rules = require('../validators');
const payments = require('../controllers/payment.controller');
const paymentRules = require('../validators/payment');
const { paymentLimiter } = require('../middleware/rateLimit');

router.use(authenticate, authorize('customer'));

router.get('/me', c.getMe);
router.put('/me', validate(rules.profile), c.updateMe);
// Reservations (booking). Creating one needs an APPROVED customer, checked here on the server on every request.
router.get('/me/reservations', c.getReservations);
router.post('/me/reservations/quote', bookingLimiter, validate(rules.reservationInput), c.quoteReservation);
router.post('/me/reservations', bookingLimiter, requireVerifiedCustomer, validate(rules.reservationInput), c.createReservation);
router.get('/me/reservations/:id', validate(rules.idParam()), c.getReservation);
router.post('/me/reservations/:id/cancel', validate(rules.idParam()), validate(rules.reasonBody), c.cancelReservation);

// Payments. Amounts are always calculated on the server; ownership is checked in the service.
router.get('/me/reservations/:id/payment-options', validate(rules.idParam()), payments.options);
router.post('/me/reservations/:id/payments', paymentLimiter, validate(rules.idParam()), validate(paymentRules.initiate), payments.initiate);
router.get('/me/payments', validate(paymentRules.list), payments.history);
router.get('/me/payments/:id', validate(rules.idParam()), payments.detail);
router.post('/me/payments/:id/capture', paymentLimiter, validate(rules.idParam()), payments.capture);
router.post('/me/payments/:id/verify', paymentLimiter, validate(rules.idParam()), payments.verify);
router.post('/me/payments/:id/cancel', paymentLimiter, validate(rules.idParam()), payments.cancel);

module.exports = router;
