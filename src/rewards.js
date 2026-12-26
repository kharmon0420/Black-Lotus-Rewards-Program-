import { config } from './config.js';
import { db, tx, addLedger, normalizePhone } from './db.js';
import { createCustomer, issueStoreCredit, cacheCustomer, syncCustomers } from './ls.js';

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const memberByPhone = (phone) => db.prepare('SELECT * FROM members WHERE phone = ?').get(phone);
const memberByCustomer = (id) => db.prepare('SELECT * FROM members WHERE ls_customer_id = ?').get(id);

export function tiersFor(points) {
  return config.tiers.map((t) => ({ ...t, available: points >= t.points }));
}

// ---------- Lookup ----------
export function lookup(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { status: 'invalid_phone' };
  const m = memberByPhone(phone);
  if (m) {
    return {
      status: 'member',
      firstName: m.first_name,
      points: Math.max(0, m.points),
      bonusPending: !!m.bonus_pending,
      signupBonus: config.signupBonus,
      birthdaySet: m.birth_month != null,
      birthdayBonus: config.birthdayBonus,
      tiers: tiersFor(m.points),
    };
  }
  const c = db.prepare('SELECT * FROM ls_customers WHERE phone = ?').get(phone);
  if (c) return { status: 'existing_customer', firstName: c.first_name };
  return { status: 'new' };
}

// ---------- Sign up ----------
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const validBirthday = (m, d) => Number.isInteger(m) && Number.isInteger(d) && m >= 1 && m <= 12 && d >= 1 && d <= DAYS_IN_MONTH[m - 1];

/** Month + day only (no year). Can be set once; after that it is locked. */
export function setBirthday({ phone: rawPhone, month, day }) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { status: 'invalid_phone' };
  const m = Number(month), d = Number(day);
  if (!validBirthday(m, d)) return { status: 'invalid_birthday' };
  const member = memberByPhone(phone);
  if (!member) return { status: 'not_member' };
  const r = db.prepare('UPDATE members SET birth_month = ?, birth_day = ? WHERE id = ? AND birth_month IS NULL').run(m, d, member.id);
  return r.changes ? { status: 'saved', birthdayBonus: config.birthdayBonus } : { status: 'already_set' };
}

export async function signup({ phone: rawPhone, firstName, lastName, email, birthMonth, birthDay }) {
  const phone = normalizePhone(rawPhone);
  if (!phone) return { status: 'invalid_phone' };
  firstName = String(firstName || '').trim();
  if (!firstName) return { status: 'missing_name' };
  email = email ? String(email).trim().toLowerCase() : null;

  if (memberByPhone(phone)) return { status: 'already_member' };

  // Pull in anything created or edited in Lightspeed in the last few minutes (for example a customer a cashier
  // just added at the register) so we link to it instead of creating a duplicate. Never blocks the sign-up.
  await Promise.race([
    syncCustomers().catch((e) => console.error('pre-signup sync failed:', e.message)),
    new Promise((r) => setTimeout(r, 4000)),
  ]);

  // Use an existing Lightspeed customer when we can find one (by phone, then by email).
  let existing = db.prepare('SELECT * FROM ls_customers WHERE phone = ?').get(phone);
  if (!existing && email) existing = db.prepare('SELECT * FROM ls_customers WHERE email = ?').get(email);

  let customerId;
  if (existing) {
    customerId = existing.id;
    if (memberByCustomer(customerId)) return { status: 'already_member' };
  } else {
    let created;
    try {
      created = await createCustomer({ firstName, lastName, phone, email });
    } catch (err) {
      // Don't pretend it worked: nothing is saved unless Lightspeed has the customer.
      console.error('signup: Lightspeed could not create the customer:', err.status, JSON.stringify(err.body ?? err.message).slice(0, 400));
      return { status: 'lightspeed_unavailable' };
    }
    customerId = created.id;
    cacheCustomer({ ...created, mobile: created.mobile ?? phone, first_name: created.first_name ?? firstName, email });
  }

  db.prepare('INSERT INTO members (ls_customer_id, phone, first_name, email) VALUES (?, ?, ?, ?)')
    .run(customerId, phone, existing?.first_name || firstName, email);
  if (validBirthday(Number(birthMonth), Number(birthDay))) setBirthday({ phone, month: birthMonth, day: birthDay });
  console.log('signup-customer', JSON.stringify({ lightspeedId: String(customerId).slice(0, 8), linkedExisting: !!existing }));
  return { status: 'signed_up', linkedExisting: !!existing, signupBonus: config.signupBonus, bonusPending: true };
}

/**
 * One-time bulk enroll: makes members out of Lightspeed customers we already know (for example ones imported from
 * Square). They get NO welcome bonus (bonus_pending = 0). Customers without a phone number, or whose phone number is
 * shared by more than one customer, are skipped and reported. Dry run unless apply is true.
 */
