const bcrypt = require('bcryptjs');
const { query } = require('../database/pool');
const { signToken } = require('../utils/token');
const { unauthorized, unprocessable, notFound } = require('../utils/errors');

// The signed-in admin's own account (Settings > Security). Only the admin's own row is ever touched: the id comes
// from the session, never from the request. Password hashes are never selected for output.
const PUBLIC_COLUMNS = 'id, name, email, phone, role, avatar, status, created_at, updated_at';

async function getProfile(adminId) {
  const { rows } = await query(`SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1 AND role = 'admin'`, [adminId]);
  if (!rows[0]) throw notFound('Admin account not found');
  return rows[0];
}

/** Updates name and/or phone (`changes` is already validated: { name?, phone? }). */
async function updateProfile(adminId, changes) {
  const sets = [];
  const params = [adminId];
  for (const column of ['name', 'phone']) { // fixed list, not request keys
    if (Object.prototype.hasOwnProperty.call(changes, column)) {
      params.push(changes[column]);
      sets.push(`${column} = $${params.length}`);
    }
  }
  const { rows } = await query(
    `UPDATE users SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1 AND role = 'admin' RETURNING ${PUBLIC_COLUMNS}`,
    params
  );
  if (!rows[0]) throw notFound('Admin account not found');
  return rows[0];
}

/**
 * Changes the admin's password after checking the current one.
 * Every other session of this admin stops working (tokens issued before `password_changed_at` are refused by
 * middleware/auth.js); the caller receives a fresh token so this session carries on.
 */
async function changePassword(adminId, { currentPassword, newPassword }) {
  const { rows } = await query(`SELECT ${PUBLIC_COLUMNS}, password_hash FROM users WHERE id = $1 AND role = 'admin'`, [adminId]);
  const record = rows[0];
  if (!record) throw notFound('Admin account not found');

  // 422, not 401: the admin IS signed in, and a 401 would make the frontend drop the session.
  if (!(await bcrypt.compare(currentPassword, record.passwordHash))) {
    throw unprocessable('Current password is incorrect', ['Current password is incorrect']);
  }

  const passwordHash = await bcrypt.hash(newPassword, 12); // same cost as registration and reset
  // The cut-off is stamped with this server's clock (not the database's), the same clock that stamps the new token's
  // `iat`, so the token issued below can never be older than the cut-off even when the two hosts' clocks differ.
  await query('UPDATE users SET password_hash = $2, password_changed_at = $3, updated_at = NOW() WHERE id = $1', [adminId, passwordHash, new Date()]);

  const { passwordHash: _omit, ...user } = record; // eslint-disable-line no-unused-vars
  return { user, token: signToken(user) };
}

module.exports = { getProfile, updateProfile, changePassword };
