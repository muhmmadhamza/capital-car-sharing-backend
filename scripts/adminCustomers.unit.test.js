// Unit tests for Admin Manage Customers: request validation and the list filter builder (no database, no network).
//   npm run test:admin-customers:unit
process.env.JWT_SECRET = process.env.JWT_SECRET || 'unit-test-secret'; // the service imports the pool, which reads the config
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://unit:unit@localhost:5432/unit'; // never connected to
const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/validators/adminCustomer');
const { listFilters } = require('../src/services/adminCustomer.service');

const q = (query) => ({ query });
const b = (body) => ({ body });

test('list: no filters is valid; known values are valid', () => {
  assert.deepEqual(rules.list(q({})), []);
  assert.deepEqual(rules.list(q({ page: '2', limit: '100', status: 'suspended', verificationStatus: 'not_submitted', search: 'ali' })), []);
  assert.deepEqual(rules.list(q({ status: 'all', verificationStatus: 'all' })), []);
});

test('list: rejects bad paging, status, verification status and search', () => {
  for (const bad of [{ page: '0' }, { page: '-1' }, { page: 'x' }, { page: '1.5' }, { page: ['1', '2'] }, { limit: '0' }, { limit: '101' }, { limit: 'many' }]) {
    assert.equal(rules.list(q(bad)).length, 1, JSON.stringify(bad));
  }
  assert.equal(rules.list(q({ status: 'inactive' })).length, 1);
  assert.equal(rules.list(q({ status: ['active', 'suspended'] })).length, 1);
  assert.equal(rules.list(q({ verificationStatus: 'verified' })).length, 1);
  assert.equal(rules.list(q({ search: 'x'.repeat(101) })).length, 1);
  assert.equal(rules.list(q({ search: { $ne: 1 } })).length, 1);
  assert.deepEqual(rules.list(q({ search: 'x'.repeat(100) })), []);
});

test('bookingHistory: only booking filters are accepted', () => {
  assert.deepEqual(rules.bookingHistory(q({ status: 'confirmed', bookingType: 'advance', upcoming: 'true', page: '1', limit: '20' })), []);
  assert.equal(rules.bookingHistory(q({ status: 'upcoming' })).length, 1);
  assert.equal(rules.bookingHistory(q({ bookingType: 'later' })).length, 1);
  assert.equal(rules.bookingHistory(q({ upcoming: 'maybe' })).length, 1);
  assert.equal(rules.bookingHistory(q({ limit: '500' })).length, 1);
});

test('suspend: a written reason is required (3 to 500 characters after trimming)', () => {
  assert.deepEqual(rules.suspend(b({ reason: 'Repeated no-shows' })), []);
  assert.deepEqual(rules.suspend(b({ reason: '  abc  ' })), []);
  assert.deepEqual(rules.suspend(b({ reason: 'x'.repeat(500) })), []);
  for (const bad of [undefined, null, '', '   ', 'ab', '  ab  ', 123, true, ['reason'], { text: 'x' }, 'x'.repeat(501)]) {
    assert.equal(rules.suspend(b({ reason: bad })).length, 1, String(JSON.stringify(bad)));
  }
  assert.equal(rules.suspend({}).length, 1); // no body at all
});

test('activate / reactivate: the reason is optional but must be text within the limit', () => {
  assert.deepEqual(rules.reactivate(b({})), []);
  assert.deepEqual(rules.reactivate({}), []);
  assert.deepEqual(rules.reactivate(b({ reason: '' })), []);
  assert.deepEqual(rules.reactivate(b({ reason: 'Issue resolved' })), []);
  assert.equal(rules.reactivate(b({ reason: 5 })).length, 1);
  assert.equal(rules.reactivate(b({ reason: 'x'.repeat(501) })).length, 1);
});

test('listFilters: always limited to customers, every value is a bound parameter', () => {
  const none = listFilters({});
  assert.equal(none.where, `u.role = 'customer'`);
  assert.deepEqual(none.params, []);

  const f = listFilters({ status: 'suspended', verificationStatus: 'approved', search: 'ali' });
  assert.match(f.where, /u\.status = \$1/);
  assert.match(f.where, /v\.status = \$2/);
  assert.deepEqual(f.params, ['suspended', 'approved', '%ali%']);
  assert.doesNotMatch(f.where, /suspended|approved|ali'/); // values are never written into the SQL text
});

test('listFilters: "all" is no filter; not_submitted means no verification row', () => {
  assert.equal(listFilters({ status: 'all', verificationStatus: 'all' }).where, `u.role = 'customer'`);
  const f = listFilters({ verificationStatus: 'not_submitted' });
  assert.match(f.where, /v\.id IS NULL/);
  assert.deepEqual(f.params, []);
});

test('listFilters: LIKE wildcards in the search are escaped', () => {
  assert.deepEqual(listFilters({ search: '100%_a\\b' }).params, ['%100\\%\\_a\\\\b%']);
});

test('listFilters: a phone-like search also compares digits, with and without leading zeros', () => {
  const f = listFilters({ search: '0300 111-22' });
  assert.deepEqual(f.params, ['%0300 111-22%', '%030011122%', '%30011122%']);
  assert.equal((f.where.match(/regexp_replace/g) || []).length, 2);
  // fewer than 3 digits, or letters in the search: no digit comparison
  assert.equal(listFilters({ search: '03' }).params.length, 1);
  assert.equal(listFilters({ search: 'john 1234' }).params.length, 1);
  assert.doesNotMatch(listFilters({ search: 'john 1234' }).where, /regexp_replace/);
});

test('listFilters: whitespace-only search is ignored', () => {
  assert.deepEqual(listFilters({ search: '   ' }), { params: [], where: `u.role = 'customer'` });
});