const normName = (c) => [c.first_name, c.last_name].filter(Boolean).join(' ').trim().toLowerCase().replace(/\s+/g, ' ');
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
/** True when every named profile in the group looks like the same person (same name, or a 1-2 letter typo). */
function sameDuplicatePerson(list) {
  const named = list.filter((c) => c.first_name || c.last_name);
  const f = (c) => String(c.first_name || '').trim().toLowerCase();
  const l = (c) => String(c.last_name || '').trim().toLowerCase();
  return named.every((c) => editDistance(f(c), f(named[0])) <= 1 && editDistance(l(c), l(named[0])) <= 2);
}
/** Best profile to keep: has first+last name, then has email, then newest. */
const profileScore = (c) => (c.first_name ? 4 : 0) + (c.last_name ? 2 : 0) + (c.email ? 1 : 0) + (c.version || 0) / 1e12;

export function enrollImported({ apply = false, mergeShared = false } = {}) {
  const rows = db.prepare('SELECT id, first_name, last_name, email, phone, version FROM ls_customers WHERE phone IS NOT NULL').all();
  const noPhone = db.prepare('SELECT COUNT(*) c FROM ls_customers WHERE phone IS NULL').get().c;
  const byPhone = new Map();
  for (const r of rows) byPhone.set(r.phone, [...(byPhone.get(r.phone) || []), r]);
  const out = { dryRun: !apply, customersWithPhone: rows.length, customersWithoutPhone: noPhone, alreadyMembers: 0, toEnroll: 0, enrolled: 0, sharedPhone: [] };
  const todo = [];
  for (const [phone, list] of byPhone) {
    if (memberByPhone(phone)) { out.alreadyMembers += 1; continue; }
    if (list.length > 1 && mergeShared && sameDuplicatePerson(list)) {
      if (list.some((c) => memberByCustomer(c.id))) { out.alreadyMembers += 1; continue; }
      const keep = [...list].sort((a, b) => profileScore(b) - profileScore(a))[0];
      todo.push(keep); out.mergedDuplicates = (out.mergedDuplicates || 0) + 1;
      continue;
    }
    if (list.length > 1) {
      out.sharedPhone.push({ phoneEnd: phone.slice(-4), customers: list.map((c) => [c.first_name, c.last_name].filter(Boolean).join(' ') || '(no name)') });
      continue;
    }
    if (memberByCustomer(list[0].id)) { out.alreadyMembers += 1; continue; }
    todo.push(list[0]);
  }
  out.toEnroll = todo.length;
  out.sharedPhoneCount = out.sharedPhone.length;
  out.sharedPhone = out.sharedPhone.slice(0, 25);
  if (apply && todo.length) {
    tx(() => {
      const ins = db.prepare("INSERT INTO members (ls_customer_id, phone, first_name, email, bonus_pending, source) VALUES (?, ?, ?, ?, 0, 'import')");
      for (const c of todo) { ins.run(c.id, c.phone, c.first_name || null, c.email || null); out.enrolled += 1; }
    });
    console.log('enroll-imported', JSON.stringify({ enrolled: out.enrolled, skippedShared: out.sharedPhoneCount }));
  }
  return out;
}

// ---------- Sales (from webhook) ----------
const isClosed = (s) => /(^|_)CLOSED$/.test(String(s || '').toUpperCase());
const isVoided = (s, reason) => /VOID/i.test(String(s || '')) || reason === 'voided';

function eligibleDollars(sale) {
  const price = num(sale.totals?.total_price);
  if (price <= 0) return price; // returns come through as negative sales
  const tax = num(sale.totals?.total_tax);
  const storeCredit = (sale.register_sale_payments || [])
    .filter((p) => /store credit/i.test(p.payment_type?.name || p.retailer_payment_type?.name || ''))
    .reduce((s, p) => s + num(p.amount), 0);
  const gross = price + tax;
  const share = gross > 0 ? Math.min(1, storeCredit / gross) : 0;
  return price * (1 - share);
}

/** Finds a 10-digit phone number in the sale note (the cashier types it there). */
function phoneFromNote(sale) {
  const raw = [sale?.note, sale?.sale_note].filter(Boolean).join(' ');
  const m = raw.match(/\+?1?[\s.\-(]*\d{3}[\s.\-)]*\d{3}[\s.\-]*\d{4}/);
  return m ? normalizePhone(m[0]) : null;
}

