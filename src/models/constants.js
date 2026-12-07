// Central enums shared by services/validators. Keep in sync with the CHECK constraints in the migrations.
module.exports = {
  ROLES: ['customer', 'partner', 'admin'],
  USER_STATUS: ['active', 'suspended'],
  // customer_verifications.status plus the virtual "not_submitted" (a customer without a verification row).
  CUSTOMER_VERIFICATION_FILTER: ['not_submitted', 'pending_review', 'approved', 'rejected', 'resubmission_required'],
  // customer_status_history.action (migration 009).
  CUSTOMER_STATUS_ACTION: ['suspended', 'activated', 'reactivated'],
  PARTNER_STATUS: ['pending', 'active', 'suspended'],
  CAR_STATUS: ['active', 'inactive'],
  CAR_APPROVAL_STATUS: ['pending', 'approved', 'rejected', 'suspended'],
  AVAILABILITY_STATUS: ['available', 'unavailable', 'booked'],
  RESERVATION_STATUS: ['pending', 'confirmed', 'completed', 'cancelled', 'rejected'],
  // Statuses that hold a car for its dates. Cancelled / rejected / completed bookings free them.
  // Every availability, search and deletion check uses this ONE list (see HOLDING_SQL).
  RESERVATION_HOLDING_STATUS: ['pending', 'confirmed'],
};
