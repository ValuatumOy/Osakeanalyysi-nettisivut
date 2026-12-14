// The card hold of an order charged only on delivery (captureOnDelivery,
// server/checkout.js NEW_COMPANY_MANUAL_CAPTURE): the reconciler captures it
// when the report is delivered and releases it when the order fails.
//
// Same guards as the luottoriskit.fi poller (ficompanydirectoryastro
// backend/src/handlers/poller.js): a zero-total order (a 100 % promotion code)
// has no PaymentIntent, and a hold that is already captured or released is
// settled, not an error. Stripe keeps a card authorization for 7 days.

let client;
function stripe() {
  if (!client) {
    if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is not set');
    const Stripe = require('stripe');
    client = new Stripe(process.env.STRIPE_SECRET_KEY);
  }
  return client;
}

// 'captured' | 'already_settled' | 'no_payment'
async function capture(paymentIntentId) {
  if (!paymentIntentId) return 'no_payment';
  try {
    await stripe().paymentIntents.capture(paymentIntentId);
    return 'captured';
  } catch (err) {
    if (/already been captured|already captured|succeeded/i.test(err?.message || '')) return 'already_settled';
    throw err;
  }
}

// 'released' | 'already_settled' | 'no_payment'
async function release(paymentIntentId) {
  if (!paymentIntentId) return 'no_payment';
  try {
    await stripe().paymentIntents.cancel(paymentIntentId);
    return 'released';
  } catch (err) {
    if (err?.code === 'payment_intent_unexpected_state'
      || /already canceled|already been canceled|cannot (be )?cancel|status of canceled|succeeded/i.test(err?.message || '')) {
      return 'already_settled';
    }
    throw err;
  }
}

module.exports = { capture, release };
