// Which booking emails should go out for an event. Pure: no database, no SMTP, no config.
//
//   event       'created' | 'confirmed' | 'rejected' | 'completed' | 'cancelled'
//   actorRole   who caused a 'cancelled' (customer | admin); ignored for the other events
//   switches    the notification settings: { emailEnabled, customerBookingEmails, partnerBookingEmails }
//   smtpReady   whether an email server is configured (SMTP_HOST)
//
// Returns { send: [{ audience, kind }], skipped: null | 'disabled' | 'smtp_not_configured' | 'not_applicable' }.
function planBookingEmails({ event, actorRole }, switches, smtpReady) {
  if (!switches.emailEnabled) return { send: [], skipped: 'disabled' };

  const wanted = [];
  switch (event) {
    case 'created':
      wanted.push(['customer', 'received'], ['partner', 'new_request']);
      break;
    case 'confirmed':
    case 'rejected':
    case 'completed':
      wanted.push(['customer', event]);
      break;
    case 'cancelled':
      // A customer who cancels is told it worked and the partner learns the car is free again;
      // when an admin cancels, both are told.
      wanted.push(['customer', 'cancelled']);
      if (actorRole === 'customer' || actorRole === 'admin') wanted.push(['partner', 'cancelled']);
      break;
    default:
      return { send: [], skipped: 'not_applicable' };
  }

  const send = wanted
    .filter(([audience]) => (audience === 'customer' ? switches.customerBookingEmails : switches.partnerBookingEmails))
    .map(([audience, kind]) => ({ audience, kind }));
  if (!send.length) return { send, skipped: 'disabled' };
  if (!smtpReady) return { send: [], skipped: 'smtp_not_configured' };
  return { send, skipped: null };
}

module.exports = { planBookingEmails };
