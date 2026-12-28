# PayPal auto-renewal (sandbox only)

Off unless `PAYPAL_AUTO_RENEWAL_ENABLED=true` **and** `PAYPAL_ENV=sandbox`. With live PayPal it is always off, whatever the setting says.
The switch stops new subscriptions only. People who already subscribed are still renewed, cancelled and refunded.

## Rules

- A subscription that PayPal calls ACTIVE gives nothing. Each payment PayPal lists as COMPLETED, for the right subscription, plan, owner, amount and
  currency, gives one paid term. A payment is stored once (`SubscriptionPayment`), so repeated events cannot give a second term.
- Terms and credits follow the prepaid rules (Oman time, to the end of the last day).
- Someone with paid time left is charged for the first time on the last paid day (12:00 Oman time). Plan changes, up or down, work the same way: a new
  subscription starts when the paid time ends, and the old one is cancelled when the new one is approved.
- A renewal that is not paid: 10 more days on the same plan, no new credits, then Free. A suspended subscription is then cancelled at PayPal.
- Turning renewal off keeps the plan to the end of the paid term.
- Full refund or reversal: the term ends and renewal stops. Partial refund: the plan stays and the payment is marked `review_required`.
- `reconcile()` in `src/services/paypal/autoRenewal.service.js` does all of this for webhooks, the browser return and the regular check.
  The check runs with the plan worker (every 15 minutes) and looks at each subscription at least once a day.

## Switch it on in the sandbox

1. `npm run migrate:auto-renewal-indexes` (safe to run again; adds indexes only).
2. Add these events to the sandbox webhook in the PayPal dashboard: `PAYMENT.SALE.COMPLETED`, `PAYMENT.SALE.REFUNDED`, `PAYMENT.SALE.REVERSED`.
   `npm run paypal:webhook:sandbox` now expects them, so it reports a conflict for an older registration until they are added.
3. Set `PAYPAL_AUTO_RENEWAL_ENABLED=true` and restart. The four `PAYPAL_SANDBOX_PLAN_*` ids must belong to plans with our exact price, currency and
   period; otherwise checkout answers `AUTO_RENEWAL_PLAN_MISMATCH`.

## Sandbox test

| Step | Expect |
|---|---|
| Subscribe by card, then by PayPal account | Plan starts only after the payment; one `SubscriptionPayment` with status `applied` |
| Compare the payment id in the `PAYMENT.SALE.COMPLETED` event with the id in the subscription's transaction list | The same id. The code relies on this |
| Open the subscription at PayPal | Payment failure threshold 1, no automatic billing of outstanding amounts |
| Subscribe with prepaid time left | No charge today; PayPal shows the start date |
| Turn off auto-renewal | Cancelled at PayPal; the plan stays |
| Refund a payment in full, another in part | The first ends the term; the second is marked for review |
| Wait for one real renewal (a daily test plan cannot be used: the plan check refuses it) | A second term, once |
| Make a renewal fail (sandbox negative testing) | Message, grace days, no new credits |

## Payments that need a person

`SubscriptionPayment` with `status: review_required`. `reviewCode`: `AMOUNT_MISMATCH`, `PLAN_WITHOUT_END`, `PARTIAL_REFUND`, `REFUND_AFTER_PLAN_CHANGE`.
A PayPal subscription that does not match its checkout has `reviewCode: SUBSCRIPTION_MISMATCH` on `AutoRenewalSubscription`. There is no admin page for these yet.
