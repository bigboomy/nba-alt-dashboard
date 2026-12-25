/**
 * NBA dashboard: "Took it / Pass" choices and saved bets (Google Apps Script web app).
 * Paste into the Sheet: Extensions → Apps Script → replace Code.gs → Deploy → Manage deployments → edit (pencil)
 * → Version "New version" → Deploy. Editing the existing deployment keeps the same Web app URL.
 *
 * PIN: put it in Project Settings (gear) → Script properties → property `PIN`, so pasting a new version of this
 * code never needs it. The PIN constant below is only a fallback for older setups.
 *
 * Reads are public: everyone sees your Taken/Passed calls and, for saved bets, ONLY the legs (Mitch 2 Dec: friends see
 * "boomy's bet" on those legs and in their My bets page). Odds, stake, bookie and results in dollars come back only
 * with the PIN (op bets_mine). Writes need the PIN.
 * A lean can be marked before it has a row in the Sheet: the page sends its id and tip time (26 Dec).
 * Rules: a PASS can only be set or changed before tip (no hindsight passes). TOOK can be set any time.
 * A bet can be deleted or edited only before its first leg tips; after that it can only be marked void or cashed out.
 * A deleted bet keeps its row (status DEL); nothing is ever removed from the tab.
 * Writes only the `choices`, `bets` and `push` tabs (created on first use). Never touches cohort / leans / stats / totals.
 * Phone alerts (Mitch 5 Dec): op push_sub saves this phone's web-push subscription to the private `push` tab (never
 * in the public feed). No PIN needed, so friends can turn alerts on too; a phone saved without the PIN is tagged
 * "(friend)" in the device column. Friend saves are capped per hour. The P4 slate job reads that tab and sends the alert; a dead device is marked GONE.
 */
const PIN = 'CHANGE_ME';   // fallback only: prefer the Script property `PIN`
const SHEET_ID = '1OfVQgtxsqubqwPgXdnjxndwm4TnAPfOnpPwvPbKmBJA';
const HEAD = ['pick_id', 'choice', 'set_at', 'tip_utc'];
const BHEAD = ['bet_id', 'slate', 'placed_at', 'legs', 'odds', 'stake', 'book', 'status', 'cash', 'first_tip_utc', 'set_took', 'updated_at'];
const BOOKS = ['Pointsbet', 'TAB', 'Sportsbet', 'Other'];
const VER = '2026-12-26';   // shown in the public feed, so a check can tell which version is live
const LEAN_ID = /^\d{4}-\d{2}-\d{2}\|[A-Z]{2,4}@[A-Z]{2,4}\|[^|]+\|[A-Z0-9+]+\|\d+(\.\d+)?$/;   // date|AWY@HOM|player|STAT|alt
const PUB_DAYS = 8;   // public feed: tonight plus the last 7 days
const PHEAD = ['endpoint', 'sub', 'device', 'added_at', 'status', 'updated_at'];
const PUSH_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
const PUSH_MAX = 60;
const PUSH_FRIEND_HOURLY = 30;

function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function thePin() { const p = PropertiesService.getScriptProperties().getProperty('PIN'); return String(p || PIN).trim(); }

function tab() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName('choices');
  if (!s) {
    s = ss.insertSheet('choices');
    s.getRange(1, 1, 1, HEAD.length).setValues([HEAD]);
    s.getRange('A:D').setNumberFormat('@');
    s.setFrozenRows(1);
  }
  return s;
}

function btab() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName('bets');
  if (!s) {
    s = ss.insertSheet('bets');
    s.getRange(1, 1, 1, BHEAD.length).setValues([BHEAD]);
    s.getRange('A:L').setNumberFormat('@');
    s.setFrozenRows(1);
  }
  return s;
}

function ptab() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let s = ss.getSheetByName('push');
  if (!s) {
    s = ss.insertSheet('push');
    s.getRange(1, 1, 1, PHEAD.length).setValues([PHEAD]);
    s.getRange('A:F').setNumberFormat('@');
    s.setFrozenRows(1);
  }
  return s;
}

