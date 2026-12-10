// The only file that talks to PayPal.
//   Orders (create / get / capture): official PayPal Server SDK (@paypal/paypal-server-sdk).
//   Webhook verification and seller onboarding: official PayPal REST APIs (the Server SDK does not cover them).
// Nothing here simulates a result: every answer comes from PayPal, or an error is thrown.
const { Client, Environment, OrdersController, PaymentsController } = require('@paypal/paypal-server-sdk');
const config = require('../../config/payments');
const { money } = require('../../utils/paymentRules');

const TIMEOUT_MS = 20_000;

class GatewayError extends Error {
  constructor(message, { status = null, issue = null, debugId = null } = {}) {
    super(message);
    this.status = status;
    this.issue = issue;
    this.debugId = debugId;
  }

  // PayPal clearly refused the request. Anything else (timeout, 5xx, auth, throttling) has an UNKNOWN outcome.
  get definitive() {
    return [400, 404, 422].includes(this.status) && this.issue !== 'DUPLICATE_REQUEST_ID';
  }
}

function toGatewayError(err) {
  if (err instanceof GatewayError) return err;
  let body = err && (err.result || err.body);
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const detail = body && Array.isArray(body.details) ? body.details[0] : null;
  return new GatewayError('PayPal request failed', {
    status: (err && err.statusCode) || null,
    issue: (detail && detail.issue) || (body && (body.name || body.error)) || null,
    debugId: (body && (body.debugId || body.debug_id)) || null,
  });
}

let sdkClient = null;
let orders = null;
let payments = null;
function client() {
  if (!sdkClient) {
    sdkClient = new Client({
      environment: config.environment === 'live' ? Environment.Production : Environment.Sandbox,
      clientCredentialsAuthCredentials: { oAuthClientId: config.clientId, oAuthClientSecret: config.clientSecret },
      timeout: TIMEOUT_MS,
    });
  }
  return sdkClient;
}
const ordersController = () => orders || (orders = new OrdersController(client()));
const paymentsController = () => payments || (payments = new PaymentsController(client()));

async function call(fn) {
  try {
    return (await fn()).result;
  } catch (err) {
    throw toGatewayError(err);
  }
}

// Tells PayPal that this platform is acting for that seller (an unsigned JWT, as PayPal specifies).
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const authAssertion = (sellerMerchantId) => `${b64({ alg: 'none' })}.${b64({ iss: config.clientId, payer_id: sellerMerchantId })}.`;

function createOrder({ reference, bookingReference, amount, currency, platformFee, sellerMerchantId, method, returnUrl, cancelUrl }) {
  const unit = {
    referenceId: reference,
    customId: reference,
    invoiceId: reference,
    description: `Car booking ${bookingReference}`,
    amount: { currencyCode: currency, value: money(amount) },
    payee: { merchantId: sellerMerchantId },
    paymentInstruction: {
      disbursementMode: 'INSTANT',
      ...(platformFee > 0 ? { platformFees: [{ amount: { currencyCode: currency, value: money(platformFee) } }] } : {}),
    },
  };
  const body = { intent: 'CAPTURE', purchaseUnits: [unit] };
  if (method === 'paypal') {
    body.paymentSource = { paypal: { experienceContext: { userAction: 'PAY_NOW', shippingPreference: 'NO_SHIPPING', returnUrl, cancelUrl } } };
  } else if (method === 'card') {
    // Card number and CVV are typed into PayPal's hosted card fields in the browser; they never reach this server.
    body.paymentSource = { card: { attributes: { verification: { method: 'SCA_WHEN_REQUIRED' } } } };
  }
  return call(() =>
    ordersController().createOrder({
      body,
      paypalRequestId: `ccs-create-${reference}`,
      paypalPartnerAttributionId: config.bnCode,
      paypalAuthAssertion: authAssertion(sellerMerchantId),
      prefer: 'return=representation',
    })
  );
}

const getOrder = ({ orderId, sellerMerchantId }) =>
  call(() => ordersController().getOrder({ id: orderId, paypalAuthAssertion: authAssertion(sellerMerchantId) }));

const captureOrder = ({ orderId, reference, sellerMerchantId }) =>
  call(() =>
    ordersController().captureOrder({
      id: orderId,
      paypalRequestId: `ccs-capture-${reference}`,
      paypalAuthAssertion: authAssertion(sellerMerchantId),
      prefer: 'return=representation',
    })
  );

