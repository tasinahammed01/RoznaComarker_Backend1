'use strict';
// Paid plan credits follow the user's own plan dates (Oman time): a plan started on the 28th runs to the end of the 28th of the next month and
// its credits reset on the 29th. Real purchase, admin and wallet code on an in-memory replica set, with a moving clock. No PayPal.
Object.assign(process.env, { NODE_ENV: 'test', PAYMENT_PROVIDER: 'paypal', PAYPAL_ENV: 'sandbox', FRONTEND_URL: 'http://localhost:4200' });
require('./helpers/phase1Setup');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { connectInMemoryMongo, disconnectInMemoryMongo, clearDatabase } = require('./helpers/testServer');
const [Plan, User, Entitlement, Attempt, Account, Quote, Audit, Wallet, Ledger, Notification] = ['Plan', 'user.model', 'PlanEntitlement', 'PaymentPurchaseAttempt',
  'BillingAccount', 'BillingQuote', 'AdminAuditLog', 'CreditWallet', 'CreditTransaction', 'notification.model'].map(name => require(`../src/models/${name}`));
const Billing = require('../src/services/planBilling.service');
const Terms = require('../src/services/planEntitlement.service');
const Credits = require('../src/services/credit.service');
const Oman = require('../src/utils/omanCalendar');
const { buildReport } = require('../scripts/creditResetReport');
jest.setTimeout(60000);

const HOUR = 3600000; const DAY = 24 * HOUR;
/** An Oman wall-clock time as an instant. */
const oman = text => new Date(`${text.length === 10 ? `${text}T00:00` : text.replace(' ', 'T')}:00+04:00`);
const omanDay = date => new Date(date.getTime() + 4 * HOUR).toISOString().slice(0, 10);

describe('plan dates', () => {
  test.each([
    ['28th', '2027-12-28 10:00', 'monthly', '2028-01-29'],
    ['28th at 02:00, still the 27th in UTC', '2027-12-28 02:00', 'monthly', '2028-01-29'],
    ['1 March at 02:00, still February in UTC', '2027-03-01 02:00', 'monthly', '2027-04-02'],
    ['exactly midnight', '2027-12-28', 'monthly', '2028-01-29'],
    ['28 January, 28-day February', '2027-01-28 10:00', 'monthly', '2027-03-01'],
    ['28 January, leap February', '2028-01-28 10:00', 'monthly', '2028-02-29'],
    ['29 January, 28-day February', '2027-01-29 10:00', 'monthly', '2027-03-01'],
    ['30 January, leap February', '2028-01-30 10:00', 'monthly', '2028-03-01'],
    ['31 January', '2027-01-31 23:59', 'monthly', '2027-03-01'],
    ['31 March', '2027-03-31 10:00', 'monthly', '2027-05-01'],
    ['yearly', '2027-12-28 10:00', 'annual', '2028-12-29'],
    ['yearly from 29 February', '2028-02-29 10:00', 'annual', '2029-03-01'],
  ])('%s: the term ends at 00:00 Oman time the day after its last day', (_label, start, period, end) => {
    expect(Terms.addCalendarPeriod(oman(start), period)).toEqual(oman(end));
  });
  test('every start day over a leap cycle: a month is one credit period, a year is twelve, and renewals never drift', () => {
    for (let day = 0; day < 1461; day += 1) {
      const startsAt = new Date(oman('2027-01-01 01:30').getTime() + day * DAY); const anchor = Number(omanDay(startsAt).slice(8));
      const monthEnd = Terms.addCalendarPeriod(startsAt, 'monthly');
      expect(Oman.creditPeriod({ startsAt, endsAt: monthEnd }, startsAt)).toEqual({ start: startsAt, end: monthEnd });
      expect(Oman.creditPeriod({ startsAt, endsAt: monthEnd }, new Date(monthEnd - 1)).start).toEqual(startsAt);
      const yearEnd = Terms.addCalendarPeriod(startsAt, 'annual'); let at = startsAt; let periods = 0;
      while (at < yearEnd) { at = Oman.creditPeriod({ startsAt, endsAt: yearEnd }, at).end; periods += 1; }
      expect([omanDay(startsAt), periods, at]).toEqual([omanDay(startsAt), 12, yearEnd]);
      let term = { startsAt, endsAt: monthEnd };
      for (let renewal = 0; renewal < 14; renewal += 1) {
        const anchorDay = Oman.nextAnchorDay(term);
        term = { startsAt: term.endsAt, anchorDay, endsAt: Terms.addCalendarPeriod(term.endsAt, 'monthly', anchorDay) };
        const last = omanDay(new Date(term.endsAt - 1)); const [y, m, d] = last.split('-').map(Number);
        if (d !== Math.min(anchor, new Date(Date.UTC(y, m, 0)).getUTCDate())) throw new Error(`${omanDay(startsAt)} renewal ${renewal} ends ${last}`);
      }
    }
  });
  test('a renewal after a custom end date gets a whole month from that date', () => {
    const term = { startsAt: oman('2027-01-05 10:00'), endsAt: oman('2027-03-20 15:00') };
    expect(Terms.addCalendarPeriod(term.endsAt, 'monthly', Oman.nextAnchorDay(term))).toEqual(oman('2027-04-21'));
  });
});

