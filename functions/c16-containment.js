const { HttpsError } = require('firebase-functions/v2/https');

const MESSAGE = 'Operação temporariamente indisponível. Tente novamente mais tarde.';

function isPaused(setting) {
  // These values are revision configuration, never request data.
  const value = process.env[setting];
  return value !== undefined && value !== 'false';
}

function mountCustomerContainment(app) {
  // Mount before every handler that can return or edit CRM customer profiles.
  app.use(['/clientes', '/admin/customer-preview'], (req, res, next) => {
    if (!isPaused('C16_PAUSE_CUSTOMER_API')) return next();
    return res.set('Cache-Control', 'no-store').status(503)
      .json({ code: 'C16_OPERATION_PAUSED', message: MESSAGE });
  });
}

function requireC16Operation(setting) {
  if (isPaused(setting)) throw new HttpsError('unavailable', MESSAGE);
}

module.exports = { mountCustomerContainment, requireC16Operation };