// One row per phone, keyed by its push endpoint. Turning alerts off keeps the row (status OFF).
function pushSave(b, on, boomy) {
  const sub = b.sub || {}, ep = String(sub.endpoint || b.endpoint || '');
  if (!PUSH_HOSTS.test(ep) || ep.length > 1000) return out({ ok: false, error: 'Not a push address this app knows' });
  if (on && !(sub.keys && sub.keys.p256dh && sub.keys.auth)) return out({ ok: false, error: 'Subscription is missing its keys' });
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const s = ptab(), v = s.getDataRange().getValues(), now = new Date().toISOString();
    let row = 0, live = 0;
    for (let i = 1; i < v.length; i++) { if (String(v[i][0]) === ep) row = i + 1; else if (!String(v[i][4])) live++; }
    if (on && !row && live >= PUSH_MAX) return out({ ok: false, error: 'Too many phones have alerts on' });
    const clean = on ? JSON.stringify({ endpoint: ep, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } }) : null;
    const dev = String(b.device || '').slice(0, 30) + (boomy ? '' : ' (friend)');
    if (row) {
      if (on) s.getRange(row, 2, 1, 5).setValues([[clean, dev, String(v[row - 1][3] || now), '', now]]);
      else s.getRange(row, 5, 1, 2).setValues([['OFF', now]]);
    } else if (on) s.appendRow([ep, clean, dev, now, '', now]);
    return out({ ok: true, on: on });
  } finally { lock.releaseLock(); }
}

// Sheets can auto-convert text that looks like a date. Read such cells back as the text we wrote.
function cellText(h, x) {
  if (x == null) return '';
  if (x instanceof Date) return h === 'slate' ? Utilities.formatDate(x, 'Australia/Melbourne', 'yyyy-MM-dd') : x.toISOString();
  return String(x);
}

function betRows() {
  const s = btab(), v = s.getDataRange().getValues();
  const rows = [];
  for (let i = 1; i < v.length; i++) {
    if (!v[i][0]) continue;
    const o = { row: i + 1 };
    BHEAD.forEach((h, j) => { o[h] = cellText(h, v[i][j]); });
    try { o.legs = JSON.parse(o.legs || '[]'); } catch (x) { o.legs = []; }
    o.odds = Number(o.odds) || 0; o.stake = Number(o.stake) || 0; o.cash = o.cash === '' ? null : Number(o.cash);
    o.set_took = o.set_took ? o.set_took.split(' ') : [];
    rows.push(o);
  }
  return rows;
}

function writeBet(b) {
  const vals = BHEAD.map(h => h === 'legs' ? JSON.stringify(b.legs) : h === 'set_took' ? (b.set_took || []).join(' ') :
    h === 'cash' ? (b.cash == null ? '' : String(b.cash)) : String(b[h] == null ? '' : b[h]));
  const s = btab(), row = b.row || s.getLastRow() + 1;
  const r = s.getRange(row, 1, 1, BHEAD.length);
  r.setNumberFormat('@');   // plain text, so slate and times are never turned into Dates
  r.setValues([vals]);
}

function pubBet(b) {
  // friends see odds and bookie, never the stake or cash-out amount
  return { bet_id: b.bet_id, slate: b.slate, placed_at: b.placed_at, first_tip_utc: b.first_tip_utc, odds: b.odds, book: b.book,
    status: b.status === 'VOID' || b.status === 'CASH' ? b.status : '',
    legs: b.legs.map(l => ({ id: l.id, b: l.b, g: l.g, p: l.p, s: l.s, alt: l.alt, k: l.k, pk: !!l.pk })) };
}
function fullBet(b) { const o = Object.assign({}, b); delete o.row; return o; }

function doGet() {
  const v = tab().getDataRange().getValues().slice(1).filter(r => r[0] && r[1]);
  const lo = Utilities.formatDate(new Date(Date.now() - PUB_DAYS * 864e5), 'Australia/Melbourne', 'yyyy-MM-dd');
  const bets = betRows().filter(b => b.status !== 'DEL' && b.slate >= lo).map(pubBet);
  return out({ ok: true, ver: VER, choices: v.map(r => ({ pick_id: String(r[0]), choice: String(r[1]), set_at: String(r[2]) })), bets: bets });
}

function tipOf(pickId) {
  // Picks live in cohort, leans (23 Nov) in leans. Both tabs: id in column A, tip_utc in column C.
  const ss = SpreadsheetApp.openById(SHEET_ID);
  for (const name of ['cohort', 'leans']) {
    const c = ss.getSheetByName(name);
    if (!c || c.getLastRow() < 2) continue;
    const v = c.getRange(2, 1, c.getLastRow() - 1, 3).getValues();
    for (let i = 0; i < v.length; i++) if (String(v[i][0]) === pickId) return String(v[i][2] || '');
  }
  return null;
}

