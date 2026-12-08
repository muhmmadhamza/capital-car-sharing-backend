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
