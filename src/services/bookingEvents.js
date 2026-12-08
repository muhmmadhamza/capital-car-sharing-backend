// The single place that announces what happened to a booking, AFTER its database transaction has committed.
// Nothing listens yet. A later notification module (in-app, push, partner alerts, ...) subscribes here instead of
// editing the booking service:
//
//   const events = require('./bookingEvents');
//   events.on(events.EVENTS.STATUS_CHANGED, ({ reservationId, from, to, actor, reason, at }) => { ... });
//
// Every listener runs on its own: one that throws (or returns a rejected promise) is logged and can neither fail the
// booking change nor stop the listeners after it. Payloads carry ids and plain values only; a listener loads whatever
// else it needs.

const EVENTS = Object.freeze({
  CREATED: 'booking.created',
  STATUS_CHANGED: 'booking.status_changed',
});

const listeners = new Map(); // event name -> Set of functions

const on = (name, fn) => {
  if (typeof fn !== 'function') throw new TypeError('A booking event listener must be a function');
  if (!listeners.has(name)) listeners.set(name, new Set());
  listeners.get(name).add(fn);
};
const off = (name, fn) => { if (listeners.has(name)) listeners.get(name).delete(fn); };

function emit(name, payload) {
  const event = { ...payload, at: new Date().toISOString() };
  for (const fn of [...(listeners.get(name) || [])]) {
    const failed = (err) => console.error(`Booking event listener for ${name} failed:`, err && err.message);
    try {
      const result = fn(event);
      if (result && typeof result.catch === 'function') result.catch(failed);
    } catch (err) {
      failed(err);
    }
  }
}

module.exports = {
  EVENTS,
  on,
  off,
  created: ({ reservationId, customerId }) => emit(EVENTS.CREATED, { reservationId, customerId }),
  /** from / to: statuses. actor: { id, role } taken from the session. reason: the text given, or null. */
  statusChanged: ({ reservationId, from, to, actor, reason }) =>
    emit(EVENTS.STATUS_CHANGED, { reservationId, from, to, actor: { id: actor.id, role: actor.role }, reason: reason || null }),
};
