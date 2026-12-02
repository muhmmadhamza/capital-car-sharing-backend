const asyncHandler = require('../utils/asyncHandler');
const { success } = require('../utils/response');
const settingsService = require('../services/settings.service');
const accountService = require('../services/adminAccount.service');
const { profilePatch } = require('../validators/settings');
const { unprocessable } = require('../utils/errors');
const { cookieOptions } = require('../utils/token');

// The admin id always comes from the session (req.user), never from the request.

exports.get = asyncHandler(async (_req, res) => success(res, await settingsService.getAdminSettings()));

exports.update = asyncHandler(async (req, res) => success(res, await settingsService.updateSettings(req.user.id, req.body)));

// Logo: req.image is set by middleware/upload.js after the bytes were checked to be a real JPG, PNG or WebP.
exports.uploadLogo = asyncHandler(async (req, res) => success(res, await settingsService.setLogo(req.user.id, req.image), 201));
exports.removeLogo = asyncHandler(async (req, res) => success(res, await settingsService.removeLogo(req.user.id)));

exports.getProfile = asyncHandler(async (req, res) => success(res, { profile: await accountService.getProfile(req.user.id) }));

exports.updateProfile = asyncHandler(async (req, res) => {
  const { errors, changes } = profilePatch(req.body);
  if (errors.length) throw unprocessable(errors[0], errors);
  success(res, { profile: await accountService.updateProfile(req.user.id, changes) });
});

// Returns a fresh token (this session continues; the admin's other sessions end) and refreshes the cookie.
exports.changePassword = asyncHandler(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const { user, token } = await accountService.changePassword(req.user.id, { currentPassword, newPassword });
  res.cookie('token', token, cookieOptions());
  success(res, { message: 'Your password has been changed. Other devices have been signed out.', user, token });
});
