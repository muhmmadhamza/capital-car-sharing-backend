const router = require('express').Router();
const c = require('../controllers/admin.controller');
const { authenticate, authorize } = require('../middleware/auth');
const validate = require('../middleware/validate');
const rules = require('../validators');
const settingsController = require('../controllers/adminSettings.controller');
const { passwordChangeLimiter, uploadLimiter } = require('../middleware/rateLimit');
const { singleImage, verifyImage, handleUploadError } = require('../middleware/upload');
const { passwordChange } = require('../validators/settings');
const reservationRules = require('../validators/adminReservation');
const payments = require('../controllers/payment.controller');
const paymentRules = require('../validators/payment');
const { paymentLimiter } = require('../middleware/rateLimit');

router.use(authenticate, authorize('admin'));

router.get('/dashboard', c.dashboard);
router.use('/customers', require('./adminCustomer.routes')); // list, profile, booking history, suspend / activate / reactivate
router.get('/partners', c.partners);
router.get('/cars', c.cars);
router.get('/reservations', validate(reservationRules.list), c.reservations);
router.get('/reservations/stats', c.reservationStats); // before /:id, which would read "stats" as an id
router.get('/reservations/:id', validate(rules.idParam()), c.reservation);
router.get('/reservations/:id/history', validate(rules.idParam()), c.reservationHistory);
router.patch('/reservations/:id/approve', validate(rules.idParam()), validate(reservationRules.approve), c.approveReservation);
router.patch('/reservations/:id/reject', validate(rules.idParam()), validate(reservationRules.reject), c.rejectReservation);
router.patch('/reservations/:id/cancel', validate(rules.idParam()), validate(reservationRules.cancel), c.cancelReservation);
router.patch('/reservations/:id/status', validate(rules.idParam()), validate(rules.adminStatusChange), c.setReservationStatus);

router.use('/verifications', require('./adminVerification.routes'));

// Payments (read-only here) and the partners' PayPal seller accounts.
router.get('/payments', validate(paymentRules.list), payments.adminList);
router.get('/payments/:id', validate(rules.idParam()), payments.adminDetail);
// Refunds (admin only). The amount is checked against what was captured; the result is confirmed with PayPal.
router.post('/payments/:id/refunds', paymentLimiter, validate(rules.idParam()), validate(paymentRules.refund), payments.refundCreate);
router.get('/refunds', validate(paymentRules.refundList), payments.refundList);
router.get('/refunds/:id', validate(rules.idParam()), payments.refundDetail);
router.post('/refunds/:id/verify', paymentLimiter, validate(rules.idParam()), payments.refundVerify);
// Platform commission and partner earnings: all partners, or ?partnerId=N for one partner's ledger.
router.get('/earnings', validate(paymentRules.earningsList), payments.adminEarnings);
router.get('/partners/:id/paypal', validate(rules.idParam()), payments.sellerGet);
router.post('/partners/:id/paypal/onboarding-link', validate(rules.idParam()), payments.sellerLink);
router.post('/partners/:id/paypal/verify', validate(rules.idParam()), validate(paymentRules.merchant), payments.sellerVerify);

// Settings. Everything here is admin-only (router.use above). Field validation lives in validators/settings.js.
router.get('/settings', settingsController.get);
router.patch('/settings', settingsController.update); // partial update: { general?, booking?, pricing?, notifications? }
router.put('/settings', settingsController.update); // same handler; kept so either verb works
router.post('/settings/logo', uploadLimiter, singleImage, handleUploadError, verifyImage('site'), settingsController.uploadLogo);
router.delete('/settings/logo', settingsController.removeLogo);
router.get('/settings/profile', settingsController.getProfile);
router.patch('/settings/profile', settingsController.updateProfile);
router.put('/settings/password', passwordChangeLimiter, validate((req) => passwordChange(req.body)), settingsController.changePassword);

router.patch('/cars/:id/approve', validate(rules.idParam()), c.approveCar);
router.patch('/cars/:id/reject', validate(rules.idParam()), c.rejectCar);
router.patch('/cars/:id/suspend', validate(rules.idParam()), c.suspendCar);
router.patch('/partners/:id/suspend', validate(rules.idParam()), c.suspendPartner);
router.patch('/partners/:id/activate', validate(rules.idParam()), c.activatePartner);

module.exports = router;
