const { query } = require('../database/pool');
const email = require('./email.service');
const settings = require('./settings.service');
const { planBookingEmails } = require('../utils/notificationPlan');

// Sends the emails the admin has switched on in Settings > Notifications. Email is the only channel, and it needs an
// SMTP server (SMTP_HOST). Nothing here is simulated: with no SMTP server nothing is sent and that is logged.
//
// Everything runs AFTER the database change is committed, never throws and never delays the response, so a mail
// problem can never fail or roll back a booking. "Accepted by the SMTP server" is not proof of inbox delivery.

async function loadBooking(id) {
  const { rows } = await query(
    `SELECT r.id, r.booking_reference, r.total_price, r.pickup_date, to_char(r.pickup_time, 'HH24:MI') AS pickup_time,
            r.return_date, to_char(r.return_time, 'HH24:MI') AS return_time,
            c.make, c.model,
            cu.name AS customer_name, cu.email AS customer_email,
            pu.name AS partner_name, pu.email AS partner_email,
            (SELECT h.reason FROM reservation_status_history h WHERE h.reservation_id = r.id ORDER BY h.id DESC LIMIT 1) AS reason
     FROM reservations r
     JOIN cars c ON c.id = r.car_id
     JOIN users cu ON cu.id = r.customer_id
     JOIN partners p ON p.id = r.partner_id
     JOIN users pu ON pu.id = p.user_id
     WHERE r.id = $1`,
    [id]
  );
  return rows[0];
}

async function sendForBooking(reservationId, event, actorRole) {
  const [switches, currencyRow] = await Promise.all([settings.notificationSwitches(), settings.load()]);
  const plan = planBookingEmails({ event, actorRole }, switches, email.isConfigured());
  if (plan.skipped === 'smtp_not_configured') {
    console.warn(`Booking email (${event}) NOT sent: SMTP_HOST is not configured.`);
    return;
  }
  if (!plan.send.length) return;

  const r = await loadBooking(reservationId);
  if (!r) return;
  const booking = {
    id: r.id,
    reference: r.bookingReference,
    carName: `${r.make} ${r.model}`,
    pickupAt: `${r.pickupDate} ${r.pickupTime}`,
    returnAt: `${r.returnDate} ${r.returnTime}`,
    total: r.totalPrice,
    currency: currencyRow ? String(currencyRow.currency).trim() : '',
    // Only a rejection or cancellation carries a reason the recipient should see.
    reason: event === 'rejected' || event === 'cancelled' ? r.reason : null,
  };
  const people = { customer: { to: r.customerEmail, name: r.customerName }, partner: { to: r.partnerEmail, name: r.partnerName } };
  await Promise.all(plan.send.map(({ audience, kind }) => email.sendBookingEmail({ ...people[audience], audience, kind, booking })));
}

const fire = (reservationId, event, actorRole) =>
  sendForBooking(reservationId, event, actorRole).catch((err) => {
    console.error(`Booking notification (${event}) failed:`, err.code || err.name); // no personal data in the log
  });

/** Call after a booking has been created and committed. */
const bookingCreated = (reservationId) => { fire(reservationId, 'created'); };

/** Call after a status change has been committed. `to` is the new status, `actorRole` who made the change. */
const bookingStatusChanged = (reservationId, to, actorRole) => {
  const event = { confirmed: 'confirmed', rejected: 'rejected', completed: 'completed', cancelled: 'cancelled' }[to];
  if (event) fire(reservationId, event, actorRole);
};

/** Whether identity-verification emails are switched on (the sending itself stays in verification.service). */
async function verificationEmailsEnabled() {
  const s = await settings.notificationSwitches();
  return s.emailEnabled && s.customerVerificationEmails;
}

module.exports = { bookingCreated, bookingStatusChanged, verificationEmailsEnabled, sendForBooking };
