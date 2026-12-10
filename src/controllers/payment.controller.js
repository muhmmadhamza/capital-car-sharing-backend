const asyncHandler = require('../utils/asyncHandler');
const { success } = require('../utils/response');
const payments = require('../services/payment.service');
const sellers = require('../services/partnerPaypal.service');
const webhooks = require('../services/paymentWebhook.service');

const id = (req) => Number(req.params.id);

// Customer. The customer is always the signed-in user.
exports.options = asyncHandler(async (req, res) => success(res, await payments.options(req.user.id, id(req))));
exports.initiate = asyncHandler(async (req, res) => {
  const out = await payments.initiate(req.user.id, id(req), { purpose: req.body.purpose, method: req.body.method, idempotencyKey: req.get('Idempotency-Key') });
  success(res, out, out.replayed ? 200 : 201);
});
exports.capture = asyncHandler(async (req, res) => success(res, await payments.capture(req.user.id, id(req))));
exports.verify = asyncHandler(async (req, res) => success(res, await payments.verify(req.user.id, id(req))));
exports.cancel = asyncHandler(async (req, res) => success(res, await payments.cancel(req.user.id, id(req))));
exports.history = asyncHandler(async (req, res) => {
  const { payments: rows, meta } = await payments.listForCustomer(req.user.id, req.query);
  success(res, { payments: rows }, 200, meta);
});
exports.detail = asyncHandler(async (req, res) => success(res, await payments.detailForCustomer(req.user.id, id(req))));

// Admin
exports.adminList = asyncHandler(async (req, res) => {
  const { payments: rows, meta } = await payments.listForAdmin(req.query);
  success(res, { payments: rows }, 200, meta);
});
exports.adminDetail = asyncHandler(async (req, res) => success(res, await payments.detailForAdmin(id(req))));
exports.sellerGet = asyncHandler(async (req, res) => success(res, { account: await sellers.get(id(req)) }));
exports.sellerLink = asyncHandler(async (req, res) => success(res, await sellers.onboardingLink(id(req))));
exports.sellerVerify = asyncHandler(async (req, res) => success(res, { account: await sellers.verify(id(req), req.body.merchantId) }));

// PayPal
exports.webhook = asyncHandler(async (req, res) => success(res, await webhooks.handle(req.headers, req.body)));

// Refunds (admin only; the router enforces it). The admin is always the signed-in user.
const refundsService = require('../services/refund.service');
const earningsService = require('../services/earnings.service');
exports.refundCreate = asyncHandler(async (req, res) => {
  const out = await refundsService.initiate(req.user, id(req), { amount: req.body.amount, reason: req.body.reason, idempotencyKey: req.get('Idempotency-Key') });
  success(res, out, out.replayed ? 200 : 201);
});
exports.refundList = asyncHandler(async (req, res) => {
  const { refunds, meta } = await refundsService.list(req.query);
  success(res, { refunds }, 200, meta);
});
exports.refundDetail = asyncHandler(async (req, res) => success(res, await refundsService.detail(id(req))));
exports.refundVerify = asyncHandler(async (req, res) => success(res, await refundsService.verify(id(req))));

// Earnings. A partner reads only their own (partner id comes from the session); the admin reads any.
exports.partnerEarningsSummary = asyncHandler(async (req, res) => success(res, { totals: await earningsService.summary(req.partner.id) }));
exports.partnerEarningsHistory = asyncHandler(async (req, res) => {
  const { entries, meta } = await earningsService.history(req.partner.id, req.query);
  success(res, { entries }, 200, meta);
});
exports.partnerEarningsBookings = asyncHandler(async (req, res) => {
  const { bookings, meta } = await earningsService.byBooking(req.partner.id, req.query);
  success(res, { bookings }, 200, meta);
});
exports.partnerEarningsBooking = asyncHandler(async (req, res) => success(res, await earningsService.forBooking(req.partner.id, id(req))));
exports.adminEarnings = asyncHandler(async (req, res) => {
  const partnerId = req.query.partnerId ? Number(req.query.partnerId) : null;
  const out = { totals: await earningsService.summary(partnerId) };
  if (partnerId) {
    const { entries, meta } = await earningsService.history(partnerId, req.query);
    out.entries = entries;
    return success(res, out, 200, meta);
  }
  success(res, out);
});
