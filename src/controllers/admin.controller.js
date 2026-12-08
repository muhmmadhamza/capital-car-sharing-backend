const asyncHandler = require('../utils/asyncHandler');
const { success } = require('../utils/response');
const adminService = require('../services/admin.service');
const carService = require('../services/car.service');
const reservationService = require('../services/reservation.service');

exports.dashboard = asyncHandler(async (_req, res) => success(res, await adminService.dashboard()));

exports.partners = asyncHandler(async (req, res) => {
  const { partners, meta } = await adminService.listPartners(req.query);
  success(res, { partners }, 200, meta);
});

exports.cars = asyncHandler(async (req, res) => {
  const { cars, meta } = await carService.listAllCars(req.query);
  success(res, { cars }, 200, meta);
});

exports.reservations = asyncHandler(async (req, res) => {
  const { reservations, meta } = await reservationService.listForAdmin(req.query);
  success(res, { reservations }, 200, meta);
});

exports.reservationStats = asyncHandler(async (_req, res) => {
  success(res, { stats: await reservationService.statsForAdmin() });
});

exports.reservation = asyncHandler(async (req, res) => {
  success(res, { reservation: await reservationService.getForAdmin(Number(req.params.id)) });
});

// The admin id comes from the session. Transitions are validated by the same rules as everyone else's.
exports.setReservationStatus = asyncHandler(async (req, res) => {
  const actor = { id: req.user.id, role: 'admin' };
  success(res, { reservation: await reservationService.changeStatus(actor, Number(req.params.id), req.body.status, req.body.reason) });
});

// Approve / reject / cancel are thin entry points: each only fixes the target status. The admin id comes from the session,
// and changeStatus() does the locking, rule check, update and history row in one transaction.
const adminTransition = (to) =>
  asyncHandler(async (req, res) => {
    const actor = { id: req.user.id, role: 'admin' };
    success(res, { reservation: await reservationService.changeStatus(actor, Number(req.params.id), to, (req.body || {}).reason) });
  });
exports.approveReservation = adminTransition('confirmed');
exports.rejectReservation = adminTransition('rejected');
exports.cancelReservation = adminTransition('cancelled');

exports.reservationHistory = asyncHandler(async (req, res) => {
  success(res, { history: await reservationService.historyForAdmin(Number(req.params.id)) });
});

const carAction = (status) =>
  asyncHandler(async (req, res) => {
    success(res, { car: await carService.setApprovalStatus(Number(req.params.id), status) });
  });
exports.approveCar = carAction('approved');
exports.rejectCar = carAction('rejected');
exports.suspendCar = carAction('suspended');

const partnerAction = (status) =>
  asyncHandler(async (req, res) => {
    success(res, { partner: await adminService.setPartnerStatus(Number(req.params.id), status) });
  });
exports.suspendPartner = partnerAction('suspended');
exports.activatePartner = partnerAction('active');
