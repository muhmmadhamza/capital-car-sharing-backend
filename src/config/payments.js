// Payment configuration, read from the environment ONLY here.
// A missing or invalid value switches payments off (with the reason logged); it never stops the rest of the API.

const trimmed = (env, name) => String(env[name] || '').trim();

function load(env = process.env) {
  const problems = [];
  const environment = trimmed(env, 'PAYPAL_ENVIRONMENT').toLowerCase() || 'sandbox';
  if (!['sandbox', 'live'].includes(environment)) problems.push('PAYPAL_ENVIRONMENT must be "sandbox" or "live"');

  const out = {
    environment,
    baseUrl: environment === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com',
    clientId: trimmed(env, 'PAYPAL_CLIENT_ID'),
    clientSecret: trimmed(env, 'PAYPAL_CLIENT_SECRET'),
    partnerMerchantId: trimmed(env, 'PAYPAL_PARTNER_MERCHANT_ID'),
    bnCode: trimmed(env, 'PAYPAL_BN_CODE'),
    webhookId: trimmed(env, 'PAYPAL_WEBHOOK_ID'),
    cardsEnabled: trimmed(env, 'PAYPAL_CARDS_ENABLED').toLowerCase() === 'true',
    // Set to true ONLY after PayPal has approved Apple Pay and the website domain has been registered.
    applePayEnabled: trimmed(env, 'PAYPAL_APPLE_PAY_ENABLED').toLowerCase() === 'true',
    // true (default): the platform's commission is returned in proportion to every refund, so the partner and the
    // platform share a refund in the same ratio as the original payment. false: the partner bears the whole refund.
    refundCommission: trimmed(env, 'PAYMENT_REFUND_COMMISSION').toLowerCase() !== 'false',
    depositPercent: null, // null = deposits are not offered
    serviceFeeRecipient: null,
    taxRecipient: null,
  };

  for (const name of ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_PARTNER_MERCHANT_ID', 'PAYPAL_BN_CODE']) {
    if (!trimmed(env, name)) problems.push(`${name} is not set`);
  }

  const deposit = trimmed(env, 'PAYMENT_DEPOSIT_PERCENT');
  if (deposit) {
    const n = Number(deposit);
    if (Number.isFinite(n) && n > 0 && n < 100) out.depositPercent = n;
    else problems.push('PAYMENT_DEPOSIT_PERCENT must be more than 0 and less than 100');
  }
  for (const [key, name] of [['serviceFeeRecipient', 'PAYMENT_SERVICE_FEE_RECIPIENT'], ['taxRecipient', 'PAYMENT_TAX_RECIPIENT']]) {
    const v = trimmed(env, name).toLowerCase();
    if (!v) continue;
    if (['platform', 'partner'].includes(v)) out[key] = v;
    else problems.push(`${name} must be "platform" or "partner"`);
  }

  out.problems = problems;
  out.enabled = problems.length === 0;
  return out;
}

module.exports = { ...load(), load };
