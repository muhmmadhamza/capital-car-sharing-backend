const router = require('express').Router();
const asyncHandler = require('../utils/asyncHandler');
const { success } = require('../utils/response');
const settingsService = require('../services/settings.service');

// Public, read-only: the website name, contact details, logo, currency and rental limits. Never commission,
// notification switches or anything about who changed what.
router.get(
  '/public',
  asyncHandler(async (_req, res) => {
    res.set('Cache-Control', 'public, max-age=30');
    success(res, { settings: await settingsService.getPublicSettings() });
  })
);

module.exports = router;
