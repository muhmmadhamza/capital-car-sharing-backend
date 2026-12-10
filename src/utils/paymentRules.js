// Pure money rules: no database, no network, no clock. All arithmetic is in integer cents.

const toCents = (n) => Math.round(Number(n) * 100);
const fromCents = (c) => c / 100;
const money = (n) => (toCents(n) / 100).toFixed(2);

const PURPOSES = ['deposit', 'full', 'balance'];
const METHODS = ['paypal', 'card', 'apple_pay'];
const STATUSES = ['pending', 'successful', 'failed', 'cancelled'];

// Booking statuses in which each kind of payment may be taken. Nothing is charged for a booking the partner has not
// accepted yet, because refunds are not part of this module yet.
const PAYABLE_IN = { deposit: ['confirmed'], full: ['confirmed'], balance: ['confirmed', 'completed'] };

/**
 * unpaid | partially_paid | paid | partially_refunded | refunded, from the money actually captured and returned.
 * A booking that had money returned reports the refund state, because that is the newest fact about it.
 */
function bookingPaymentStatus(total, paid, refunded = 0) {
  if (toCents(paid) <= 0) return 'unpaid';
  if (toCents(refunded) > 0) return toCents(refunded) >= toCents(paid) ? 'refunded' : 'partially_refunded';
  return toCents(paid) >= toCents(total) ? 'paid' : 'partially_paid';
}

/** none | partially_refunded | refunded for ONE successful payment. */
function paymentRefundState(amount, refunded) {
  if (toCents(refunded) <= 0) return 'none';
  return toCents(refunded) >= toCents(amount) ? 'refunded' : 'partially_refunded';
}

/**
 * How much may be refunded now. `requested` undefined = everything still refundable.
 * { ok, amount } or { ok: false, status: 409|422, message }. Never allows more than was captured.
 */
function refundAmount({ paymentAmount, refunded, requested }) {
  const left = toCents(paymentAmount) - toCents(refunded);
  if (left <= 0) return { ok: false, status: 409, message: 'This payment has already been fully refunded' };
  if (requested === undefined || requested === null) return { ok: true, amount: fromCents(left) };
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0 || Math.abs(requested * 100 - Math.round(requested * 100)) > 1e-6) {
    return { ok: false, status: 422, message: 'The refund amount must be a positive amount with at most 2 decimals' };
  }
  if (toCents(requested) > left) return { ok: false, status: 422, message: `The refund cannot be more than the ${money(fromCents(left))} still refundable on this payment` };
  return { ok: true, amount: fromCents(toCents(requested)) };
}

/**
 * The platform's commission returned with a refund, in proportion and cumulative, so the commission refunded over all
 * refunds of a payment never exceeds, and for a full refund exactly equals, the commission taken on it.
 */
function platformFeeRefundFor({ fee, paymentAmount, refundedBefore, feeRefundedBefore, amount, enabled = true }) {
  if (!enabled || toCents(fee) <= 0) return 0;
  const due = Math.round((toCents(fee) * (toCents(refundedBefore) + toCents(amount))) / toCents(paymentAmount));
  const cents = Math.min(Math.max(due - toCents(feeRefundedBefore), 0), toCents(amount), toCents(fee) - toCents(feeRefundedBefore));
  return fromCents(Math.max(cents, 0));
}

/** { ok, amount } or { ok: false, message } for one kind of payment. The browser never supplies an amount. */
function amountFor(purpose, { total, paid, status, depositPercent }) {
  const no = (message) => ({ ok: false, message });
  if (!PURPOSES.includes(purpose)) return no('Unknown payment type');
  if (!PAYABLE_IN[purpose].includes(status)) {
    return no(status === 'pending' ? 'This booking can be paid once it has been confirmed' : `A ${status} booking cannot take this payment`);
  }
  const totalC = toCents(total);
  const paidC = toCents(paid);
  if (totalC <= 0) return no('This booking has nothing to pay');
  if (paidC >= totalC) return no('This booking is already fully paid');
  if (purpose === 'balance') {
    return paidC > 0 ? { ok: true, amount: fromCents(totalC - paidC) } : no('There is no earlier payment, so pay a deposit or the full amount');
  }
  if (paidC > 0) return no('A payment has already been made. Pay the remaining balance instead');
  if (purpose === 'full') return { ok: true, amount: fromCents(totalC) };
  if (!depositPercent) return no('Deposit payments are not offered');
  const deposit = Math.round((totalC * depositPercent) / 100);
  return deposit > 0 && deposit < totalC ? { ok: true, amount: fromCents(deposit) } : no('A deposit is not possible for this amount');
}

/**
 * What the platform is owed from the whole booking: the commission already stored on the reservation, plus the service
 * fee / tax when configured to stay with the platform. Refuses to guess when a recipient has not been decided.
 */
function platformShare({ commissionAmount, serviceFeeAmount, taxAmount }, { serviceFeeRecipient, taxRecipient }) {
  let cents = toCents(commissionAmount || 0);
  for (const [amount, recipient, label] of [[serviceFeeAmount, serviceFeeRecipient, 'service fee'], [taxAmount, taxRecipient, 'tax']]) {
    if (toCents(amount || 0) === 0) continue;
    if (!recipient) return { ok: false, message: `Payments are not available for this booking yet: who receives the ${label} has not been configured` };
    if (recipient === 'platform') cents += toCents(amount);
  }
  return { ok: true, amount: fromCents(cents) };
}

/**
 * The platform's part of ONE payment. Computed cumulatively, so the parts of a deposit and a balance always add up to
 * exactly the booking's share: no cent is lost or taken twice.
 */
function platformFeeFor({ share, total, paid, amount, feesTaken }) {
  const totalC = toCents(total);
  const dueByNow = Math.round((toCents(share) * Math.min(toCents(paid) + toCents(amount), totalC)) / totalC);
  return fromCents(Math.min(Math.max(dueByNow - toCents(feesTaken), 0), toCents(amount)));
}

/**
 * 3-D Secure result of a card order, following PayPal's recommended actions. Returns false when the payment must not
 * be captured.
 */
function cardAuthenticationAllows(authenticationResult) {
  if (!authenticationResult) return true; // authentication was not required
  const liability = authenticationResult.liabilityShift;
  const secure = authenticationResult.threeDSecure || {};
  if (liability === 'UNKNOWN') return false;
  if (secure.enrollmentStatus === 'Y') return ['Y', 'A'].includes(secure.authenticationStatus);
  return true;
}

module.exports = { toCents, fromCents, money, PURPOSES, METHODS, STATUSES, PAYABLE_IN, bookingPaymentStatus, paymentRefundState, refundAmount, platformFeeRefundFor, amountFor, platformShare, platformFeeFor, cardAuthenticationAllows };
