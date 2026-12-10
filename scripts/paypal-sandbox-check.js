// REAL calls to the PayPal SANDBOX with your credentials. Nothing is simulated and no money moves.
//   npm run paypal:sandbox-check -- <SELLER_MERCHANT_ID>
// It checks credentials, the seller account, order creation, idempotency, that an unapproved order cannot be captured,
// and that a forged webhook is rejected. Paying an order needs a buyer to approve it: see PAYMENTS.md.
require('dotenv').config();
const config = require('../src/config/payments');
const gateway = require('../src/services/paypal/gateway');

if (config.environment !== 'sandbox') {
  console.error('Refusing to run: PAYPAL_ENVIRONMENT must be sandbox.');
  process.exit(1);
}
if (!config.enabled) {
  console.error(`PayPal is not configured: ${config.problems.join('; ')}`);
  process.exit(1);
}
const seller = process.argv[2];
let failed = 0;
async function step(name, fn) {
  try {
    const note = await fn();
    console.log(`  PASS  ${name}${note ? `  (${note})` : ''}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL  ${name}  status=${err.status ?? '-'} issue=${err.issue ?? err.message} debugId=${err.debugId ?? '-'}`);
  }
}
const expect = (ok, message) => { if (!ok) throw new Error(message); };

(async () => {
  await step('credentials accepted', async () => { await gateway.accessToken(); });

  if (config.webhookId) {
    await step('forged webhook is rejected by PayPal', async () => {
      let genuine = false;
      try {
        genuine = await gateway.verifyWebhook({
          'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-0',
          'paypal-transmission-id': 'forged', 'paypal-transmission-sig': 'Zm9yZ2Vk', 'paypal-transmission-time': new Date().toISOString(),
        }, JSON.stringify({ id: 'WH-FORGED', event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: {} }));
      } catch (err) {
        if (![400, 404, 422].includes(err.status)) throw err;
      }
      expect(!genuine, 'a forged webhook verified as genuine');
    });
  } else console.log('  SKIP  webhook check: PAYPAL_WEBHOOK_ID is not set');

  if (!seller) {
    console.log('  SKIP  seller and order checks: pass a seller merchant ID');
  } else {
    await step('seller account is visible to the platform', async () => {
      const s = await gateway.sellerStatus(seller);
      return `payments_receivable=${s.payments_receivable}, email_confirmed=${s.primary_email_confirmed}, capabilities=${(s.capabilities || []).filter((c) => c.status === 'ACTIVE').map((c) => c.name).join('|') || 'none'}`;
    });
    const input = {
      reference: `PAY-CHECK-${Date.now()}`, bookingReference: 'SANDBOX-CHECK', amount: 1, currency: 'USD', platformFee: 0.1,
      sellerMerchantId: seller, method: 'paypal', returnUrl: 'https://example.com/return', cancelUrl: 'https://example.com/cancel',
    };
    let order;
    await step('create a USD 1.00 order with a platform fee', async () => { order = await gateway.createOrder(input); return `${order.id} ${order.status}`; });
    if (order) {
      await step('same request again returns the same order (idempotency)', async () => {
        const again = await gateway.createOrder(input);
        expect(again.id === order.id, `got a different order ${again.id}`);
      });
      await step('order lookup', async () => (await gateway.getOrder({ orderId: order.id, sellerMerchantId: seller })).status);
      await step('capture without buyer approval is refused', async () => {
        try {
          await gateway.captureOrder({ orderId: order.id, reference: input.reference, sellerMerchantId: seller });
        } catch (err) {
          expect(err.issue === 'ORDER_NOT_APPROVED', `unexpected refusal ${err.issue}`);
          return err.issue;
        }
        throw new Error('capture unexpectedly succeeded');
      });
    }
  }
  console.log(failed ? `\n${failed} step(s) failed` : '\nAll steps that ran passed');
  process.exit(failed ? 1 : 0);
})();