/* Set one call in the choices tab. Returns '' on success or an error message. Caller holds the lock. */
function putChoice(id, choice, tip) {
  const s = tab(), v = s.getDataRange().getValues();
  let row = -1, cur = '';
  for (let i = 1; i < v.length; i++) if (String(v[i][0]) === id) { row = i + 1; cur = String(v[i][1]); }
  const tipped = tip && new Date() >= new Date(tip);
  if (tipped && (choice === 'PASS' || cur === 'PASS')) return 'Locked: the game has tipped, so a pass can no longer be set or changed';
  const vals = [[id, choice, new Date().toISOString(), tip]];
  if (row > 0) s.getRange(row, 1, 1, 4).setValues(vals); else s.appendRow(vals[0]);
  return '';
}
function choiceOf(id) {
  const v = tab().getDataRange().getValues();
  for (let i = 1; i < v.length; i++) if (String(v[i][0]) === id) return String(v[i][1]);
  return '';
}
function tipped(b) { return !!b.first_tip_utc && new Date() >= new Date(b.first_tip_utc); }

function doPost(e) {
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= 10) return out({ ok: false, error: 'Too many wrong PINs — try again in an hour' });
  let b;
  try { b = JSON.parse(e.postData.contents); } catch (x) { return out({ ok: false, error: 'bad request' }); }
  const pin = thePin(), pinSet = pin.length >= 4 && !/CHANGE/.test(pin);
  // Alerts work without the PIN (friends). A wrong PIN here is not counted as a failed try.
  if (b.op === 'push_sub' || b.op === 'push_off') {
    const boomy = pinSet && String(b.pin || '').trim() === pin;
    if (!boomy && b.op === 'push_sub') {
      const n = Number(cache.get('pushf') || 0);
      if (n >= PUSH_FRIEND_HOURLY) return out({ ok: false, error: 'Too many phones turned alerts on just now. Try again in an hour' });
      cache.put('pushf', String(n + 1), 3600);
    }
    return pushSave(b, b.op === 'push_sub', boomy);
  }
  if (!pinSet || String(b.pin || '').trim() !== pin) {
    cache.put('fails', String(fails + 1), 3600);
    return out({ ok: false, error: pinSet ? 'Wrong PIN' : 'PIN not set in the script' });
  }
  if (b.op === 'check') return out({ ok: true });
  if (b.op === 'bets_mine') return out({ ok: true, bets: betRows().filter(x => x.status !== 'DEL').map(fullBet) });
  if (b.op === 'bet_save') return betSave(b.bet || {});
  if (b.op === 'bet_del' || b.op === 'bet_edit' || b.op === 'bet_settle') return betChange(b);

  const id = String(b.pick_id || ''), choice = String(b.choice || '');
  if (!id || ['TOOK', 'PASS', ''].indexOf(choice) < 0) return out({ ok: false, error: 'bad pick or choice' });
  let tip = tipOf(id);
  // 26 Dec (Mitch, "All six steps"): a lean has no row until the resolve run, after the games, so Took it / Pass takes a
  // well-formed id with the tip the dashboard sends. The tip must fall on the id's own Melbourne date, so the
  // no-passes-after-tip lock can't be dodged by a missing or wrong time.
  if (tip === null) {
    if (!LEAN_ID.test(id)) return out({ ok: false, error: 'pick not in the Sheet yet' });
    const t = new Date(String(b.tip || ''));
    if (isNaN(t) || Utilities.formatDate(t, 'Australia/Melbourne', 'yyyy-MM-dd') !== id.slice(0, 10)) return out({ ok: false, error: 'Tip time missing. Reload the page and try again.' });
    tip = t.toISOString();
  }
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const err = putChoice(id, choice, tip);
    if (err) return out({ ok: false, error: err });
    return out({ ok: true, pick_id: id, choice: choice });
  } finally { lock.releaseLock(); }
}