/**
 * Refunds a captured payment (partially when `amount` is less than the capture). The same PayPal-Request-Id is sent on
 * every retry of the same refund, so PayPal never refunds twice. The platform's commission is returned with it.
 */
const refundCapture = ({ captureId, reference, amount, currency, platformFeeRefund, sellerMerchantId, reason }) =>
  call(() =>
    paymentsController().refundCapturedPayment({
      captureId,
      paypalRequestId: `ccs-refund-${reference}`,
      paypalAuthAssertion: authAssertion(sellerMerchantId),
      body: {
        amount: { currencyCode: currency, value: money(amount) },
        invoiceId: reference,
        customId: reference,
        noteToPayer: String(reason || '').slice(0, 255) || undefined,
        ...(platformFeeRefund > 0 ? { paymentInstruction: { platformFees: [{ amount: { currencyCode: currency, value: money(platformFeeRefund) } }] } } : {}),
      },
    })
  );

const getRefund = ({ refundId, sellerMerchantId }) =>
  call(() => paymentsController().getRefund({ refundId, paypalAuthAssertion: authAssertion(sellerMerchantId) }));

// ------------------------------------------------------------------------------------------------- REST calls
let token = { value: null, expiresAt: 0 };

async function http(path, { method = 'GET', headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(`${config.baseUrl}${path}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new GatewayError('PayPal could not be reached');
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) throw toGatewayError({ statusCode: res.status, result: json });
  return json;
}

async function accessToken() {
  if (token.value && Date.now() < token.expiresAt) return token.value;
  const json = await http('/v1/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  token = { value: json.access_token, expiresAt: Date.now() + Math.max((json.expires_in || 0) - 60, 0) * 1000 };
  return token.value;
}

const authorized = async (path, { method, json, rawBody } = {}) =>
  http(path, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      'Content-Type': 'application/json',
      'PayPal-Partner-Attribution-Id': config.bnCode,
    },
    body: rawBody || (json ? JSON.stringify(json) : undefined),
  });

/** Asks PayPal whether a webhook delivery is genuine. `rawBody` must be the exact bytes received (already valid JSON). */
async function verifyWebhook(headers, rawBody) {
  const fields = {
    auth_algo: headers['paypal-auth-algo'],
    cert_url: headers['paypal-cert-url'],
    transmission_id: headers['paypal-transmission-id'],
    transmission_sig: headers['paypal-transmission-sig'],
    transmission_time: headers['paypal-transmission-time'],
    webhook_id: config.webhookId,
  };
  if (Object.values(fields).some((v) => !v)) return false;
  // The event is spliced in untouched: re-serialising it would break the signature.
  const body = `${JSON.stringify(fields).slice(0, -1)},"webhook_event":${rawBody}}`;
  const result = await authorized('/v1/notifications/verify-webhook-signature', { method: 'POST', rawBody: body });
  return !!result && result.verification_status === 'SUCCESS';
}

/** A link the partner opens to connect their PayPal account to this platform (Partner Referrals v2). */
async function createOnboardingLink({ trackingId, returnUrl }) {
  const features = ['PAYMENT', 'REFUND', 'PARTNER_FEE', 'ACCESS_MERCHANT_INFORMATION'];
  const products = ['PPCP'];
  const capabilities = [];
  if (config.applePayEnabled) {
    products.push('PAYMENT_METHODS');
    capabilities.push('APPLE_PAY');
  }
  const result = await authorized('/v2/customer/partner-referrals', {
    method: 'POST',
    json: {
      tracking_id: trackingId,
      partner_config_override: { return_url: returnUrl },
      operations: [{ operation: 'API_INTEGRATION', api_integration_preference: { rest_api_integration: { integration_method: 'PAYPAL', integration_type: 'THIRD_PARTY', third_party_details: { features } } } }],
      products,
      ...(capabilities.length ? { capabilities } : {}),
      legal_consents: [{ type: 'SHARE_DATA_CONSENT', granted: true }],
    },
  });
  const link = ((result && result.links) || []).find((l) => l.rel === 'action_url');
  if (!link) throw new GatewayError('PayPal did not return an onboarding link');
  return link.href;
}

const sellerStatus = (merchantId) =>
  authorized(`/v1/customer/partners/${encodeURIComponent(config.partnerMerchantId)}/merchant-integrations/${encodeURIComponent(merchantId)}`);

module.exports = { GatewayError, createOrder, getOrder, captureOrder, refundCapture, getRefund, verifyWebhook, createOnboardingLink, sellerStatus, accessToken, authAssertion };
