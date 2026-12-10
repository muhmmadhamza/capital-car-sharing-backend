// Connecting a partner's PayPal seller account. A partner can be paid only after PayPal itself confirms the account.
const { query } = require('../database/pool');
const config = require('../config/payments');
const appConfig = require('../config/env');
const gateway = require('./paypal/gateway');
const { AppError, notFound, conflict, unprocessable } = require('../utils/errors');

const trackingId = (partnerId) => `ccs-${config.environment}-partner-${partnerId}`;
const assertEnabled = () => {
  if (!config.enabled) throw new AppError('PayPal is not configured', 503);
};
const assertPartner = async (partnerId) => {
  const { rows } = await query('SELECT id FROM partners WHERE id = $1', [partnerId]);
  if (!rows[0]) throw notFound('Partner not found');
};
const failure = (err, message) => {
  console.error(`PayPal error: status=${err.status} issue=${err.issue} debugId=${err.debugId}`);
  return new AppError(message, 502);
};

async function get(partnerId) {
  await assertPartner(partnerId);
  const { rows } = await query('SELECT * FROM partner_paypal_accounts WHERE partner_id = $1', [partnerId]);
  return rows[0] || null;
}

async function onboardingLink(partnerId) {
  assertEnabled();
  await assertPartner(partnerId);
  try {
    return { url: await gateway.createOnboardingLink({ trackingId: trackingId(partnerId), returnUrl: `${appConfig.frontendUrl}/partner/paypal-return` }) };
  } catch (err) {
    if (err instanceof gateway.GatewayError) throw failure(err, 'PayPal did not create an onboarding link');
    throw err;
  }
}

async function verify(partnerId, merchantId) {
  assertEnabled();
  await assertPartner(partnerId);
  let s;
  try {
    s = await gateway.sellerStatus(merchantId);
  } catch (err) {
    if (!(err instanceof gateway.GatewayError)) throw err;
    if (err.status === 404) throw unprocessable('PayPal does not know this seller account for our platform');
    throw failure(err, 'PayPal could not confirm this account');
  }
  // The account must be the one that came through THIS partner's onboarding link.
  if (s.merchant_id !== merchantId || s.tracking_id !== trackingId(partnerId)) {
    throw unprocessable('This PayPal account was not connected through this partner\'s onboarding link');
  }
  const consented = (s.oauth_integrations || []).some((i) =>
    (i.oauth_third_party || []).some((t) => t.partner_client_id === config.clientId && (t.scopes || []).length));
  const ready = s.payments_receivable === true && s.primary_email_confirmed === true && consented;
  const active = (name) => (s.capabilities || []).some((c) => c.name === name && c.status === 'ACTIVE' && !(c.limits || []).length);

  const { rows } = await query(
    `INSERT INTO partner_paypal_accounts (partner_id, environment, merchant_id, ready, card_enabled, apple_pay_enabled, verified_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (partner_id) DO UPDATE SET environment = EXCLUDED.environment, merchant_id = EXCLUDED.merchant_id, ready = EXCLUDED.ready,
       card_enabled = EXCLUDED.card_enabled, apple_pay_enabled = EXCLUDED.apple_pay_enabled, verified_at = NOW(), updated_at = NOW()
     RETURNING *`,
    [partnerId, config.environment, merchantId, ready, ready && active('CUSTOM_CARD_PROCESSING'), ready && active('APPLE_PAY')]
  ).catch((err) => {
    if (err.code === '23505') throw conflict('This PayPal account is already connected to another partner');
    throw err;
  });
  return rows[0];
}

module.exports = { get, onboardingLink, verify };