function betSave(x) {
  const legs = Array.isArray(x.legs) ? x.legs : [];
  if (!legs.length || legs.length > 20) return out({ ok: false, error: 'A bet needs 1 to 20 legs' });
  // One-tap save (Mitch 2 Dec): the dashboard sends its own combined price; stake and bookie are optional (flat 1u, no bookie).
  const odds = Number(x.odds), stake = x.stake == null || x.stake === '' ? 1 : Number(x.stake), book = String(x.book || '');
  if (!(odds > 1 && odds < 10000)) return out({ ok: false, error: 'Odds must be above 1.00' });
  if (!(stake > 0 && stake < 100000)) return out({ ok: false, error: 'Stake must be above $0' });
  if (book && BOOKS.indexOf(book) < 0) return out({ ok: false, error: 'Unknown bookie' });
  const clean = [], tips = [];
  for (const l of legs) {
    const id = String(l.id || '');
    let tip = id ? tipOf(id) : null;
    // 3 Dec (Mitch): today's leans only reach the leans tab at the resolve run, after the games. Accept a well-formed
    // id (date|AWY@HOM|player|STAT|alt, the shape nba_leans_io.py writes) with the tip the dashboard sends.
    if (tip === null && LEAN_ID.test(id)) {
      const t = new Date(String(l.tip || ''));
      tip = isNaN(t) ? '' : t.toISOString();
    }
    if (tip === null) return out({ ok: false, error: (l.p || 'A leg') + ' is not in the Sheet yet. Try again in a minute.' });
    if (tip) tips.push(tip);
    clean.push({ id: id, b: String(l.b || ''), g: String(l.g || ''), p: String(l.p || ''), s: String(l.s || ''), alt: Number(l.alt), o: Number(l.o) || null, k: String(l.k || ''), pk: !!l.pk, tip: tip });
  }
  const first = tips.sort()[0] || '';
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const setTook = [];
    clean.forEach(l => { if (choiceOf(l.id) !== 'TOOK' && !putChoice(l.id, 'TOOK', l.tip)) setTook.push(l.id); });
    const now = new Date().toISOString();
    const bet = { bet_id: 'B' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36), slate: String(x.slate || '').slice(0, 10),
      placed_at: now, legs: clean.map(l => { const o = Object.assign({}, l); delete o.tip; return o; }), odds: odds, stake: stake, book: book,
      status: '', cash: null, first_tip_utc: first, set_took: setTook, updated_at: now };
    writeBet(bet);
    return out({ ok: true, bet: fullBet(bet) });
  } finally { lock.releaseLock(); }
}

function betChange(b) {
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    const all = betRows(), bet = all.filter(x => x.bet_id === String(b.bet_id || ''))[0];
    if (!bet || bet.status === 'DEL') return out({ ok: false, error: 'Bet not found' });
    const now = new Date().toISOString();
    if (b.op === 'bet_del' || b.op === 'bet_edit') {
      if (tipped(bet)) return out({ ok: false, error: 'Locked: a leg has tipped. Mark it void or cashed out instead.' });
      if (b.op === 'bet_del') {
        bet.status = 'DEL';
        // Clear the Taken calls this bet set, unless another live bet still holds that leg.
        const held = {};
        all.forEach(o => { if (o.bet_id !== bet.bet_id && o.status !== 'DEL') o.legs.forEach(l => { held[l.id] = 1; }); });
        bet.set_took.forEach(id => { if (!held[id] && choiceOf(id) === 'TOOK') putChoice(id, '', tipOf(id) || ''); });
      } else {
        const odds = Number(b.odds), stake = Number(b.stake), book = String(b.book || bet.book);
        if (!(odds > 1) || !(stake > 0) || BOOKS.indexOf(book) < 0) return out({ ok: false, error: 'Check the odds, stake and bookie' });
        bet.odds = odds; bet.stake = stake; bet.book = book;
      }
    } else {
      const st = String(b.status || '');
      if (['VOID', 'CASH', ''].indexOf(st) < 0) return out({ ok: false, error: 'bad status' });
      if (st && !tipped(bet)) return out({ ok: false, error: 'Before tip, delete the bet instead.' });
      const cash = st === 'CASH' ? Number(b.cash) : null;
      if (st === 'CASH' && !(cash >= 0)) return out({ ok: false, error: 'Enter the cash-out amount' });
      bet.status = st; bet.cash = cash;
    }
    bet.updated_at = now;
    writeBet(bet);
    return out({ ok: true, bet: fullBet(bet) });
  } finally { lock.releaseLock(); }
}