describe('credits on real plans', () => {
  let free, essential, pro, user, admin;
  const at = text => jest.setSystemTime(typeof text === 'string' ? oman(text) : text);
  const read = async () => { const { wallet } = await Credits.getOrCreateWallet(user._id); return wallet; };
  const left = async () => { const wallet = await read(); return Math.max(wallet.monthlyCredits - wallet.monthlyCreditsUsed, 0); };
  const use = async count => { await read(); await Wallet.updateOne({ userId: user._id }, { $inc: { monthlyCreditsUsed: count } }); };
  async function buy(plan, billingPeriod = 'monthly') {
    const quote = await Billing.createQuote({ userId: user._id, planSlug: plan.slug, billingPeriod }); const attemptId = crypto.randomUUID();
    const attempt = await Billing.prepareAttempt({ user, planSlug: plan.slug, billingPeriod, quoteId: quote.quoteId, attemptId, providerEnvironment: 'sandbox', lease: {} });
    return Billing.fulfill(attempt, plan, { id: `CAP-${attemptId}` });
  }
  async function assign(planSlug, billingPeriod = 'monthly', confirmLater = 0) {
    const { quoteId } = await Billing.previewAdmin({ actor: admin._id, email: user.email, planSlug, billingPeriod, reason: 'Support' });
    if (confirmLater) { at(new Date(Date.now() + confirmLater)); await read(); }
    return Billing.assignAdmin({ actor: admin._id, quoteId, operationId: crypto.randomUUID() });
  }
  /** The lists and the report must say what the next read then does. */
  async function projected() {
    const wallet = await Wallet.findOne({ userId: user._id }).lean(); const account = await User.findById(user._id).lean();
    const terms = await Credits.termsByUser([account]);
    const plan = await Plan.findById(account.plan).lean();
    return Credits.projectedMonthlyRemaining(wallet, plan, new Date(), { user: account, ...terms.get(String(user._id)) });
  }

  beforeAll(async () => { await connectInMemoryMongo({ replicaSet: true });
    await Promise.all([Plan, User, Entitlement, Attempt, Account, Quote, Audit, Wallet, Ledger, Notification].map(model => model.init()));
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'] }); });
  afterAll(async () => { jest.useRealTimers(); await disconnectInMemoryMongo(); });
  beforeEach(async () => {
    await clearDatabase(); at('2027-12-20 09:00');
    const plan = (name, price, credits) => Plan.create({ name, slug: name.toLowerCase(), price, annualPrice: price ? price * 10 : undefined, currency: 'USD', isActive: true,
      features: { essayAnalysesPerMonth: credits } });
    free = await plan('Free', 0, 30); essential = await plan('Essential', 10, 100); pro = await plan('Pro', 20, 300);
    user = await User.create({ firebaseUid: 'teacher', email: 'teacher@example.test', role: 'teacher', plan: free._id });
    admin = await User.create({ firebaseUid: 'admin', email: 'admin@example.test', role: 'admin' });
  });

  test('monthly, not renewed: no reset on the 1st, the plan lasts to the end of the 28th, then only what was left of Free', async () => {
    await use(10); at('2027-12-28 10:00');
    const term = await buy(essential); expect(term.endsAt).toEqual(oman('2028-01-29'));
    expect(await left()).toBe(100); await use(60);
    for (const time of ['2027-12-29 00:00', '2028-01-01 00:00', '2028-01-28 10:01', '2028-01-28 23:59']) { at(time); expect([time, await left()]).toEqual([time, 40]); }
    expect((await read()).billingCycleEnd).toEqual(oman('2028-01-29'));
    at('2028-01-29'); expect(await left()).toBe(20);
    at('2028-02-29'); expect(await left()).toBe(20);
    expect(await Ledger.countDocuments({ type: 'MONTHLY_RESET' })).toBe(0);
  });
  test('an early renewal adds nothing until its own term starts, then the full allowance once', async () => {
    at('2027-12-31 10:00'); await buy(essential); await use(70);
    at('2028-01-05 10:00'); const next = await buy(essential);
    expect(next).toMatchObject({ status: 'scheduled', startsAt: oman('2028-02-01'), endsAt: oman('2028-03-01'), anchorDay: 31 });
    for (const time of ['2028-01-05 10:01', '2028-01-31 23:59']) { at(time); expect(await left()).toBe(30); }
    at('2028-02-01'); expect(await projected()).toBe(await left()); expect(await left()).toBe(100); await use(5);
    const third = await buy(essential); expect(third.endsAt).toEqual(oman('2028-04-01'));   // back to the 31st after February
    at('2028-02-29 23:59'); expect(await left()).toBe(95);
    at('2028-03-01'); expect(await Promise.all([left(), left(), left()])).toEqual([100, 100, 100]);
    expect(await Ledger.countDocuments({ type: 'MONTHLY_RESET' })).toBe(2);
  });
  test('a renewal after a gap is a new plan with its own dates', async () => {
    at('2027-12-28 10:00'); await buy(essential); await use(100);
    at('2028-02-10 10:00'); await buy(essential);   // the wallet was not read in between
    expect(await left()).toBe(100); expect((await read()).billingCycleEnd).toEqual(oman('2028-03-11'));
  });
  test('yearly: the allowance every month on the same day, nothing saved up while away, and it stops at the end', async () => {
    at('2027-12-30 10:00'); await buy(essential, 'annual');
    for (const [before, reset] of [['2028-01-30 23:59', '2028-01-31'], ['2028-02-29 23:59', '2028-03-01'], ['2028-03-30 23:59', '2028-03-31']]) {
      await use(80); at(before); expect(await left()).toBe(20); at(reset); expect(await projected()).toBe(100); expect(await left()).toBe(100);
    }
    at('2028-09-15 10:00'); expect((await read()).toObject()).toMatchObject({ monthlyCredits: 100, monthlyCreditsUsed: 0, billingCycleStart: oman('2028-08-31'), billingCycleEnd: oman('2028-10-01') });
    at('2028-12-30 23:59'); expect(await left()).toBe(100); at('2028-12-31'); expect(await left()).toBe(30);
  });
  test.each(['monthly', 'annual'])('upgrade (%s): new dates, used credits still count, and the next reset is full', async period => {
    at('2027-12-28 10:00'); await buy(essential); await use(80);
    await Wallet.updateOne({ userId: user._id }, { $set: { purchasedCredits: 4, bonusCredits: 2 } });
    at('2028-01-10 10:00'); await buy(pro, period);
    expect(await projected()).toBe(220); expect(await Promise.all([left(), left()])).toEqual([220, 220]);
    expect(await read()).toMatchObject({ billingCycleStart: oman('2028-01-10 10:00'), billingCycleEnd: oman('2028-02-11'), purchasedCredits: 4, bonusCredits: 2 });
    at('2028-01-29'); expect(await left()).toBe(220);
    if (period === 'monthly') { at('2028-02-01 10:00'); await buy(pro); }
    at('2028-02-11'); expect(await left()).toBe(300);
    expect(await read()).toMatchObject({ purchasedCredits: 4, bonusCredits: 2 });
  });
  test('upgrade when the last month\'s use was never reset: only use from the running period counts', async () => {
    at('2027-12-28 10:00'); await buy(essential, 'annual'); await use(90);
    at('2028-03-05 10:00'); await buy(pro, 'annual');   // two resets were due in between, the wallet was not read
    expect(await projected()).toBe(300); expect(await left()).toBe(300);
  });
  test('downgrade: starts after the current term, with its own credits', async () => {
    at('2027-12-28 10:00'); await buy(pro); await use(250);
    at('2028-01-10 10:00'); expect(await buy(essential)).toMatchObject({ status: 'scheduled', startsAt: oman('2028-01-29'), endsAt: oman('2028-02-29') });
    expect(await left()).toBe(50); at('2028-01-29'); expect(await left()).toBe(100);
  });
  test('admin: assigning the same plan again starts a new period with full credits, also when the preview was open for a while', async () => {
    at('2027-12-28 10:00'); await assign('essential'); await use(95);
    at('2028-01-10 10:00'); const again = await assign('essential', 'monthly', 5 * 60000);
    expect(again).toMatchObject({ startsAt: oman('2028-01-10 10:00'), endsAt: oman('2028-02-11') });
    expect(await projected()).toBe(100); expect(await left()).toBe(100); await use(1); expect(await left()).toBe(99);
    at('2028-01-12 10:00'); await buy(essential); expect(await left()).toBe(99);   // a renewal of an assigned plan waits too
    await assign('free'); expect(await left()).toBe(30);
  });
  test('a paid upgrade of an admin plan keeps the used count; an admin plan with a stored open end gets credits every month', async () => {
    at('2027-12-28 10:00'); await assign('essential'); await use(40); at('2028-01-02 10:00'); await buy(pro); expect(await left()).toBe(260);
    await Entitlement.deleteMany({}); await Entitlement.create({ userId: user._id, planId: pro._id, planSlug: 'pro', billingPeriod: 'custom', status: 'active', source: 'admin', startsAt: oman('2027-05-31 10:00') });
    await read(); await use(300); at('2028-01-31 23:59'); expect(await left()).toBe(0); at('2028-02-01'); expect(await left()).toBe(300);
  });
  test('a refunded plan ends its credits at once, and purchased and bonus credits stay', async () => {
    at('2027-12-28 10:00'); const term = await buy(essential); await use(10);
    await Wallet.updateOne({ userId: user._id }, { $set: { purchasedCredits: 7, bonusCredits: 3 } });
    await Terms.reconcileRefund({ attempt: { _id: term.paymentAttemptId, userId: user._id }, eventId: 'E' });
    expect(Credits.available(await read())).toBe(40);
  });
  test('a plan bought while a request is running: the old plan is not applied to the new wallet', async () => {
    at('2027-12-28 10:00'); await buy(essential); await use(80); const real = Wallet.findOneAndUpdate.bind(Wallet); let bought = false;
    const spy = jest.spyOn(Wallet, 'findOneAndUpdate').mockImplementation((...args) => {
      if (bought) return real(...args); bought = true;
      return (async () => { await buy(pro); await Credits.getOrCreateWallet(user._id); return real(...args); })();
    });
    try { const state = await Credits.getOrCreateWallet(user._id); expect(state.plan.slug).toBe('pro'); } finally { spy.mockRestore(); }
    expect(await left()).toBe(220);
  });

  describe('wallets and terms from before this rule', () => {
    /** A term with the old exact end time, and a wallet as the calendar rule left it. */
    async function old(startsAt, endsAt, wallet, period = 'monthly') {
      const term = await Entitlement.create({ userId: user._id, planId: essential._id, planSlug: 'essential', billingPeriod: period, status: 'active', source: 'paypal',
        startsAt: oman(startsAt), endsAt: oman(endsAt), providerCaptureId: crypto.randomUUID() });
      await User.updateOne({ _id: user._id }, { $set: { plan: essential._id, planStartedAt: term.startsAt, planExpiresAt: term.endsAt } });
      await Wallet.collection.insertOne({ userId: user._id, allowanceKind: 'monthly', monthlyCredits: 100, monthlyCreditsUsed: 60, purchasedCredits: 5, bonusCredits: 1,
        freeCreditsRemaining: 0, freeAllowanceGrantedAt: oman('2027-01-01'), billingCycleStart: oman('2027-12-01'), billingCycleEnd: oman('2028-01-01'),
        createdAt: oman('2027-01-01'), updatedAt: oman('2027-12-15'), ...wallet });
      return term;
    }
    test('used credits are kept, warnings are not repeated, and an unread wallet gets no extra reset after the 1st', async () => {
      const nudges = { cycleKey: 'old', handledThresholds: [50], updatedAt: oman('2027-12-15') };
      await old('2027-12-10 15:00', '2028-01-10 15:00', { lastCreditReset: oman('2027-12-10 15:00'), usageNudges: nudges });
      at('2028-01-03 10:00'); expect(await projected()).toBe(40); expect(await left()).toBe(40);
      const wallet = await read();
      expect(wallet.toObject()).toMatchObject({ purchasedCredits: 5, bonusCredits: 1, billingCycleStart: oman('2027-12-10 15:00'), billingCycleEnd: oman('2028-01-10 15:00') });
      expect(wallet.usageNudges.handledThresholds.map(Number)).toEqual([50]);
      expect(wallet.usageNudges.cycleKey).toBe(`${wallet.billingCycleStart.toISOString()}_${wallet.billingCycleEnd.toISOString()}`);
      const renewed = await buy(essential);   // the stored end stays; the renewal gets the new full days
      expect(renewed).toMatchObject({ startsAt: oman('2028-01-10 15:00'), endsAt: oman('2028-02-11') });
      at('2028-01-10 14:59'); expect(await left()).toBe(40); at('2028-01-10 15:00'); expect(await left()).toBe(100);
    });
    test('credits given by the calendar reset on the 1st are not taken back; the next reset is on the plan\'s own day', async () => {
      await old('2027-05-20 15:00', '2028-05-20 15:00', { lastCreditReset: oman('2028-01-01'), billingCycleStart: oman('2028-01-01'), billingCycleEnd: oman('2028-02-01') }, 'annual');
      at('2028-01-05 10:00'); expect(await left()).toBe(40); at('2028-01-20 23:59'); expect(await left()).toBe(40); at('2028-01-21'); expect(await left()).toBe(100);
    });
    test('a wallet that missed a reset gets it once', async () => {
      await old('2027-05-20 15:00', '2028-05-20 15:00', { lastCreditReset: oman('2027-12-01') }, 'annual');
      at('2027-12-25 10:00'); expect(await projected()).toBe(100); expect(await left()).toBe(100); await use(1); expect(await left()).toBe(99);
    });
    test('a paid account without a stored term follows its plan start date, and the report counts it and writes nothing', async () => {
      const term = await old('2027-11-15 10:00', '2028-11-15 10:00', { lastCreditReset: oman('2027-12-16') }, 'annual'); await Entitlement.deleteOne({ _id: term._id });
      at('2027-12-25 10:00'); const before = JSON.stringify(await Wallet.find().lean());
      const report = await buildReport({ now: new Date(), details: true });
      expect(report.summary).toMatchObject({ paidPlansWithoutStoredTerm: 1, byAction: { dates_move_to_the_plan_term: 1 }, monthlyRemainingGoesDownByAction: {} });
      expect(report.wallets[0].monthlyRemainingAfterNextRead).toBe(40); expect(JSON.stringify(await Wallet.find().lean())).toBe(before);
      expect(await left()).toBe(40); at('2028-01-15 23:59'); expect(await left()).toBe(40); at('2028-01-16'); expect(await left()).toBe(100);
      expect((await buildReport({ now: new Date() })).summary.byAction).toEqual({ none: 1 });
    });
  });

  test('reminders name the real last day: tomorrow on the 27th, today on the 28th', async () => {
    at('2027-12-28 10:00'); await buy(essential);
    for (const time of ['2028-01-26 23:00', '2028-01-27 00:15', '2028-01-27 09:00', '2028-01-28 00:15', '2028-01-28 20:00']) { at(time); await Terms.processExpiriesAndReminders(new Date()); }
    expect((await Notification.find({ type: 'plan_expiry' }).sort({ createdAt: 1 }).lean()).map(item => item.title))
      .toEqual(['Your essential plan expires tomorrow', 'Your essential plan expires today']);
    expect(await Notification.countDocuments({ type: 'plan_expired' })).toBe(0);
    at('2028-01-29 00:05'); await Terms.processExpiriesAndReminders(new Date()); expect(await Notification.countDocuments({ type: 'plan_expired' })).toBe(1);
  });
  test('a debit uses the running period', async () => {
    at('2027-12-28 10:00'); await buy(essential, 'annual'); await use(100); at('2028-01-29');
    await Credits.consumeAssessmentCredit({ userId: user._id, submissionId: new mongoose.Types.ObjectId(), assessmentId: 'a' });
    expect(await left()).toBe(99);
  });
});
