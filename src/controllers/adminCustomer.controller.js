const asyncHandler = require('../utils/asyncHandler');
const { success } = require('../utils/response');
const customers = require('../services/adminCustomer.service');

exports.list = asyncHandler(async (req, res) => {
  const { customers: rows, counts, meta } = await customers.list(req.query);
  success(res, { customers: rows, counts }, 200, meta);
});

exports.get = asyncHandler(async (req, res) => {
  success(res, { customer: await customers.getDetail(Number(req.params.id)) });
});

exports.reservations = asyncHandler(async (req, res) => {
  const { reservations, meta } = await customers.bookingHistory(Number(req.params.id), req.query);
  success(res, { reservations }, 200, meta);
});

// The admin is always the signed-in user (req.user). Nothing about who is acting is read from the body.
const statusAction = (change) =>
  asyncHandler(async (req, res) => {
    success(res, { customer: await change(req.user, Number(req.params.id), req.body && req.body.reason) });
  });

exports.suspend = statusAction(customers.suspend);
exports.activate = statusAction(customers.activate);
exports.reactivate = statusAction(customers.reactivate);