export function processSale(sale) {
  const saleId = sale?.id;
  const customerId = sale?.customer_id || sale?.customer?.id;
  if (!saleId) return { ignored: 'no sale' };
  // Match by the attached customer first; otherwise by a phone number typed in the sale note.
  let member = customerId ? memberByCustomer(customerId) : null;
  let via = 'customer';
  if (!member) {
    const phone = phoneFromNote(sale);
    if (phone) { member = memberByPhone(phone); via = 'note'; }
  }
  if (!member) return { ignored: customerId ? 'customer not enrolled' : 'no customer or phone note' };

  if (isVoided(sale.status, sale.event_reason)) return reverseSale(member, saleId);
  if (!isClosed(sale.status)) return { ignored: `status ${sale.status}` };

  return tx(() => {
    if (db.prepare('SELECT 1 FROM sales WHERE sale_id = ?').get(saleId)) return { ignored: 'already processed' };

    const eligible = eligibleDollars(sale);
    const raw = eligible * config.pointsPerDollar;
    const points = raw >= 0 ? Math.floor(raw) : Math.ceil(raw);

    db.prepare('INSERT INTO sales (sale_id, member_id, points_earned) VALUES (?, ?, ?)').run(saleId, member.id, points);
    if (points !== 0) addLedger(member.id, points, points > 0 ? 'earn' : 'return', saleId, `sale ${sale.invoice_number ?? ''}`);

    let bonus = 0;
    const fresh = db.prepare('SELECT bonus_pending FROM members WHERE id = ?').get(member.id);
    if (fresh.bonus_pending && points > 0 && eligible >= config.minFirstSale) {
      if (addLedger(member.id, config.signupBonus, 'bonus', `${member.id}:${saleId}`, 'sign-up bonus after first sale')) {
        db.prepare('UPDATE members SET bonus_pending = 0, bonus_sale_id = ? WHERE id = ?').run(saleId, member.id);
        bonus = config.signupBonus;
      }
    }

    // Birthday bonus: first purchase in the member's birthday month (store time), once per year.
    let birthday = 0;
    const bm = db.prepare('SELECT birth_month FROM members WHERE id = ?').get(member.id).birth_month;
    if (bm && points > 0) {
      const when = localParts(sale.sale_date);
      if (when.month === bm && addLedger(member.id, config.birthdayBonus, 'birthday', `${member.id}:${when.year}`, `sale ${saleId}`)) {
        birthday = config.birthdayBonus;
      }
    }
    return { member: member.id, via, points, bonus, ...(birthday ? { birthday } : {}) };
  });
}

function localParts(saleDate) {
  let d = saleDate ? new Date(saleDate) : new Date();
  if (Number.isNaN(d.getTime())) d = new Date();
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, year: 'numeric', month: 'numeric' }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { year: get('year'), month: get('month') };
}

function reverseSale(member, saleId) {
  return tx(() => {
    const s = db.prepare('SELECT * FROM sales WHERE sale_id = ?').get(saleId);
    if (!s || s.voided) return { ignored: 'nothing to reverse' };
    if (s.points_earned) addLedger(member.id, -s.points_earned, 'void', saleId, 'sale voided');
    const fresh = db.prepare('SELECT * FROM members WHERE id = ?').get(member.id);
    if (fresh.bonus_sale_id === saleId) {
      addLedger(member.id, -config.signupBonus, 'bonus_void', `${member.id}:${saleId}`, 'first sale voided');
      db.prepare('UPDATE members SET bonus_pending = 1, bonus_sale_id = NULL WHERE id = ?').run(member.id);
    }
    const bday = db.prepare("SELECT * FROM ledger WHERE kind = 'birthday' AND note = ?").get(`sale ${saleId}`);
    if (bday) addLedger(member.id, -bday.delta, 'birthday_void', bday.ref, 'sale voided');
    db.prepare('UPDATE sales SET voided = 1 WHERE sale_id = ?').run(saleId);
    return { reversed: s.points_earned };
  });
}

// ---------- Redeem ----------
export async function redeem({ phone: rawPhone, points, clientId }) {
  const phone = normalizePhone(rawPhone);
  const tier = config.tiers.find((t) => t.points === Number(points));
  if (!phone) return { status: 'invalid_phone' };
  if (!tier) return { status: 'invalid_tier' };
  if (!clientId || String(clientId).length > 36) return { status: 'invalid_client_id' };
  const member = memberByPhone(phone);
  if (!member) return { status: 'not_member' };

  const had = db.prepare("SELECT 1 FROM ledger WHERE kind = 'redeem' AND ref = ?").get(clientId);
  const refunded = db.prepare("SELECT 1 FROM ledger WHERE kind = 'redeem_refund' AND ref = ?").get(clientId);
  if (had && refunded) return { status: 'failed_earlier', message: 'That attempt failed; start a new one.' };

  if (!had) {
    const ok = tx(() => {
      const fresh = db.prepare('SELECT points FROM members WHERE id = ?').get(member.id);
      if (fresh.points < tier.points) return false;
      addLedger(member.id, -tier.points, 'redeem', clientId, `$${tier.credit} store credit`);
      return true;
    });
    if (!ok) return { status: 'insufficient_points' };
  }

  try {
    // Same client_id on every retry: Lightspeed ignores duplicates, so credit is issued once.
    await issueStoreCredit(member.ls_customer_id, tier.credit, clientId, `Rewards: ${tier.points} pts`);
  } catch (err) {
    if (err.status && err.status >= 400 && err.status < 500 && err.status !== 429) {
      tx(() => addLedger(member.id, tier.points, 'redeem_refund', clientId, 'store credit failed'));
    }
    return { status: 'lightspeed_error', message: String(err.message) };
  }
  const after = db.prepare('SELECT points FROM members WHERE id = ?').get(member.id);
  return { status: 'redeemed', credit: tier.credit, pointsLeft: Math.max(0, after.points), tiers: tiersFor(after.points) };
}
