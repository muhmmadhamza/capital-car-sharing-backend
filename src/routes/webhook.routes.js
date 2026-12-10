// Mounted in app.js BEFORE the JSON parser and the general rate limiter: the signature check needs the exact bytes,
// and PayPal's retries must not share the browser traffic limit. No login: authenticity comes from the signature.
const express = require('express');
const c = require('../controllers/payment.controller');
const { webhookLimiter } = require('../middleware/rateLimit');

const router = express.Router();
router.post('/paypal', webhookLimiter, express.raw({ type: '*/*', limit: '200kb' }), c.webhook);

module.exports = router;
