/*
 * Screen code for Shoe & Odds. The rules and the math live in engine.js (window.BJ).
 */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const OLD_STORE = 'shoe-odds-v1';
  const INDEX_KEY = 'shoe-odds-profiles';
  const profileKey = (id) => 'shoe-odds-p:' + id;
  const DATA_VERSION = 2;
  const ACTIONS = ['H', 'S', 'D', 'P', 'R'];
  const ACTION_KEYS = { h: 'H', s: 'S', d: 'D', p: 'P', r: 'R' };
  const AVAIL_KEY = { H: 'hit', S: 'stand', D: 'double', P: 'split', R: 'surrender' };
  const CHIPS = [5, 25, 100, 500];
  const UP_NAMES = { 1: 'A', 10: '10' };

  const DEFAULT_SETTINGS = {
    rules: Object.assign({}, BJ.DEFAULT_RULES),
    bots: ['basic', 'mimic', 'counter'],
    seatPos: 1,
    startBankroll: 1000,
    botBet: 25,
    speed: 650,
    showOdds: true,
    coach: 'hint',
    showCount: true,
    minBet: 5,
    maxBet: 1000,
  };

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  // Saved data lives in localStorage: one index of profiles, and one record per profile.
  // Every access is wrapped, because some browsers block storage.
  function storeGet(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
  }
  function storeSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }
  function storeDel(key) {
    try { localStorage.removeItem(key); } catch (e) { /* nothing to remove */ }
  }
  const storageOK = storeSet('shoe-odds-test', 1);
  storeDel('shoe-odds-test');

  function loadProfiles() {
    let idx = storeGet(INDEX_KEY);
    if (!idx || !Array.isArray(idx.list) || !idx.list.length) {
      idx = { active: 'p1', list: [{ id: 'p1', name: 'Player 1' }] };
      // Move progress from the first version of the game into the first profile.
      const old = storeGet(OLD_STORE);
      if (old) { storeSet(profileKey('p1'), old); storeDel(OLD_STORE); }
      storeSet(INDEX_KEY, idx);
    }
    if (!idx.list.some((x) => x.id === idx.active)) idx.active = idx.list[0].id;
    return idx;
  }
  const profiles = loadProfiles();
  const activeProfile = () => profiles.list.find((x) => x.id === profiles.active);

  // These objects keep their identity; applyData() refills them when a profile loads.
  const S = {};
  const human = BJ.makeSeat({ name: 'You', type: 'human' });
  let rebuys = 0;
  let history = [];
  let simResults = [];
  let lastBet = 25;
  let sessionStart = 0;

  let table = null;
  let busy = false;
  let coachFeedback = null;
  let countCheck = null;
  let roundSummary = null;
  let coachShort = null;
  let logLines = [];
  let oddsCache = { key: null, odds: null };
  let shownCards = new WeakMap();
  let view = 'table';

  function newDrillStats() {
    return { n: 0, correct: 0, streak: 0, best: 0, byKind: { hard: [0, 0], soft: [0, 0], pairs: [0, 0] }, misses: [] };
  }
  const drill = { focus: 'hitstand', stats: newDrillStats(), spot: null, answer: null, retry: [] };

  function currentData() {
    return {
      v: DATA_VERSION,
      settings: S,
      human: { bankroll: human.bankroll, stats: human.stats, rebuys },
      history: history.slice(-1000),
      simResults: simResults.slice(0, 30),
      drill: { focus: drill.focus, stats: drill.stats },
      lastBet,
      table: table ? table.snapshot() : null,
    };
  }

  // Called after every move, so a reload never undoes a decision or returns a bet.
  function save() {
    storeSet(profileKey(profiles.active), currentData());
  }

  function replaceContents(target, source) {
    for (const k of Object.keys(target)) delete target[k];
    Object.assign(target, source);
  }

  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const pickNum = (x, lo, hi, def) => (isNum(x) && x >= lo && x <= hi ? x : def);
  const pickBool = (x, def) => (typeof x === 'boolean' ? x : def);
  const pickOne = (x, list, def) => (list.includes(x) ? x : def);

  // Keeps only values the game understands, so a damaged save or a bad import
  // falls back to defaults field by field and never stops the game.
  function sanitize(data) {
    const d = data && typeof data === 'object' ? data : {};
    const D = DEFAULT_SETTINGS;
    const R = BJ.DEFAULT_RULES;
    const s = d.settings && typeof d.settings === 'object' ? d.settings : {};
    const r = s.rules && typeof s.rules === 'object' ? s.rules : {};
    const settings = {
      rules: {
        decks: pickOne(r.decks, [1, 2, 4, 5, 6, 8], R.decks),
        hitSoft17: pickBool(r.hitSoft17, R.hitSoft17),
        blackjackPays: pickOne(r.blackjackPays, [1, 1.2, 1.5], R.blackjackPays),
        doubleAfterSplit: pickBool(r.doubleAfterSplit, R.doubleAfterSplit),
        surrender: pickBool(r.surrender, R.surrender),
        maxHands: pickOne(r.maxHands, [2, 3, 4], R.maxHands),
        resplitAces: pickBool(r.resplitAces, R.resplitAces),
        penetration: pickNum(r.penetration, 0.5, 0.85, R.penetration),
      },
      bots: Array.isArray(s.bots) ? s.bots.filter((b) => BJ.BOT_STYLES[b]).slice(0, 6) : D.bots.slice(),
      seatPos: Math.round(pickNum(s.seatPos, 0, 6, D.seatPos)),
      startBankroll: pickNum(s.startBankroll, 100, 1e9, D.startBankroll),
      botBet: pickOne(s.botBet, [5, 10, 25, 100], D.botBet),
      speed: pickOne(s.speed, [0, 250, 650, 1100], D.speed),
      showOdds: pickBool(s.showOdds, D.showOdds),
      coach: pickOne(s.coach, ['hint', 'after', 'off'], D.coach),
      showCount: pickBool(s.showCount, D.showCount),
      minBet: D.minBet,
      maxBet: D.maxBet,
    };
    const h = d.human && typeof d.human === 'object' && isNum(d.human.bankroll) && d.human.bankroll >= 0 ? d.human : null;
    let stats = null;
    if (h && h.stats && typeof h.stats === 'object') {
      stats = BJ.newStats();
      for (const k of Object.keys(stats)) if (isNum(h.stats[k])) stats[k] = h.stats[k];
      stats.mistakes = Array.isArray(h.stats.mistakes) ? h.stats.mistakes.filter((m) => m && typeof m === 'object').slice(-50) : [];
    }
    const ds = d.drill && d.drill.stats && typeof d.drill.stats === 'object' ? d.drill.stats : null;
    let drillStats = null;
    if (ds) {
      drillStats = newDrillStats();
      for (const k of ['n', 'correct', 'streak', 'best']) if (isNum(ds[k])) drillStats[k] = ds[k];
      for (const k of Object.keys(drillStats.byKind)) {
        const v = ds.byKind && ds.byKind[k];
        if (Array.isArray(v) && v.length === 2 && v.every(isNum)) drillStats.byKind[k] = v.slice();
      }
      if (Array.isArray(ds.misses)) drillStats.misses = ds.misses.filter((m) => m && typeof m.text === 'string').slice(-30);
    }
    return {
      settings,
      human: h ? { bankroll: h.bankroll, stats, rebuys: Math.round(pickNum(h.rebuys, 0, 1e6, 0)) } : null,
      history: Array.isArray(d.history) ? d.history.filter((x) => x && isNum(x.b) && isNum(x.e)).slice(-1000) : [],
      simResults: Array.isArray(d.simResults)
        ? d.simResults.filter((x) => x && BJ.BOT_STYLES[x.style] && isNum(x.edge) && isNum(x.se) && isNum(x.rounds)).slice(0, 30)
        : [],
      drill: { focus: d.drill && BJ.DRILL_FOCUS[d.drill.focus] ? d.drill.focus : 'hitstand', stats: drillStats },
      lastBet: pickNum(d.lastBet, DEFAULT_SETTINGS.minBet, DEFAULT_SETTINGS.maxBet, 25),
      table: d.table && typeof d.table === 'object' ? d.table : null,
    };
  }

  // Loads one profile's data (or defaults when data is empty) into the game.
  function applyData(data) {
    const d = sanitize(data);
    replaceContents(S, d.settings);
    replaceContents(human, BJ.makeSeat({ name: 'You', type: 'human', bankroll: d.human ? d.human.bankroll : S.startBankroll }));
    if (d.human && d.human.stats) {
      human.stats = d.human.stats;
      if (!isNum(human.stats.lowBankroll)) human.stats.lowBankroll = human.bankroll;
    }
    rebuys = d.human ? d.human.rebuys : 0;
    history = d.history;
    simResults = d.simResults;
    lastBet = d.lastBet;
    drill.focus = d.drill.focus;
    drill.stats = Object.assign(newDrillStats(), d.drill.stats || {});
    drill.spot = null;
    drill.answer = null;
    drill.retry = [];
    coachFeedback = null;
    coachShort = null;
    countCheck = null;
    roundSummary = null;
    oddsCache = { key: null, odds: null };
    shownCards = new WeakMap();
    draft = null;
    table = null;
    if (d.table) {
      try { restoreTable(d.table); } catch (e) { table = null; }
    }
    if (!table) buildTable();
    human.pendingBet = human.inRound ? human.pendingBet : Math.min(lastBet, human.bankroll);
    sessionStart = human.inRound ? human.roundStart : human.bankroll;
  }

  // Puts a saved table back. The human seat in the save becomes the live `human` object.
  function restoreTable(snap) {
    const t = BJ.Table.fromSnapshot(snap);
    const i = t.seats.findIndex((x) => x.type === 'human');
    if (i < 0 || t.seats.filter((x) => x.type === 'human').length !== 1) throw new Error('The save needs exactly one human seat');
    // A table saved under other rules than the settings cannot continue.
    if (rulesKey(t.rules) !== rulesKey(S.rules)) throw new Error('The saved table uses other rules');
    replaceContents(human, t.seats[i]);
    t.seats[i] = human;
    table = t;
    logLines = [];
    const midHand = !['betting', 'roundOver'].includes(t.phase);
    addLog('info', midHand ? 'Welcome back. Your saved hand continues.' : 'Welcome back. The shoe and the count are as you left them.');
  }

  function buildTable() {
    table = new BJ.Table(S.rules);
    const seats = S.bots.slice(0, 6).map((style, i) =>
      BJ.makeSeat({ name: BJ.BOT_NAMES[i], type: 'bot', style, bankroll: 1000, baseBet: S.botBet }));
    seats.splice(Math.min(S.seatPos, seats.length), 0, human);
    table.seats = seats;
    human.hands = [];
    human.inRound = false;
    coachFeedback = null;
    countCheck = null;
    logLines = [];
    addLog('shuffle', 'New table: ' + S.rules.decks + ' decks shuffled. ' + (seats.length - 1) + ' computer player' + (seats.length === 2 ? '' : 's') + ' sit down.');
  }

  // ---------------------------------------------------------------------------
  // Formatting
  // ---------------------------------------------------------------------------

  const money = (n) => {
    const a = Math.abs(n);
    const d = Number.isInteger(Math.round(a * 100) / 100) ? 0 : 2;
    return (n < 0 ? '-$' : '$') + a.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  };
  const signedMoney = (n) => (n > 0 ? '+' : '') + money(n);
  const pct = (x, d = 1) => (x * 100).toFixed(d) + '%';
  const signedPct = (x, d = 1) => (x > 0 ? '+' : x < 0 ? '−' : '') + Math.abs(x * 100).toFixed(d) + '%';
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const upName = (v) => UP_NAMES[v] || String(v);
  const payoutName = (p) => (Math.abs(p - 1.5) < 1e-9 ? '3 to 2' : Math.abs(p - 1.2) < 1e-9 ? '6 to 5' : '1 to 1');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  function seatPosName(i, n) {
    if (n === 1) return 'only seat';
    if (i === 0) return 'first base';
    if (i === n - 1) return 'third base';
    return 'seat ' + (i + 1);
  }

  // ---------------------------------------------------------------------------
  // Table rendering
  // ---------------------------------------------------------------------------

  // A card slides in the first time it is drawn. The hole card flips in place.
  function cardHTML(c, hidden) {
    const anim = shownCards.has(c) ? '' : ' deal-in';
    shownCards.set(c, true);
    if (hidden) return '<div class="card back' + anim + '" role="img" aria-label="Face-down card"></div>';
    const red = c.suit === '♥' || c.suit === '♦';
    return '<div class="card' + (red ? ' red' : '') + anim + '" role="img" aria-label="' + c.rank + c.suit + '">' +
      '<span class="corner">' + c.rank + '<small>' + c.suit + '</small></span><span class="pip">' + c.suit + '</span></div>';
  }
  function renderFelt() {
    const t = table;
    const r = S.rules;
    // Dealer
    const d = t.dealer;
    $('dealer-cards').innerHTML = d.cards.map((c, i) => cardHTML(c, i === 1 && d.holeHidden)).join('');
    let dt = '';
    if (d.cards.length) {
      if (d.holeHidden) dt = '<span class="tot">shows ' + upName(d.cards[0].value) + '</span>';
      else dt = '<span class="tot">' + esc(BJ.describeHand(d.cards)) + '</span>';
    }
    $('dealer-total').innerHTML = dt;

    // Shoe and discard tray
    const shoe = t.shoe;
    const left = shoe.remaining;
    $('shoe').innerHTML = 'Shoe<div class="shoe-box" title="Cards left in the shoe. The yellow mark is the cut card.">' +
      '<div class="shoe-fill" style="width:' + (left / shoe.total * 100).toFixed(1) + '%"></div>' +
      '<div class="shoe-cut" style="left:' + ((1 - r.penetration) * 100).toFixed(1) + '%"></div></div>' +
      '<div class="shoe-label">' + left + ' cards · ' + shoe.decksRemaining.toFixed(1) + ' decks</div>';
    $('tray').innerHTML = 'Discards<div class="shoe-label">' + shoe.discards + ' cards</div>' +
      (shoe.cutCardOut ? '<div class="shoe-label" style="color:#ffd23f">Cut card is out: shuffle next hand</div>' : '');

    $('felt-print').innerHTML = '<div class="big">Blackjack pays ' + payoutName(r.blackjackPays) + '</div>' +
      '<div class="small">Dealer must ' + (r.hitSoft17 ? 'hit' : 'stand on') + ' soft 17 · Insurance pays 2 to 1 · ' + r.decks + ' deck' + (r.decks > 1 ? 's' : '') + ' · $' + S.minBet + ' to $' + S.maxBet.toLocaleString() + '</div>';

    // Seats
    const cur = t.current();
    const n = t.seats.length;
    $('seats').innerHTML = t.seats.map((seat, i) => {
      const you = seat === human;
      const isTurn = cur && cur.seat === seat;
      const cls = 'seat' + (you ? ' you' : '') + (seat.hands.length > 1 ? ' split' : '') + (isTurn ? ' turn' : '') + (!seat.inRound && t.phase !== 'betting' && t.phase !== 'roundOver' ? ' out' : '');
      let hands = '';
      if (seat.hands.length) {
        hands = seat.hands.map((h, hi) => {
          const active = isTurn && cur.handIndex === hi && seat.hands.length > 1;
          let res = '';
          if (h.result) {
            const label = { win: 'Win', blackjack: 'Blackjack', lose: 'Lose', bust: 'Bust', push: 'Push', surrender: 'Surrender' }[h.result];
            res = ' <span class="result ' + h.result + '">' + label + (h.net ? ' ' + signedMoney(h.net) : '') + '</span>';
          }
          return '<div class="hand' + (active ? ' active' : '') + '"><div class="cards">' + h.cards.map((c) => cardHTML(c, false)).join('') + '</div>' +
            '<div><span class="tot">' + esc(BJ.describeHand(h.cards)) + '</span> <span class="bet-chip">$' + h.bet + '</span>' + res + '</div></div>';
        }).join('');
      } else if (you && human.pendingBet > 0) {
        hands = '<div class="hand"><span class="bet-chip">$' + human.pendingBet + '</span></div>';
      }
      const ins = seat.insurance ? ' · insured ' + money(seat.insurance) : '';
      const style = you ? 'You' : BJ.BOT_STYLES[seat.style].label;
      return '<div class="' + cls + '"><div class="seat-name">' + esc(seat.name) + '</div>' +
        '<div class="seat-style">' + esc(style) + ' · ' + seatPosName(i, n) + '</div>' +
        '<div class="hands">' + hands + '</div>' +
        '<div class="seat-bank">' + money(seat.bankroll) + ins + '</div></div>';
    }).join('');

    // Phone view: the other players as a thin strip with their totals.
    $('others').innerHTML = t.seats.filter((s) => s !== human).map((seat) => {
      const isTurn = cur && cur.seat === seat;
      let info = '<span class="num">—</span>';
      if (seat.hands.length) {
        info = seat.hands.map((h) => {
          const res = h.result ? ' <span class="result ' + h.result + '">' + { win: 'Win', blackjack: 'BJ', lose: 'Lose', bust: 'Bust', push: 'Push', surrender: 'Surr' }[h.result] + '</span>' : '';
          return '<span class="num">' + esc(BJ.describeHand(h.cards).replace('bust with ', 'bust ')) + '</span>' + res;
        }).join(' ');
      }
      return '<div class="other' + (isTurn ? ' turn' : '') + '"><b>' + esc(seat.name) + '</b>' + info + '</div>';
    }).join('');
  }

  function renderHeader() {
    $('bankroll').textContent = money(human.bankroll);
    const net = human.bankroll - sessionStart;
    const el = $('session-net');
    el.textContent = signedMoney(net);
    el.className = net > 0 ? 'pos' : net < 0 ? 'neg' : '';
  }

  function isHumanTurn() {
    const cur = table.current();
    return !!cur && cur.seat === human;
  }

  function renderControls() {
    const t = table;
    const c = $('controls');
    const phase = t.phase;
    if (phase === 'insurance' && human.inRound && !human.insuranceDecided) {
      const amount = human.hands[0].bet / 2;
      const bj = BJ.isNatural(human.hands[0].cards);
      const canPay = human.bankroll >= amount;
      c.innerHTML = '<div class="prompt">' + (bj
        ? 'You have blackjack and the dealer shows an Ace. Take even money (a sure 1 to 1 win)?'
        : 'The dealer shows an Ace. Insurance costs ' + money(amount) + ' and pays 2 to 1 if the dealer has blackjack.') + '</div>' +
        '<div class="row"><button class="btn" id="ins-yes"' + (canPay ? '' : ' disabled') + '>' + (bj ? 'Take even money' : 'Take insurance') + ' <kbd>I</kbd></button>' +
        '<button class="btn" id="ins-no">' + (bj ? 'No, play it out' : 'No insurance') + ' <kbd>N</kbd></button></div>';
      $('ins-yes').onclick = () => humanInsurance(true);
      $('ins-no').onclick = () => humanInsurance(false);
      return;
    }
    if (phase === 'playing' && isHumanTurn() && !busy) {
      const cur = t.current();
      const av = t.available();
      const rec = S.coach === 'hint' ? t.recommend() : null;
      const o = S.showOdds ? currentOdds() : null;
      const handLabel = (cur.seat.hands.length > 1 ? 'Hand ' + (cur.handIndex + 1) + ': ' : 'Your hand: ') + BJ.describeHand(cur.hand.cards);
      // Each move button carries its own expected value, so the odds sit where you tap.
      c.innerHTML = '<div class="prompt play">' + esc(handLabel) + ' against the dealer\'s ' + upName(t.upCard.value) + '</div><div class="row actions">' +
        ACTIONS.map((a) => {
          const ok = av[AVAIL_KEY[a]];
          const v = o && ok && o[AVAIL_KEY[a]];
          const ev = v ? '<span class="m-ev ' + (v.ev >= 0 ? 'pos' : 'neg') + '">' + signedPct(v.ev) + '</span>' : '';
          return '<button class="btn move' + (rec === a ? ' rec' : '') + '" data-act="' + a + '"' + (ok ? '' : ' disabled') +
            (rec === a ? ' aria-description="Coach\'s pick"' : '') + '><span class="m-name">' + BJ.ACTION_NAMES[a] + ' <kbd>' + a + '</kbd></span>' + ev + '</button>';
        }).join('') + '</div>';
      c.querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => humanAct(b.dataset.act); });
      return;
    }
    if (phase === 'betting' || phase === 'roundOver') {
      if (human.bankroll < S.minBet) {
        c.innerHTML = '<div class="prompt">You are out of chips.</div><div class="row"><button class="btn primary" id="rebuy">Buy in again for ' + money(S.startBankroll) + '</button></div>' +
          '<div class="hint">A real bankroll does not refill. The Stats tab shows how fast the house edge and bad luck can empty one.</div>';
        $('rebuy').onclick = rebuy;
        return;
      }
      const bet = human.pendingBet;
      const valid = bet >= S.minBet && bet <= Math.min(S.maxBet, human.bankroll);
      let summary = '';
      if (phase === 'roundOver' && roundSummary !== null) {
        const r = roundSummary;
        summary = '<div class="prompt">' + (r > 0 ? 'You won ' + money(r) + ' this hand.' : r < 0 ? 'You lost ' + money(-r) + ' this hand.' : 'You broke even this hand.') + '</div>';
      }
      c.innerHTML = summary + '<div class="row">' +
        CHIPS.map((v) => '<button class="chip c' + v + '" data-chip="' + v + '"' + (bet + v > Math.min(S.maxBet, human.bankroll) ? ' disabled' : '') + ' aria-label="Add $' + v + '">' + v + '</button>').join('') +
        '<div class="bet-display">Bet <b>' + money(bet) + '</b></div>' +
        '<button class="btn" id="clear-bet"' + (bet ? '' : ' disabled') + '>Clear</button>' +
        '<button class="btn primary" id="deal"' + (valid ? '' : ' disabled') + '>Deal <kbd>Enter</kbd></button></div>' +
        (valid ? '' : '<div class="hint">Place a bet from ' + money(S.minBet) + ' to ' + money(Math.min(S.maxBet, human.bankroll)) + '.</div>');
      c.querySelectorAll('[data-chip]').forEach((b) => {
        b.onclick = () => { human.pendingBet += Number(b.dataset.chip); renderAll(); };
      });
      $('clear-bet').onclick = () => { human.pendingBet = 0; renderAll(); };
      $('deal').onclick = deal;
      return;
    }
    const cur = t.current();
    const who = phase === 'dealer' ? 'The dealer plays' : cur ? cur.seat.name + ' is playing' : 'Dealing';
    // Disabled move buttons keep the dock the same height while others play.
    c.innerHTML = '<div class="prompt">' + esc(who) + '…</div><div class="hint">Watch the cards. Each card that you see changes the count and the odds.</div>' +
      '<div class="row actions waiting">' + ACTIONS.map((a) => '<button class="btn move" disabled><span class="m-name">' + BJ.ACTION_NAMES[a] + '</span></button>').join('') + '</div>';
  }

  function currentOdds() {
    const cur = table.current();
    if (!cur) return null;
    const key = table.roundNo + ':' + cur.seatIndex + ':' + cur.handIndex + ':' + cur.hand.cards.length + ':' + table.shoe.pos;
    if (oddsCache.key !== key) oddsCache = { key, odds: table.odds() };
    return oddsCache.odds;
  }

  // [code, label, odds] for each move that is allowed now.
  function allowedOdds(o, av) {
    return [['H', 'Hit', o.hit], ['S', 'Stand', o.stand], ['D', 'Double', o.double], ['P', 'Split', o.split], ['R', 'Surrender', o.surrender]]
      .filter((x) => x[2] && av[AVAIL_KEY[x[0]]]);
  }

  function evRow(label, ev, best) {
    const w = Math.min(Math.abs(ev), 1) * 50;
    const cls = ev >= 0 ? 'pos' : 'neg';
    return '<div class="ev-row' + (best ? ' best' : '') + '"><span>' + label + '</span><div class="ev-track"><div class="ev-bar ' + cls + '" style="width:' + w.toFixed(1) + '%"></div></div>' +
      '<span class="ev-val ' + cls + '">' + signedPct(ev) + '</span></div>';
  }

  // The read: one panel that answers the question of the moment.
  // Your turn: the coach's pick, every move ranked by expected value, the risks.
  // Between hands: the result, then what the next hand costs on average.
  // scale: the EV that fills the bar. It is shared by every move in the list.
  function rung(label, ev, bet, best, pick, scale) {
    const w = Math.min(Math.abs(ev) / scale, 1) * 50;
    const cls = ev >= 0 ? 'pos' : 'neg';
    return '<div class="rung' + (best ? ' best' : '') + (pick ? ' pick' : '') + '" role="listitem">' +
      '<span class="r-name">' + label + '</span>' +
      '<span class="ev-track"><span class="ev-bar ' + cls + '" style="width:' + w.toFixed(1) + '%"></span></span>' +
      '<span class="r-ev ' + cls + '">' + signedPct(ev) + '</span>' +
      '<span class="r-money ' + cls + '">' + signedMoney(Math.round(ev * bet * 100) / 100) + '</span></div>';
  }
  const fact = (label, value, cls) => '<div class="fact"><b class="' + (cls || '') + '">' + value + '</b><span>' + label + '</span></div>';
  const verdict = (move, why, cls) => '<p class="verdict' + (cls ? ' ' + cls : '') + '"><span class="v-move">' + move + '</span>' + (why ? '<span class="v-why">' + why + '</span>' : '') + '</p>';

  function dealerDist(up) {
    const comp = BJ.freshComposition(S.rules.decks);
    comp[up]--;
    return BJ.dealerOutcomes(up, comp, S.rules, up === 1 || up === 10);
  }

  function renderRead() {
    const p = $('read');
    const t = table;
    const fb = S.coach !== 'off' && coachFeedback ? coachFeedback : '';

    if (t.phase === 'insurance' && human.inRound && !human.insuranceDecided) {
      const ins = t.insuranceOdds();
      const bj = BJ.isNatural(human.hands[0].cards);
      let html = '<h2 class="read-head">The dealer shows an Ace</h2>';
      if (S.coach === 'hint') {
        html += ins.good
          ? verdict(bj ? 'Take even money' : 'Take insurance', 'More than 1 in 3 unseen cards are tens, so this bet wins money on average.')
          : verdict(bj ? 'Play it out' : 'No insurance', 'Insurance wins only when the hole card is a ten. It needs better than 1 time in 3 to pay off, and this shoe does not give that.');
        if (S.showCount && (t.shoe.trueCount >= 3) !== ins.good) {
          html += '<p class="read-note">The +3 count rule says ' + (ins.good ? 'no' : 'yes') + ' here, but it is an estimate. This advice uses the exact cards left.</p>';
        }
      }
      if (S.showOdds) {
        html += '<div class="facts-row">' + fact('Chance of dealer blackjack', pct(ins.pTen)) + fact('Needed to break even', '33.3%') +
          fact('Result per $1 insured', signedPct(ins.ev), ins.good ? 'pos' : 'neg') + '</div>';
      }
      p.innerHTML = html;
      return;
    }

    if (t.phase === 'playing' && isHumanTurn()) {
      const cur = t.current();
      const upV = t.upCard.value;
      const multi = cur.seat.hands.length > 1;
      let html = fb + '<h2 class="read-head">' + (multi ? 'Hand ' + (cur.handIndex + 1) + ': your ' : 'Your ') +
        esc(BJ.describeHand(cur.hand.cards)) + ' against the dealer\'s ' + upName(upV) + '</h2>';
      const rec = S.coach === 'hint' ? t.recommend() : null;
      if (rec) html += verdict(BJ.ACTION_NAMES[rec], esc(BJ.strategyReason(cur.hand.cards, upV, rec)));
      else if (S.coach === 'after') html += '<p class="read-note">Make your move. The coach checks it after you act.</p>';
      if (S.showOdds) {
        const o = currentOdds();
        const bet = cur.hand.bet;
        const list = allowedOdds(o, t.available()).sort((a, b) => b[2].ev - a[2].ev);
        // Never below 25%, so a near tie still looks like one.
        const scale = Math.max(0.25, ...list.map((x) => Math.abs(x[2].ev)));
        html += '<div class="ladder" role="list" aria-label="Moves ranked by average result">' +
          list.map(([code, label, v], i) => rung(label, v.ev, bet, i === 0, code === rec, scale)).join('') + '</div>';
        if (list.length > 1) {
          const gap = list[0][2].ev - list[1][2].ev;
          html += '<p class="read-note">' + (list[0][2].ev < 0 ? 'Every move loses on average here, so pick the one that loses least. ' : '') + list[0][1] + ' beats ' + list[1][1] + ' by ' + pct(gap) + ' of your bet, about ' + money(Math.round(gap * bet * 100) / 100) + ' on this hand.' +
            (rec && list[0][0] !== rec ? ' With the exact cards left in this shoe, ' + list[0][1] + ' edges out basic strategy here.' : '') + '</p>';
        }
        html += '<div class="facts-row">' +
          fact('Bust if you hit', pct(o.hit.bust, 0), o.hit.bust >= 0.5 ? 'neg' : '') +
          fact('Dealer busts', pct(o.dealer[5], 0)) +
          fact('Win if you stand', pct(o.stand.win, 0)) + '</div>' +
          '<details class="more"><summary>What these numbers mean</summary>' +
          '<p>Each percentage is the expected value (EV): your average win or loss per $1 bet if you could replay this exact spot many times. The dollar figure applies it to your ' + money(bet) + ' bet. The math uses the real cards left in this shoe.</p>' +
          '<p>If you stand: win ' + pct(o.stand.win, 0) + ', push ' + pct(o.stand.push, 0) + ', lose ' + pct(o.stand.lose, 0) + '.</p></details>';
      }
      p.innerHTML = html;
      return;
    }

    if (t.phase === 'betting' || t.phase === 'roundOver') {
      let html = '';
      if (t.phase === 'roundOver' && roundSummary !== null) {
        const r = roundSummary;
        const st = human.stats;
        html += verdict(r > 0 ? 'You won ' + money(r) : r < 0 ? 'You lost ' + money(-r) : 'Push',
          r === 0 ? 'You broke even on this hand.' : r < 0 && S.coach !== 'off' && human.roundDecisions > 0 && human.roundMistakes === 0 ? 'You played it right. The best move still loses often; it wins out over many hands.' : '',
          r > 0 ? 'won' : r < 0 ? 'lost' : '');
        // The feedback below covers only the last move, so say when an earlier one went wrong.
        if (S.coach !== 'off' && human.roundMistakes > 0 && human.roundDecisions > 1) {
          html += '<p class="read-note"><b>' + mistakesText() + '</b> in ' + human.roundDecisions + ' decisions this hand. Your last one:</p>';
        }
        html += fb;
        if (S.coach !== 'off' && st.decisions) {
          html += '<p class="read-note">You have made the basic strategy move on ' + st.correct + ' of ' + st.decisions + ' decisions (' + pct(st.correct / st.decisions, 0) + ').</p>';
        }
      } else {
        html += '<h2 class="read-head">Place your bet</h2>';
      }
      const edge = BJ.houseEdgeEstimate(S.rules).total;
      const bet = human.pendingBet || S.minBet;
      html += '<div class="facts-row">' + fact('House edge with perfect play', edge.toFixed(2) + '%') +
        fact('Average cost of a ' + money(bet) + ' hand', money(Math.round(edge * bet) / 100));
      if (S.showCount) {
        const u = BJ.counterUnits(t.shoe.trueCount);
        html += fact('A counter bets now', u + ' unit' + (u > 1 ? 's' : ''), u > 1 ? 'pos' : '');
      }
      html += '</div>';
      if (!(t.phase === 'roundOver' && roundSummary !== null)) {
        html += '<p class="read-note">With perfect play you still lose about 49% of hands and win about 42.5%. Blackjacks, doubles and splits win back most of that gap.</p>';
      }
      p.innerHTML = html;
      return;
    }

    // Someone else is playing, or the dealer is.
    const cur = t.current();
    let html = fb + '<h2 class="read-head">' + (t.phase === 'dealer' ? 'The dealer plays' : cur ? esc(cur.seat.name) + ' is playing' : 'Dealing') + '</h2>';
    if (S.showOdds && t.dealer.cards.length) {
      const up = t.upCard.value;
      const dist = dealerDist(up);
      const shades = [18, 30, 44, 60, 78].map((m) => 'color-mix(in oklab, var(--ink) ' + m + '%, transparent)');
      html += '<p class="read-note">From a' + (up === 1 || up === 8 ? 'n ' : ' ') + upName(up) + ' the dealer busts <b>' + pct(dist[5], 0) + '</b> of the time. ' +
        (up >= 2 && up <= 6 ? 'It is a weak card, so players stand on more hands and double more often.' : 'It is a strong card, so players must take more risk to beat it.') + '</p>' +
        '<div class="dist" role="img" aria-label="Dealer final totals">' + dist.map((x, i) =>
          '<div style="flex:' + x.toFixed(4) + ';background:' + (i === 5 ? 'var(--good)' : shades[i]) + '" title="' + (i === 5 ? 'Bust' : 17 + i) + ': ' + pct(x) + '"></div>').join('') + '</div>' +
        '<div class="dist-legend">' + ['17', '18', '19', '20', '21', 'Bust'].map((l, i) =>
          '<span><i style="background:' + (i === 5 ? 'var(--good)' : shades[i]) + '"></i>' + l + ' ' + pct(dist[i], 0) + '</span>').join('') + '</div>';
    }
    p.innerHTML = html;
  }

  function feedbackHTML(fb, odds) {
    const evs = { H: odds.hit.ev, S: odds.stand.ev, D: odds.double && odds.double.ev, P: odds.split && odds.split.ev, R: odds.surrender && odds.surrender.ev };
    const recName = BJ.ACTION_NAMES[fb.recommended];
    const reason = esc(BJ.strategyReason(fb.cards, fb.up, fb.recommended));
    if (fb.correct) {
      return '<div class="coach-msg ok"><span class="coach-tag ok">Correct</span><strong>' + recName + ' on ' + esc(fb.handText) + ' against ' + upName(fb.up) + '.</strong>' + reason + '</div>';
    }
    const cost = (evs[fb.recommended] || 0) - (evs[fb.action] || 0);
    const costText = cost > 0.0005
      ? ' Your move costs about <b>' + pct(cost) + '</b> of your bet on average.'
      : ' With the exact cards left in this shoe, your move was about as good or better. Card counters use small changes like this.';
    return '<div class="coach-msg bad"><span class="coach-tag bad">Not basic strategy</span><strong>You chose ' + BJ.ACTION_NAMES[fb.action] + '. Basic strategy says ' + recName + '.</strong>' + reason + costText + '</div>';
  }

  function renderCount() {
    const p = $('count-panel');
    const shoe = table.shoe;
    const tc = shoe.trueCount;
    const edge = BJ.playerEdgeFromCount(tc, S.rules);
    let html = '<h2>Card count (Hi-Lo)</h2>';
    if (S.showCount) {
      html += '<div class="facts-row">' + fact('Running count', (shoe.runningCount > 0 ? '+' : '') + shoe.runningCount) +
        fact('True count', (tc > 0 ? '+' : '') + tc.toFixed(1)) +
        fact('Your edge', signedPct(edge / 100, 1), edge >= 0 ? 'pos' : 'neg') + '</div>' +
        '<details class="more"><summary>How the count works</summary><p>2–6 count +1. 7–9 count 0. 10s and Aces count −1. True count = running count ÷ decks left. Each +1 true count gives you about 0.5% more edge.</p></details>';
    } else {
      html += '<p>The count is hidden. Count each card you see, then check your running count.</p>' +
        '<div class="count-quiz"><input id="count-guess" type="number" inputmode="numeric" aria-label="Your running count" placeholder="e.g. -3">' +
        '<button class="btn" id="count-check">Check</button></div>' +
        (countCheck ? '<p class="' + (countCheck.ok ? 'pos' : 'neg') + '" style="margin-top:8px">' + countCheck.text + '</p>' : '') +
        '<p class="note" style="margin-top:8px">2–6 count +1. 7–9 count 0. 10s and Aces count −1. The face-down hole card counts only when the dealer turns it over.</p>';
    }
    p.innerHTML = html;
    if (!S.showCount) {
      $('count-check').onclick = () => {
        const g = Number($('count-guess').value);
        const rc = shoe.runningCount;
        countCheck = g === rc
          ? { ok: true, text: 'Correct. The running count is ' + rc + '.' }
          : { ok: false, text: 'Not quite. The running count is ' + rc + ', not ' + g + '.' };
        renderCount();
      };
    }
  }

  function shortFeedback(fb, odds) {
    if (fb.correct) return '<span class="ok">✓ ' + BJ.ACTION_NAMES[fb.action] + ' was correct.</span>';
    const evs = { H: odds.hit.ev, S: odds.stand.ev, D: odds.double && odds.double.ev, P: odds.split && odds.split.ev, R: odds.surrender && odds.surrender.ev };
    const cost = (evs[fb.recommended] || 0) - (evs[fb.action] || 0);
    return '<span class="bad">✗ Basic strategy: ' + BJ.ACTION_NAMES[fb.recommended] + (cost > 0.0005 ? ' (cost ' + pct(cost) + ')' : '') + '.</span>';
  }

  const mistakesText = () => human.roundMistakes + (human.roundMistakes === 1 ? ' mistake' : ' mistakes');

  // Phone view: one plain sentence about what matters now. Tap it for the full read.
  // The move buttons already carry each move's odds, so the strip does not repeat them.
  function renderStrip() {
    const t = table;
    let main = '';
    const fb = coachShort ? coachShort + ' ' : '';
    if (t.phase === 'insurance' && human.inRound && !human.insuranceDecided) {
      main = S.coach === 'hint'
        ? (t.insuranceOdds().good ? '<b>Take insurance.</b> More than 1 in 3 unseen cards are tens.' : '<b>Skip insurance.</b> Too few unseen cards are tens.')
        : 'Insurance costs ' + money(human.hands[0].bet / 2) + ' and pays 2 to 1.';
    } else if (t.phase === 'playing' && isHumanTurn()) {
      // The reason is too long for two lines, so the strip gives the pick and the main risk; the sheet explains.
      const risk = S.showOdds ? ' Bust if you hit: <b>' + pct(currentOdds().hit.bust, 0) + '</b>.' : '';
      main = fb + (S.coach === 'hint' ? 'Coach: <b class="pick">' + BJ.ACTION_NAMES[t.recommend()] + '</b>.' : 'Your move.') + risk;
    } else if (t.phase === 'betting' || t.phase === 'roundOver') {
      if (human.bankroll < S.minBet) main = '<b>Out of chips.</b>';
      else if (roundSummary !== null) {
        const r = roundSummary;
        main = '<b class="' + (r > 0 ? 'ok' : r < 0 ? 'bad' : '') + '">' + (r > 0 ? 'You won ' + money(r) : r < 0 ? 'You lost ' + money(-r) : 'Push') + '.</b> ' +
          (coachShort && human.roundMistakes > 0 && human.roundDecisions > 1 ? '<span class="bad">✗ ' + mistakesText() + ' this hand.</span>' : coachShort || '');
      } else {
        const edge = BJ.houseEdgeEstimate(S.rules).total;
        main = 'Place your bet. The house keeps about ' + edge.toFixed(2) + '% of each bet on average.';
      }
      if (S.showCount && !main.includes('Out of')) {
        const u = BJ.counterUnits(t.shoe.trueCount);
        if (u > 1) main += ' Count is high: a counter bets ' + u + ' units.';
      }
    } else {
      const cur = t.current();
      main = fb + (t.phase === 'dealer' ? 'The dealer plays.' : cur ? esc(cur.seat.name) + ' is playing.' : 'Dealing.');
      if (S.showOdds && t.dealer.cards.length) {
        const up = t.upCard.value;
        main += ' Dealer busts from ' + upName(up) + ': <b>' + pct(dealerDist(up)[5], 0) + '</b>.';
      }
    }
    $('strip').innerHTML = '<span class="s-main">' + main + '</span><span class="s-more">Details</span>';
  }

  function openSheet(open) {
    $('rail').classList.toggle('open', open);
    $('sheet-backdrop').hidden = !open;
    $('strip').setAttribute('aria-expanded', String(open));
    if (open) $('log').scrollTop = $('log').scrollHeight;
  }
  $('strip').onclick = () => openSheet(true);
  $('sheet-close').onclick = () => openSheet(false);
  $('sheet-backdrop').onclick = () => openSheet(false);

  // Keep the phone layout sized to the real header and dock heights.
  function syncHeights() {
    const root = document.documentElement.style;
    root.setProperty('--head-h', document.querySelector('.top').offsetHeight + 'px');
    root.setProperty('--dock-h', $('dock').offsetHeight + 'px');
  }
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(syncHeights);
    ro.observe(document.querySelector('.top'));
    ro.observe($('dock'));
  }

  function addLog(kind, text) {
    logLines.push({ kind, text });
    if (logLines.length > 120) logLines.shift();
  }

  function flushEvents() {
    for (const e of table.takeEvents()) addLog(e.kind, e.text);
  }

  function renderLog() {
    const el = $('log');
    el.innerHTML = logLines.map((l) => '<div class="log-' + l.kind + '">' + esc(l.text) + '</div>').join('');
    el.scrollTop = el.scrollHeight;
  }

  function renderAll() {
    flushEvents();
    renderHeader();
    renderFelt();
    renderControls();
    renderRead();
    renderCount();
    renderLog();
    renderStrip();
  }

  // ---------------------------------------------------------------------------
  // Game flow
  // ---------------------------------------------------------------------------

  async function run() {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        renderAll();
        save();
        const t = table;
        if (t.phase === 'insurance') break;
        if (t.phase === 'playing') {
          if (isHumanTurn()) break;
          if (S.speed) await wait(S.speed);
          if (t !== table) return;
          t.botStep();
        } else if (t.phase === 'dealer') {
          if (S.speed) await wait(S.speed * 0.8);
          if (t !== table) return;
          t.dealerStep();
        } else {
          if (t.phase === 'roundOver') roundOver();
          break;
        }
      }
    } finally {
      busy = false;
      renderAll();
    }
  }

  function roundOver() {
    if (!human.inRound) return;
    const last = history.length ? history[history.length - 1] : { b: human.roundStart, e: human.roundStart };
    const edge = BJ.houseEdgeEstimate(S.rules).total / 100;
    history.push({ b: human.bankroll, e: last.e - edge * human.roundBet });
    if (history.length > 1000) history.shift();
    human.inRound = false;
    roundSummary = human.roundNet;
    human.pendingBet = Math.min(lastBet, human.bankroll);
    save();
  }

  async function deal() {
    if (busy || (table.phase !== 'betting' && table.phase !== 'roundOver')) return;
    const bet = human.pendingBet;
    if (bet < S.minBet || bet > Math.min(S.maxBet, human.bankroll)) return;
    lastBet = bet;
    coachFeedback = null;
    coachShort = null;
    countCheck = null;
    roundSummary = null;
    if (table.shoe.cutCardOut || table.shoe.remaining < table.minCardsForRound()) {
      busy = true;
      $('shuffle-sub').textContent = S.rules.decks + ' decks go back into the shoe. The count starts again at 0.';
      $('shuffle-banner').hidden = false;
      await wait(S.speed ? 1400 : 300);
      $('shuffle-banner').hidden = true;
      busy = false;
    }
    if (!history.length) history.push({ b: human.bankroll, e: human.bankroll });
    table.startRound();
    run();
  }

  function humanAct(a) {
    if (busy || !isHumanTurn()) return;
    const av = table.available();
    if (!av[AVAIL_KEY[a]]) return;
    const odds = currentOdds();
    const fb = table.act(a);
    coachFeedback = S.coach === 'off' ? null : feedbackHTML(fb, odds);
    coachShort = S.coach === 'off' ? null : shortFeedback(fb, odds);
    run();
  }

  function humanInsurance(take) {
    if (table.phase !== 'insurance' || human.insuranceDecided) return;
    const idx = table.seats.indexOf(human);
    const ins = table.decideInsurance(idx, take);
    if (!ins) return;
    const good = ins.good;
    if (S.coach !== 'off') {
      coachFeedback = take === good
        ? '<div class="coach-msg ok"><span class="coach-tag ok">Correct</span><strong>' + (take ? 'Insurance was a good bet here.' : 'No insurance.') + '</strong>' +
          (take ? 'More than 1 in 3 unseen cards were tens.' : 'Too few unseen cards were tens, so the bet loses money on average.') + '</div>'
        : '<div class="coach-msg bad"><span class="coach-tag bad">Not the best choice</span><strong>' + (take ? 'Insurance was a losing bet here.' : 'Insurance was a good bet here.') + '</strong>' +
          (take ? 'Too few unseen cards were tens, so the bet loses money on average. Even money is the same bet with a different name.' : 'More than 1 in 3 unseen cards were tens, so it wins money on average.') + '</div>';
    }
    coachShort = S.coach === 'off' ? null : (take === good
      ? '<span class="ok">✓ Correct</span> ' + (take ? 'Insurance was a good bet.' : 'No insurance.')
      : '<span class="bad">✗ ' + (take ? 'Insurance was a losing bet.' : 'Insurance was a good bet.') + '</span>');
    run();
  }

  function rebuy() {
    human.bankroll += S.startBankroll;
    sessionStart += S.startBankroll;
    rebuys++;
    human.pendingBet = Math.min(lastBet, human.bankroll);
    const last = history.length ? history[history.length - 1] : { b: 0, e: 0 };
    history.push({ b: human.bankroll, e: last.e + S.startBankroll, rebuy: true });
    addLog('info', 'You buy in again for ' + money(S.startBankroll) + '.');
    save();
    renderAll();
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') openSheet(false);
    if (view === 'drill' && !e.target.closest('input, select, textarea') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const k = e.key.toLowerCase();
      if (ACTION_KEYS[k] && !drill.answer) { e.preventDefault(); drillAnswer(ACTION_KEYS[k]); }
      else if ((k === 'enter' || k === ' ' || k === 'n') && drill.answer && !e.target.closest('button')) { e.preventDefault(); drillNext(); }
      return;
    }
    if (view !== 'table' || e.target.closest('input, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (table.phase === 'insurance' && !human.insuranceDecided) {
      if (k === 'i') humanInsurance(true);
      if (k === 'n') humanInsurance(false);
      return;
    }
    if (ACTION_KEYS[k] && isHumanTurn()) { e.preventDefault(); humanAct(ACTION_KEYS[k]); return; }
    if (k === 'enter' && (table.phase === 'betting' || table.phase === 'roundOver') && !e.target.closest('button')) { e.preventDefault(); deal(); }
  });

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------

  const VIEWS = ['table', 'drill', 'learn', 'sim', 'stats', 'setup'];
  function show(v) {
    if (!VIEWS.includes(v)) v = 'table';
    view = v;
    document.body.dataset.view = v;
    for (const name of VIEWS) {
      $('view-' + name).hidden = name !== v;
      $('tab-' + name).setAttribute('aria-selected', String(name === v));
    }
    if (v === 'drill') renderDrill();
    if (v === 'learn') renderLearn();
    if (v === 'sim') renderSim();
    if (v === 'stats') renderStats();
    if (v === 'setup') renderSetup();
  }
  document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => show(b.dataset.view); });

  // ---------------------------------------------------------------------------
  // Learn
  // ---------------------------------------------------------------------------

  function strategyTable(title, rows, rowLabel) {
    const ups = [2, 3, 4, 5, 6, 7, 8, 9, 10, 1];
    const all = { double: true, split: true, surrender: S.rules.surrender };
    let html = '<div><h3>' + title + '</h3><div class="scroll"><table class="strat"><thead><tr><th></th>' +
      ups.map((u) => '<th>' + upName(u) + '</th>').join('') + '</tr></thead><tbody>';
    for (const cards of rows) {
      html += '<tr><th>' + rowLabel(cards) + '</th>';
      for (const u of ups) {
        let a = BJ.basicStrategy(cards, u, S.rules, all);
        let label = a;
        if (a === 'D' && BJ.basicStrategy(cards, u, S.rules, { double: false, split: true, surrender: S.rules.surrender }) === 'S') label = 'Ds';
        if (a === 'R' && BJ.basicStrategy(cards, u, S.rules, { double: true, split: true, surrender: false }) === 'S') label = 'Rs';
        html += '<td class="a-' + a + '" title="' + BJ.ACTION_NAMES[a] + '">' + label + '</td>';
      }
      html += '</tr>';
    }
    return html + '</tbody></table></div></div>';
  }

  function c(rank) { return { rank, suit: '♠', value: BJ.rankValue(rank) }; }

  function renderLearn() {
    const r = S.rules;
    const he = BJ.houseEdgeEstimate(r);
    const dt = BJ.dealerTable(r);
    const n = 52 * r.decks;
    const tens = 16 * r.decks;
    const pTen = tens / (n - 1);
    const hardRows = [];
    const hardPairs = { 5: ['2', '3'], 6: ['2', '4'], 7: ['2', '5'], 8: ['2', '6'], 9: ['2', '7'], 10: ['2', '8'], 11: ['2', '9'] };
    for (let t = 5; t <= 17; t++) hardRows.push((hardPairs[t] || ['10', String(t - 10)]).map(c));
    const softRows = ['2', '3', '4', '5', '6', '7', '8', '9'].map((x) => [c('A'), c(x)]);
    const pairRows = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'A'].map((x) => [c(x), c(x)]);
    const sim = simResults.find((s) => s.style === 'basic' && s.rulesKey === rulesKey(r));
    const bj32 = 25 * 1.5;
    const bjNow = 25 * r.blackjackPays;
    const mimic = simResults.find((s) => s.style === 'mimic' && s.rulesKey === rulesKey(r));

    $('view-learn').innerHTML =
      '<div><h2>How the casino beats you, and by how much</h2><p class="lead">Every number on this page comes from the rules you set in Settings. Change a rule and the numbers change.</p></div>' +

      hitStandLesson(r, dt) +

      '<div class="section"><h3>The house edge</h3>' +
      '<p>The <b>house edge</b> is the part of each bet that the casino keeps on average over many hands. With your rules and perfect basic strategy, it is about <b>' + he.total.toFixed(2) + '%</b>. For each $100 that you bet, you lose about ' + money(he.total) + ' on average. Any single session can go up or down by much more than that.</p>' +
      '<div class="scroll"><table class="data"><thead><tr><th>Rule</th><th>Effect on house edge</th></tr></thead><tbody>' +
      he.parts.map((p) => '<tr><td class="text">' + esc(p.label) + '</td><td>' + (p.value > 0 ? '+' : '') + p.value.toFixed(2) + '%</td></tr>').join('') +
      '<tr class="total"><td class="text">Your table</td><td>' + he.total.toFixed(2) + '%</td></tr></tbody></table></div>' +
      '<p class="note">These are approximate values from published rule tables. ' + (sim
        ? 'Your simulator run of ' + sim.rounds.toLocaleString() + ' hands measured ' + (sim.edge * 100).toFixed(2) + '% ± ' + (sim.se * 196).toFixed(2) + '%.'
        : 'Use the Simulator tab to measure it yourself.') + '</p></div>' +

      '<div class="section"><h3>Why the dealer has the edge</h3>' +
      '<p>The dealer and you follow almost the same game, with one big difference: <b>you play first</b>. If you bust, you lose at once. The dealer can bust later in the same hand, but your bet is already gone. That one rule gives the casino about an 8% edge.</p>' +
      '<p>You get most of that back with things the dealer cannot do: blackjack pays ' + payoutName(r.blackjackPays) + ', you can double, split and surrender, and you can stand on a low total. A player who copies the dealer (hit to 17, never double or split) loses about 5.5% ' + (mimic ? '(your simulator measured ' + (mimic.edge * 100).toFixed(1) + '%)' : '') + '. Basic strategy brings that down to ' + he.total.toFixed(2) + '%.</p>' +
      '<div class="scroll"><table class="data"><thead><tr><th>Your hard total</th>' + [12, 13, 14, 15, 16, 17, 18, 19, 20].map((t) => '<th>' + t + '</th>').join('') + '</tr></thead><tbody>' +
      '<tr><td class="text">Chance one hit busts you</td>' + [12, 13, 14, 15, 16, 17, 18, 19, 20].map((t) => '<td>' + pct(BJ.bustChanceFresh(t, r.decks), 0) + '</td>').join('') + '</tr></tbody></table></div></div>' +

      '<div class="section"><h3>What the dealer\'s up card tells you</h3>' +
      '<p>The dealer must hit until 17 or more' + (r.hitSoft17 ? ' and must also hit soft 17' : ' and stands on soft 17') + '. So the up card predicts the result. A dealer 4, 5 or 6 busts about 40% of the time. A dealer 10 or Ace busts much less often.</p>' +
      '<div class="scroll"><table class="data"><thead><tr><th>Up card</th><th>17</th><th>18</th><th>19</th><th>20</th><th>21</th><th>Bust</th></tr></thead><tbody>' +
      dt.map((row) => '<tr><td>' + upName(row.up) + '</td>' + row.dist.map((x) => '<td>' + pct(x) + '</td>').join('') + '</tr>').join('') +
      '</tbody></table></div><p class="note">Fresh ' + r.decks + '-deck shoe. For a 10 or Ace, the dealer has already checked for blackjack and does not have it.</p></div>' +

      '<div class="section"><h3>Basic strategy for your rules</h3>' +
      '<p><b>Basic strategy</b> is the best move for each hand against each dealer up card. A computer finds it by playing out every case. It does not use the count. Read your hand on the left and the dealer\'s up card at the top.</p>' +
      '<div class="chart-grid">' +
      strategyTable('Hard totals', hardRows, (cs) => String(BJ.handTotal(cs).total)) +
      strategyTable('Soft totals', softRows, (cs) => 'A,' + cs[1].rank) +
      strategyTable('Pairs', pairRows, (cs) => cs[0].rank + ',' + cs[1].rank) +
      '</div><div class="legend">' +
      '<span><i class="a-H">H</i>Hit</span><span><i class="a-S">S</i>Stand</span><span><i class="a-D">D</i>Double, else hit</span><span><i class="a-D">Ds</i>Double, else stand</span>' +
      '<span><i class="a-P">P</i>Split</span>' + (r.surrender ? '<span><i class="a-R">R</i>Surrender, else hit</span><span><i class="a-R">Rs</i>Surrender, else stand</span>' : '') + '</div>' +
      '<p class="note">Hard 4 (2,2 when you cannot split): always hit. Hard 18 and higher: always stand. Soft 20 and higher: always stand.' +
      (r.decks <= 2 ? ' This chart is for 4 or more decks. With ' + r.decks + (r.decks === 1 ? ' deck' : ' decks') + ', the exact chart differs in a few cells. The coach uses this chart, which costs about 0.1% in a 1-deck game.' : '') + '</p></div>' +

      '<div class="section"><h3>Card counting</h3>' +
      '<p>Cards that are already played do not come back until the shuffle. When many low cards are gone, the shoe is rich in tens and Aces. That helps you: you get more blackjacks (paid ' + payoutName(r.blackjackPays) + '), your doubles land on 10s, and the dealer busts more.</p>' +
      '<p>The <b>Hi-Lo</b> count tracks this with one number. Add +1 for each 2, 3, 4, 5 or 6 that you see. Add 0 for 7, 8 or 9. Add −1 for each 10, J, Q, K or Ace. That total is the <b>running count</b>. Divide it by the decks left in the shoe to get the <b>true count</b>. For example, running count +6 with 3 decks left is true count +2.</p>' +
      '<p>Each +1 of true count moves about 0.5% of edge to you. At your table you break even near true count +' + Math.max(0, he.total / 0.5).toFixed(1) + '. A counter bets the minimum when the count is low and bets more when it is high. The Card counter bot at the table bets 1 unit up to true count +1, then 2, 4, 6 and 8 units at +2, +3, +4 and +5.</p>' +
      '<p>Casinos defend against counters with the <b>cut card</b>. They shuffle with cards still in the shoe, so the high counts at the end never come. Your shoe shuffles at ' + Math.round(r.penetration * 100) + '% (this is called <b>penetration</b>). Counting in your head is legal, but a casino can refuse your bets.</p></div>' +

      '<div class="section"><h3>Insurance and even money</h3>' +
      '<p>When the dealer shows an Ace, you can bet half of your bet that the dealer has blackjack. It pays 2 to 1. You need more than 1 in 3 unseen cards to be tens to profit. A fresh ' + r.decks + '-deck shoe has ' + tens + ' tens in ' + (n - 1) + ' unseen cards: ' + pct(pTen) + '. So insurance loses about ' + pct(1 - 3 * pTen) + ' of each insurance bet. Take it only at a true count of +3 or more.</p>' +
      '<p><b>Even money</b> is the same insurance bet, offered when you have blackjack. It is a bad deal for the same reason.</p></div>' +

      '<div class="section"><h3>Rules that change your odds</h3><ul>' +
      '<li><b>6 to 5 blackjack:</b> a $25 blackjack pays $30 instead of $' + bj32.toFixed(2) + '. This adds about 1.4% to the house edge, more than any other common rule.' + (r.blackjackPays !== 1.5 ? ' Your table pays $' + bjNow.toFixed(2) + '.' : '') + '</li>' +
      '<li><b>Dealer hits soft 17:</b> adds about 0.2%. The dealer turns some 17s into better hands.</li>' +
      '<li><b>More decks:</b> each extra deck adds a little. A single deck is about 0.5% better than eight decks.</li>' +
      '<li><b>Surrender:</b> lets you give up a bad hand for half your bet. It saves about 0.07%.</li>' +
      '<li><b>Double after split:</b> saves about 0.14%.</li></ul>' +
      '<p class="note">Look for the sign on the felt. It shows the blackjack payout and the soft 17 rule.</p></div>' +

      '<div class="section"><h3>Words used in this game</h3><dl class="gloss">' +
      [
        ['Shoe', 'The box that holds the shuffled decks. This table uses ' + r.decks + '.'],
        ['Cut card', 'A plastic card that the dealer puts in the shoe. When it comes out, the dealer finishes the hand and shuffles.'],
        ['Penetration', 'How far into the shoe the cut card sits, as a percent of all cards.'],
        ['Burn card', 'The first card after a shuffle. The dealer discards it face down.'],
        ['Up card / hole card', 'The dealer\'s face-up card and face-down card.'],
        ['Peek', 'With a 10 or Ace up, the dealer checks the hole card for blackjack before you play.'],
        ['Hard hand', 'A hand with no Ace, or with Aces that must count as 1.'],
        ['Soft hand', 'A hand with an Ace that counts as 11. One more card cannot bust it.'],
        ['Blackjack (natural)', 'An Ace and a ten-value card as your first two cards. It pays ' + payoutName(r.blackjackPays) + '.'],
        ['Bust', 'A total over 21. The hand loses at once.'],
        ['Push', 'A tie. You keep your bet.'],
        ['Hit / Stand', 'Take another card / take no more cards.'],
        ['Double down', 'Double your bet and take exactly one more card.'],
        ['Split', 'Turn a pair into two hands, each with its own bet.'],
        ['Surrender', 'Give up the hand and get back half your bet. Only as your first move.'],
        ['Insurance', 'A side bet that the dealer has blackjack when the up card is an Ace.'],
        ['House edge', 'The casino\'s average profit as a percent of your first bet.'],
        ['Expected value (EV)', 'Your average result for a move if you could repeat it many times. +10% means you win 10 cents per $1 on average.'],
        ['Basic strategy', 'The move with the best EV for each hand, with no count.'],
        ['Running count / true count', 'The Hi-Lo total of seen cards, and that total divided by decks left.'],
        ['First base / third base', 'The first seat to play (dealer\'s left) and the last seat to play (dealer\'s right).'],
        ['Variance', 'How far real results swing away from the average. In blackjack it is large compared to the house edge.'],
      ].map(([t, d]) => '<dt>' + esc(t) + '</dt><dd>' + esc(d) + '</dd>').join('') + '</dl></div>';
    $('go-drill').onclick = () => {
      drill.focus = 'hitstand';
      drill.spot = null;
      drill.answer = null;
      show('drill');
      window.scrollTo(0, 0);
    };
  }

  // ---------------------------------------------------------------------------
  // Hit or stand lesson (top of the Learn tab)
  // ---------------------------------------------------------------------------

  function upList(ups) {
    const names = ups.map(upName);
    if (names.length <= 1) return names.join('');
    return names.slice(0, -1).join(', ') + ' or ' + names[names.length - 1];
  }

  function hitStandLesson(r, dt) {
    const ups = [2, 3, 4, 5, 6, 7, 8, 9, 10, 1];
    const none = { double: false, split: false, surrender: false };
    const bustRow = {};
    for (const row of dt) bustRow[row.up] = row.dist[5];
    const hard = (t) => [c('10'), c(String(t - 10))];

    // Hit / stand chart for the hard hands 12-16 (no double or surrender).
    let chart = '<div class="scroll"><table class="strat"><thead><tr><th></th>' + ups.map((u) => '<th>' + upName(u) + '</th>').join('') +
      '<th class="wide">You bust if you hit</th></tr></thead><tbody>';
    for (let t = 12; t <= 16; t++) {
      chart += '<tr><th>' + t + '</th>' + ups.map((u) => {
        const a = BJ.basicStrategy(hard(t), u, r, none);
        return '<td class="a-' + a + '">' + a + '</td>';
      }).join('') + '<td class="wide">' + pct(BJ.bustChanceFresh(t, r.decks), 0) + '</td></tr>';
    }
    chart += '<tr><th>Dealer busts</th>' + ups.map((u) => '<td class="small">' + Math.round(bustRow[u] * 100) + '%</td>').join('') + '<td></td></tr>';
    chart += '</tbody></table></div>';

    // Soft 18 depends on the rules, so build its advice from the strategy function.
    const s18 = { S: [], H: [], D: [] };
    for (const u of ups) s18[BJ.basicStrategy([c('A'), c('7')], u, r, { double: true, split: false, surrender: false })].push(u);

    // Hard 12: against which weak cards do you still hit?
    const hit12 = [2, 3, 4, 5, 6].filter((u) => BJ.basicStrategy(hard(12), u, r, none) === 'H');

    // The famous close call: 16 against 10.
    const comp = BJ.freshComposition(r.decks);
    comp[10] -= 2; comp[6]--;
    const o = BJ.actionOdds([c('10'), c('6')], 10, comp, r, { double: false, split: false, surrender: r.surrender }, true);

    return '<div class="section" id="hit-or-stand"><h3>Hit or stand?</h3>' +
      '<p><b>The rules in short.</b> You want a total closer to 21 than the dealer, without going over 21. Cards 2–10 count as their number. J, Q and K count as 10. An Ace counts as 11, or as 1 if 11 would take you over 21. <b>Hit</b> means take one more card. <b>Stand</b> means stop. If you go over 21, you <b>bust</b> and lose at once, even if the dealer busts later.</p>' +
      '<p><b>The dealer has no choices.</b> The dealer must hit until 17 or more' + (r.hitSoft17 ? ', and must hit soft 17' : ' and stands on soft 17') + '. Only your decisions change the result.</p>' +
      '<h3>Three groups of hands</h3><ul>' +
      '<li><b>Hard 11 or less: always hit.</b> No card can bust you. (Hard 9–11 is often a double down.)</li>' +
      '<li><b>Hard 17 or more: always stand.</b> One hit busts 17 about ' + pct(BJ.bustChanceFresh(17, r.decks), 0) + ' of the time.</li>' +
      '<li><b>Hard 12–16: look at the dealer\'s up card.</b> These hands are weak. If you stand, you win only when the dealer busts. Against a 2–6, stand' + (hit12.length ? ' (but hit 12 against ' + upList(hit12) + ')' : '') + '. The dealer must hit a weak total and busts often. Against a 7 or higher, hit. The dealer will probably make 17–21.</li></ul>' +
      chart +
      '<p class="note">Hard 12–16 with no double or surrender. Fresh ' + r.decks + '-deck shoe. For a 10 or Ace, the dealer has checked for blackjack and does not have it.</p>' +
      '<p><b>Memory aid: expect a 10 in the hole.</b> About 31% of the cards are worth 10, more than any other value. A dealer 6 often becomes 16, which must hit and may bust. A dealer 10 often becomes 20, which beats your 16.</p>' +
      '<h3>Soft hands</h3><p>A soft hand has an Ace that counts as 11. One more card cannot bust it, so hitting is safer than it looks.</p><ul>' +
      '<li><b>Soft 17 or less (A,2 to A,6): always hit.</b> Doubling is sometimes better. Never stand on soft 17.</li>' +
      '<li><b>Soft 18 (A,7):</b> stand against ' + upList(s18.S) + '. Hit against ' + upList(s18.H) + '.' + (s18.D.length ? ' Double against ' + upList(s18.D) + ' (stand if you cannot double).' : '') + '</li>' +
      '<li><b>Soft 19 or more: stand.</b></li></ul>' +
      '<h3>The hardest hand: 16 against a 10</h3>' +
      '<p>If you stand, you win only when the dealer busts: ' + pct(o.stand.win, 0) + '. If you hit, you bust ' + pct(o.hit.bust, 0) + ' of the time. Standing averages ' + signedPct(o.stand.ev) + ' and hitting averages ' + signedPct(o.hit.ev) + ' of your bet. ' +
      (function () {
        const better = o.hit.ev >= o.stand.ev ? 'hit' : 'stand';
        const worst = Math.max(o.hit.ev, o.stand.ev);
        if (r.surrender && -0.5 > worst) return 'Surrender costs exactly 50%, which is less, so surrender when you can. Otherwise, ' + better + '.';
        return (r.surrender ? 'Surrender costs 50%, which is not better here. ' : 'Your table has no surrender. ') + 'So ' + better + '. It is a little better.';
      })() + '</p>' +
      '<div class="row"><button class="btn primary" id="go-drill">Practice hit or stand in the Drill</button></div></div>';
  }

  // ---------------------------------------------------------------------------
  // Drill
  // ---------------------------------------------------------------------------

  function spotText(sp) {
    return sp.cards.map((x) => x.rank + x.suit).join(' ') + ' (' + BJ.describeHand(sp.cards) + ') vs ' + upName(sp.up);
  }

  function drillNext() {
    const st = drill.stats;
    // A missed spot comes back after three more hands.
    const due = drill.retry.findIndex((x) => x.focus === drill.focus && x.due <= st.n);
    if (due >= 0) {
      drill.spot = drill.retry.splice(due, 1)[0].spot;
      drill.spot.retry = true;
    } else {
      drill.spot = BJ.drillHand(drill.focus, S.rules);
    }
    drill.answer = null;
    renderDrill();
  }

  function drillAnswer(a) {
    const sp = drill.spot;
    if (!sp || drill.answer) return;
    const allowed = { H: true, S: true, D: sp.can.double, P: sp.can.split, R: sp.can.surrender };
    if (!allowed[a]) return;
    const rec = BJ.basicStrategy(sp.cards, sp.up, S.rules, sp.can);
    const ok = a === rec;
    const st = drill.stats;
    st.n++;
    st.byKind[sp.kind][1]++;
    if (ok) {
      st.correct++;
      st.byKind[sp.kind][0]++;
      st.streak++;
      st.best = Math.max(st.best, st.streak);
    } else {
      st.streak = 0;
      st.misses.push({ text: spotText(sp), did: BJ.ACTION_NAMES[a], should: BJ.ACTION_NAMES[rec] });
      if (st.misses.length > 30) st.misses.shift();
      drill.retry.push({ focus: drill.focus, due: st.n + 3, spot: { cards: sp.cards, up: sp.up, upCard: sp.upCard, kind: sp.kind, can: sp.can } });
    }
    const comp = BJ.freshComposition(S.rules.decks);
    for (const x of sp.cards) comp[x.value]--;
    comp[sp.up]--;
    drill.answer = { action: a, rec, ok, odds: BJ.actionOdds(sp.cards, sp.up, comp, S.rules, sp.can, true) };
    save();
    renderDrill();
  }

  function renderDrill() {
    const el = $('view-drill');
    if (!drill.spot) drill.spot = BJ.drillHand(drill.focus, S.rules);
    const sp = drill.spot;
    const st = drill.stats;
    const ans = drill.answer;
    const allowed = { H: true, S: true, D: sp.can.double, P: sp.can.split, R: sp.can.surrender };
    const shown = ACTIONS.filter((a) => allowed[a]);
    const cardsHTML = (cs) => cs.map((x) => {
      const red = x.suit === '♥' || x.suit === '♦';
      return '<div class="card' + (red ? ' red' : '') + '" role="img" aria-label="' + x.rank + x.suit + '"><span class="corner">' + x.rank + '<small>' + x.suit + '</small></span><span class="pip">' + x.suit + '</span></div>';
    }).join('');

    let feedback = '';
    if (ans) {
      const o = ans.odds;
      const list = [['H', 'Hit', o.hit], ['S', 'Stand', o.stand], ['D', 'Double', o.double], ['P', 'Split', o.split], ['R', 'Surrender', o.surrender]].filter((x) => x[2]);
      const bestEv = Math.max.apply(null, list.map((x) => x[2].ev));
      const reason = esc(BJ.strategyReason(sp.cards, sp.up, ans.rec));
      const dealerBust = o.dealer[5];
      feedback = '<div class="row"><button class="btn primary" id="drill-next">Next hand <kbd>Enter</kbd></button></div>' +
        '<div class="coach-msg ' + (ans.ok ? 'ok' : 'bad') + '"><span class="coach-tag ' + (ans.ok ? 'ok' : 'bad') + '">' + (ans.ok ? 'Correct' : 'Not basic strategy') + '</span>' +
        '<strong>' + (ans.ok ? BJ.ACTION_NAMES[ans.rec] + ' is right.' : 'You chose ' + BJ.ACTION_NAMES[ans.action] + '. Basic strategy says ' + BJ.ACTION_NAMES[ans.rec] + '.') + '</strong>' + reason +
        ' The dealer busts from ' + upName(sp.up) + ' about ' + pct(dealerBust, 0) + ' of the time. One hit busts your hand ' + pct(o.hit.bust, 0) + ' of the time.</div>' +
        '<div class="ev-list" style="margin-top:10px">' + list.map(([, label, v]) => evRow(label, v.ev, v.ev === bestEv)).join('') + '</div>' +
        '<p class="note" style="margin-top:6px">Average result per $1 bet for each move.' + (sp.retry ? ' You missed this spot before, so it came back for another try.' : '') + '</p>';
    }

    const kindRow = (k, label) => {
      const [cc, nn] = st.byKind[k];
      return '<tr><td class="text">' + label + '</td><td>' + nn + '</td><td>' + (nn ? pct(cc / nn, 0) : '—') + '</td></tr>';
    };

    el.innerHTML =
      '<div><h2>Practice drill</h2><p class="lead">Read the hand and the dealer\'s up card, then choose a move. No money, no waiting. A hand you get wrong comes back a few hands later.</p></div>' +
      '<div class="section drill">' +
      '<div class="seg" role="group" aria-label="What to practice">' + Object.keys(BJ.DRILL_FOCUS).map((k) =>
        '<button class="seg-btn" data-focus="' + k + '" aria-pressed="' + (drill.focus === k) + '">' + BJ.DRILL_FOCUS[k].label + '</button>').join('') + '</div>' +
      '<p class="note">' + esc(BJ.DRILL_FOCUS[drill.focus].blurb) + '</p>' +
      '<div class="drill-felt">' +
      '<div class="drill-hand"><div class="zone-label">Dealer shows</div><div class="cards">' + cardsHTML([sp.upCard]) + '<div class="card back" role="img" aria-label="Face-down card"></div></div></div>' +
      '<div class="drill-hand"><div class="zone-label">Your hand</div><div class="cards">' + cardsHTML(sp.cards) + '</div><span class="tot">' + esc(BJ.describeHand(sp.cards)) + '</span></div>' +
      '</div>' +
      '<div class="prompt">' + esc(BJ.describeHand(sp.cards).replace(/^\d/, (m) => 'hard ' + m).replace(/^./, (m) => m.toUpperCase())) + ' against a ' + upName(sp.up) + '. What do you do?</div>' +
      '<div class="row actions drill-actions" style="--n:' + shown.length + '">' + shown.map((a) => {
        let cls = 'btn';
        if (ans && a === ans.rec) cls += ' rec';
        if (ans && a === ans.action && !ans.ok) cls += ' wrong';
        return '<button class="' + cls + '" data-drill="' + a + '"' + (ans ? ' disabled' : '') + '>' + BJ.ACTION_NAMES[a] + ' <kbd>' + a + '</kbd></button>';
      }).join('') + '</div>' +
      feedback +
      '<div class="drill-score num">Score ' + st.correct + ' / ' + st.n + (st.n ? ' (' + pct(st.correct / st.n, 0) + ')' : '') + ' · Streak ' + st.streak + ' · Best ' + st.best + '</div>' +
      '</div>' +
      '<div class="section"><h3>Your progress</h3>' +
      '<div class="scroll"><table class="data"><thead><tr><th>Hand type</th><th>Tried</th><th>Correct</th></tr></thead><tbody>' +
      kindRow('hard', 'Hard totals') + kindRow('soft', 'Soft totals') + kindRow('pairs', 'Pairs') + '</tbody></table></div>' +
      (st.misses.length
        ? '<h3 style="margin-top:14px">Recent misses</h3><div class="scroll"><table class="data"><thead><tr><th>Hand</th><th>You chose</th><th>Correct</th></tr></thead><tbody>' +
          st.misses.slice(-10).reverse().map((m) => '<tr><td class="text">' + esc(m.text) + '</td><td class="text">' + esc(m.did) + '</td><td class="text">' + esc(m.should) + '</td></tr>').join('') + '</tbody></table></div>'
        : '') +
      '<div class="row" style="margin-top:12px"><button class="btn" id="drill-reset">' + (drill.resetArmed ? 'Click again to reset the drill score' : 'Reset drill score') + '</button></div></div>';

    el.querySelectorAll('[data-drill]').forEach((b) => { b.onclick = () => drillAnswer(b.dataset.drill); });
    el.querySelectorAll('[data-focus]').forEach((b) => {
      b.onclick = () => { drill.focus = b.dataset.focus; save(); drillNext(); };
    });
    if ($('drill-next')) $('drill-next').onclick = drillNext;
    $('drill-reset').onclick = () => {
      if (!drill.resetArmed) { drill.resetArmed = true; renderDrill(); return; }
      drill.resetArmed = false;
      drill.stats = newDrillStats();
      drill.retry = [];
      save();
      renderDrill();
    };
    if (ans && $('drill-next')) $('drill-next').focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------------------
  // Simulator
  // ---------------------------------------------------------------------------

  let simRunning = false;

  function rulesKey(r) {
    return [r.decks, r.hitSoft17 ? 'H17' : 'S17', r.blackjackPays, r.doubleAfterSplit ? 'DAS' : 'noDAS', r.surrender ? 'LS' : 'noLS', r.maxHands, r.resplitAces ? 'RSA' : '', r.penetration].join('|');
  }

  function rulesText(r) {
    return r.decks + ' decks, ' + (r.hitSoft17 ? 'H17' : 'S17') + ', ' + payoutName(r.blackjackPays).replace(' to ', ':') + (r.doubleAfterSplit ? ', DAS' : '') + (r.surrender ? ', surrender' : '');
  }

  function renderSim() {
    const el = $('view-sim');
    if (!$('sim-run')) {
      el.innerHTML =
        '<div><h2>Play 1,000,000 hands in a few seconds</h2><p class="lead">Short sessions are mostly luck. The simulator plays many hands with your current rules, so the luck averages out and the real edge shows.</p></div>' +
        '<div class="section"><div class="form-grid">' +
        '<div class="field"><label for="sim-style">Strategy</label><select id="sim-style"><option value="all">Compare all four</option>' +
        Object.keys(BJ.BOT_STYLES).map((k) => '<option value="' + k + '">' + BJ.BOT_STYLES[k].label + '</option>').join('') + '</select><small id="sim-blurb"></small></div>' +
        '<div class="field"><label for="sim-hands">Hands per strategy</label><select id="sim-hands"><option value="10000">10,000</option><option value="100000" selected>100,000</option><option value="1000000">1,000,000</option></select><small>More hands give a narrower range.</small></div>' +
        '<div class="field"><label for="sim-bet">Your bet per hand ($)</label><input id="sim-bet" type="number" min="1" value="25"><small>Used for the dollar figures.</small></div>' +
        '<div class="field"><label for="sim-hph">Hands per hour</label><input id="sim-hph" type="number" min="1" value="70"><small>About 70 at a busy table, 200 alone with the dealer.</small></div>' +
        '</div><div class="row" style="margin-top:14px"><button class="btn primary" id="sim-run">Run simulation</button><span class="hint" id="sim-status"></span></div>' +
        '<div class="progress" style="margin-top:10px"><div id="sim-progress"></div></div></div>' +
        '<div class="section"><h3>Results</h3><div id="sim-results"></div></div>';
      $('sim-run').onclick = startSim;
      $('sim-style').onchange = simBlurb;
      $('sim-bet').oninput = renderSimResults;
      $('sim-hph').oninput = renderSimResults;
    }
    simBlurb();
    $('sim-status').textContent = simRunning ? $('sim-status').textContent : 'Rules: ' + rulesText(S.rules) + ' (change them in Settings).';
    renderSimResults();
  }

  function simBlurb() {
    const v = $('sim-style').value;
    $('sim-blurb').textContent = v === 'all' ? 'Runs each strategy one after another.' : BJ.BOT_STYLES[v].blurb;
  }

  function renderSimResults() {
    const out = $('sim-results');
    if (!out) return;
    if (!simResults.length) {
      out.innerHTML = '<p class="note">No runs yet. Try "Compare all four" with 100,000 hands. It takes a few seconds.</p>';
      return;
    }
    const bet = Math.max(1, Number($('sim-bet').value) || 25);
    const hph = Math.max(1, Number($('sim-hph').value) || 70);
    out.innerHTML = '<div class="scroll"><table class="data"><thead><tr><th>Strategy</th><th>Rules</th><th>Hands</th><th>House edge</th><th>95% range</th><th>Per hour</th><th>Per 1,000 hands</th></tr></thead><tbody>' +
      simResults.map((s) => {
        const perHour = -s.edge * bet * hph;
        return '<tr><td class="text">' + BJ.BOT_STYLES[s.style].label + '</td><td class="text">' + esc(s.rules) + '</td><td>' + s.rounds.toLocaleString() + '</td>' +
          '<td class="' + (s.edge > 0 ? 'neg' : 'pos') + '">' + (s.edge * 100).toFixed(2) + '%</td>' +
          '<td>' + ((s.edge - 1.96 * s.se) * 100).toFixed(2) + '% to ' + ((s.edge + 1.96 * s.se) * 100).toFixed(2) + '%</td>' +
          '<td class="' + (perHour < 0 ? 'neg' : 'pos') + '">' + signedMoney(Math.round(perHour)) + '</td>' +
          '<td class="' + (perHour < 0 ? 'neg' : 'pos') + '">' + signedMoney(Math.round(-s.edge * bet * 1000)) + '</td></tr>';
      }).join('') + '</tbody></table></div>' +
      '<p class="note">House edge = money lost ÷ money bet on the first bet of each hand. A negative edge means the player wins. The 95% range shows where the true value very likely sits. Results swing hard: one standard deviation is about ' + (simResults[0].sd ? simResults[0].sd.toFixed(2) : '1.15') + ' bets per hand. The counter\'s dollar figures assume a flat bet, but a counter bets more when the count is high.</p>' +
      '<div class="row"><button class="btn" id="sim-clear">Clear results</button></div>';
    $('sim-clear').onclick = () => { simResults = []; save(); renderSimResults(); };
  }

  async function startSim() {
    if (simRunning) return;
    simRunning = true;
    $('sim-run').disabled = true;
    const v = $('sim-style').value;
    const styles = v === 'all' ? Object.keys(BJ.BOT_STYLES) : [v];
    const hands = Number($('sim-hands').value);
    const rules = Object.assign({}, S.rules);
    const total = hands * styles.length;
    let doneAll = 0;
    const t0 = performance.now();
    for (const style of styles) {
      const sim = new BJ.Simulator(rules, style);
      let done = 0;
      while (done < hands) {
        const chunk = Math.min(8000, hands - done);
        sim.run(chunk);
        done += chunk;
        doneAll += chunk;
        const p = $('sim-progress');
        if (p) p.style.width = (doneAll / total * 100).toFixed(1) + '%';
        const st = $('sim-status');
        if (st) st.textContent = BJ.BOT_STYLES[style].label + ': ' + done.toLocaleString() + ' hands';
        await wait(0);
      }
      const r = sim.result();
      simResults.unshift({ style, rules: rulesText(rules), rulesKey: rulesKey(rules), rounds: r.rounds, edge: r.edge, se: r.se, sd: r.sd });
      renderSimResults();
    }
    simResults = simResults.slice(0, 30);
    save();
    simRunning = false;
    if ($('sim-run')) $('sim-run').disabled = false;
    if ($('sim-progress')) $('sim-progress').style.width = '100%';
    if ($('sim-status')) $('sim-status').textContent = 'Done: ' + total.toLocaleString() + ' hands in ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s.';
  }

  // ---------------------------------------------------------------------------
  // Stats
  // ---------------------------------------------------------------------------

  function bankrollChart() {
    if (history.length < 2) return '<p class="note">Play a few hands to see your bankroll chart.</p>';
    const W = 640, H = 220, L = 56, R = 12, T = 12, B = 26;
    const ys = history.flatMap((h) => [h.b, h.e]);
    let lo = Math.min.apply(null, ys), hi = Math.max.apply(null, ys);
    if (hi - lo < 50) { hi += 25; lo -= 25; }
    const step = niceStep((hi - lo) / 4);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    const n = history.length - 1;
    const x = (i) => L + (W - L - R) * (i / n);
    const y = (v) => T + (H - T - B) * (1 - (v - lo) / (hi - lo));
    let grid = '';
    for (let v = lo; v <= hi + 1e-9; v += step) {
      grid += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '" stroke="var(--line)" stroke-width="1"/>' +
        '<text x="' + (L - 6) + '" y="' + (y(v) + 4).toFixed(1) + '" text-anchor="end" font-size="11" fill="var(--muted)" font-family="var(--font-mono)">' + money(v) + '</text>';
    }
    const line = (key) => history.map((h, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(h[key]).toFixed(1)).join(' ');
    const area = line('b') + ' L' + x(n).toFixed(1) + ' ' + (H - B) + ' L' + L + ' ' + (H - B) + ' Z';
    const last = history[n];
    return '<div class="legend" style="margin:0 0 6px"><span><svg width="18" height="8" aria-hidden="true"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--accent)" stroke-width="2"/></svg>Your bankroll</span>' +
      '<span><svg width="18" height="8" aria-hidden="true"><line x1="0" x2="18" y1="4" y2="4" stroke="var(--muted)" stroke-width="2" stroke-dasharray="4 3"/></svg>Expected path with the house edge</span></div>' +
      '<div class="chart-wrap" id="chart-wrap"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Bankroll after each hand">' + grid +
      '<path d="' + area + '" fill="color-mix(in oklab, var(--accent) 14%, transparent)" stroke="none"/>' +
      '<path d="' + line('e') + '" fill="none" stroke="var(--muted)" stroke-width="2" stroke-dasharray="4 3"/>' +
      '<path d="' + line('b') + '" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round"/>' +
      '<circle cx="' + x(n).toFixed(1) + '" cy="' + y(last.b).toFixed(1) + '" r="4" fill="var(--accent)" stroke="var(--panel)" stroke-width="2"/>' +
      '<text x="' + L + '" y="' + (H - 8) + '" font-size="11" fill="var(--muted)">Start</text>' +
      '<text x="' + (W - R) + '" y="' + (H - 8) + '" text-anchor="end" font-size="11" fill="var(--muted)">Hand ' + n + '</text>' +
      '<line id="chart-cross" x1="0" x2="0" y1="' + T + '" y2="' + (H - B) + '" stroke="var(--muted)" stroke-width="1" visibility="hidden"/>' +
      '<rect id="chart-hit" x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '" fill="transparent"/>' +
      '</svg><div class="chart-tip" id="chart-tip" hidden></div></div>';
  }

  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
  }

  function wireChart() {
    const hit = $('chart-hit');
    if (!hit) return;
    const svg = hit.ownerSVGElement;
    const W = 640, L = 56, R = 12;
    const n = history.length - 1;
    const move = (ev) => {
      const box = svg.getBoundingClientRect();
      const sx = (ev.clientX - box.left) / box.width * W;
      const i = Math.max(0, Math.min(n, Math.round((sx - L) / (W - L - R) * n)));
      const px = L + (W - L - R) * (i / n);
      const cross = $('chart-cross');
      cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
      const tip = $('chart-tip');
      tip.hidden = false;
      tip.style.left = (px / W * box.width) + 'px';
      tip.style.top = '30px';
      tip.textContent = (i ? 'Hand ' + i : 'Start') + ': ' + money(history[i].b) + ' (expected ' + money(Math.round(history[i].e)) + ')';
    };
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerleave', () => { $('chart-tip').hidden = true; $('chart-cross').setAttribute('visibility', 'hidden'); });
  }

  let resetArmed = false;

  function renderStats() {
    const st = human.stats;
    const he = BJ.houseEdgeEstimate(S.rules).total / 100;
    const n = st.rounds;
    const actual = st.initialWagered ? -st.net / st.initialWagered : 0;
    const mean = n ? st.sumUnits / n : 0;
    const sd = n > 1 ? Math.sqrt(Math.max(0, (st.sumSq - n * mean * mean) / (n - 1))) : 1.15;
    const se = n ? sd / Math.sqrt(n) : 0;
    const decided = st.wins + st.losses + st.pushes;
    const bots = table.seats.filter((s) => s !== human);

    $('view-stats').innerHTML =
      '<div><h2>Your results against the math</h2><p class="lead">Luck rules the short run. The house edge rules the long run. Here you can see both.</p></div>' +
      '<div class="tiles">' +
      '<div class="tile"><span>Net result</span><b class="' + (st.net >= 0 ? 'pos' : 'neg') + '">' + signedMoney(st.net) + '</b><small>' + n.toLocaleString() + ' rounds, ' + money(st.initialWagered) + ' bet</small></div>' +
      '<div class="tile"><span>Your edge so far</span><b class="' + (actual > 0 ? 'neg' : 'pos') + '">' + (n ? (-actual * 100).toFixed(2) + '%' : '—') + '</b><small>Math says ' + (-he * 100).toFixed(2) + '%' + (n ? ', ± ' + (se * 196).toFixed(1) + '% luck' : '') + '</small></div>' +
      '<div class="tile"><span>Win / push / lose</span><b>' + (decided ? pct(st.wins / decided, 0) + ' / ' + pct(st.pushes / decided, 0) + ' / ' + pct(st.losses / decided, 0) : '—') + '</b><small>' + st.blackjacks + ' blackjacks, ' + st.busts + ' busts</small></div>' +
      '<div class="tile"><span>Strategy accuracy</span><b>' + (st.decisions ? pct(st.correct / st.decisions, 0) : '—') + '</b><small>' + st.correct + ' of ' + st.decisions + ' moves</small></div>' +
      '</div>' +
      '<div class="section"><h3>Bankroll</h3>' + bankrollChart() +
      '<p class="note">The dashed line is where the house edge alone would put you. Your real line swings around it. After a few hundred hands the swing is usually much bigger than the edge. Over many thousands of hands, the edge wins. ' + (rebuys ? 'You bought in again ' + rebuys + ' time' + (rebuys > 1 ? 's' : '') + '.' : '') + '</p></div>' +
      '<div class="section"><h3>Moves to review</h3>' + (st.mistakes.length
        ? '<div class="scroll"><table class="data"><thead><tr><th>Your hand</th><th>Dealer</th><th>You did</th><th>Basic strategy</th></tr></thead><tbody>' +
          st.mistakes.slice(-12).reverse().map((m) => '<tr><td class="text">' + esc(m.hand) + '</td><td>' + esc(m.up) + '</td><td class="text">' + esc(m.did) + '</td><td class="text">' + esc(m.should) + '</td></tr>').join('') + '</tbody></table></div>'
        : '<p class="note">No mistakes recorded yet.</p>') + '</div>' +
      '<div class="section"><h3>The other players this session</h3>' + (bots.length
        ? '<div class="scroll"><table class="data"><thead><tr><th>Player</th><th>Style</th><th>Rounds</th><th>Net</th><th>Result per bet</th></tr></thead><tbody>' +
          bots.map((b) => '<tr><td class="text">' + esc(b.name) + '</td><td class="text">' + BJ.BOT_STYLES[b.style].label + '</td><td>' + b.stats.rounds + '</td><td class="' + (b.stats.net >= 0 ? 'pos' : 'neg') + '">' + signedMoney(b.stats.net) + '</td><td>' +
            (b.stats.initialWagered ? signedPct(b.stats.net / b.stats.initialWagered, 1) : '—') + '</td></tr>').join('') + '</tbody></table></div>' +
          '<p class="note">A few hundred hands cannot rank these styles. The Simulator can.</p>'
        : '<p class="note">No computer players. Add some in Settings.</p>') + '</div>' +
      '<div class="row"><button class="btn" id="reset-stats">' + (resetArmed ? 'Click again to reset bankroll and stats' : 'Reset bankroll and stats') + '</button></div>';
    wireChart();
    $('reset-stats').onclick = () => {
      if (!resetArmed) { resetArmed = true; renderStats(); return; }
      resetArmed = false;
      if (busy || (table.phase !== 'betting' && table.phase !== 'roundOver')) {
        renderStats();
        $('reset-stats').insertAdjacentHTML('afterend', '<span class="hint">Finish the current hand first, then reset.</span>');
        return;
      }
      human.stats = BJ.newStats();
      human.bankroll = S.startBankroll;
      human.stats.peakBankroll = human.bankroll;
      human.stats.lowBankroll = human.bankroll;
      human.pendingBet = Math.min(lastBet, human.bankroll);
      sessionStart = human.bankroll;
      rebuys = 0;
      history = [];
      save();
      renderAll();
      renderStats();
    };
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  let draft = null;
  let setupMsg = '';

  function renderSetup() {
    if (!draft) draft = JSON.parse(JSON.stringify(S));
    const r = draft.rules;
    const sel = (id, opts, val) => '<select id="' + id + '">' + opts.map(([v, l]) => '<option value="' + v + '"' + (String(v) === String(val) ? ' selected' : '') + '>' + l + '</option>').join('') + '</select>';
    const chk = (id, val, label, help) => '<div class="field check"><input type="checkbox" id="' + id + '"' + (val ? ' checked' : '') + '><div><label for="' + id + '">' + label + '</label><br><small>' + help + '</small></div></div>';
    const nSeats = draft.bots.length + 1;
    const he = BJ.houseEdgeEstimate(r).total;

    $('view-setup').innerHTML =
      '<div><h2>Set up your table</h2><p class="lead">Changes start a new shoe. Your bankroll and stats stay.</p></div>' +
      '<div class="section"><h3>Casino rules</h3><p class="note">House edge with these rules: <b>' + he.toFixed(2) + '%</b></p><div class="form-grid">' +
      '<div class="field"><label for="set-decks">Decks in the shoe</label>' + sel('set-decks', [1, 2, 4, 5, 6, 8].map((d) => [d, d + (d === 1 ? ' deck' : ' decks')]), r.decks) + '<small>Fewer decks are slightly better for you.</small></div>' +
      '<div class="field"><label for="set-s17">Dealer on soft 17</label>' + sel('set-s17', [['s', 'Stands (better for you)'], ['h', 'Hits']], r.hitSoft17 ? 'h' : 's') + '<small>Soft 17 is a 17 with an Ace counted as 11.</small></div>' +
      '<div class="field"><label for="set-pay">Blackjack pays</label>' + sel('set-pay', [[1.5, '3 to 2'], [1.2, '6 to 5'], [1, '1 to 1']], r.blackjackPays) + '<small>6 to 5 is common on the Las Vegas Strip now. Avoid it.</small></div>' +
      '<div class="field"><label for="set-maxh">Split up to</label>' + sel('set-maxh', [[2, '2 hands'], [3, '3 hands'], [4, '4 hands']], r.maxHands) + '</div>' +
      '<div class="field"><label for="set-pen">Cut card at <span id="pen-out">' + Math.round(r.penetration * 100) + '%</span> of the shoe</label><input type="range" id="set-pen" min="50" max="85" step="5" value="' + Math.round(r.penetration * 100) + '"><small>Deeper cut = more cards before the shuffle. Good for counters.</small></div>' +
      chk('set-das', r.doubleAfterSplit, 'Double after split', 'You can double on a hand that came from a split.') +
      chk('set-sur', r.surrender, 'Late surrender', 'Give up your first two cards for half your bet, after the dealer checks for blackjack.') +
      chk('set-rsa', r.resplitAces, 'Re-split Aces', 'If a split Ace gets another Ace, you can split again.') +
      '</div></div>' +

      '<div class="section"><h3>Players at the table</h3><div class="form-grid">' +
      '<div class="field"><label for="set-nbots">Computer players</label>' + sel('set-nbots', [0, 1, 2, 3, 4, 5, 6].map((x) => [x, String(x)]), draft.bots.length) + '<small>They use cards from the same shoe, as in a real casino.</small></div>' +
      '<div class="field"><label for="set-seat">Your seat</label>' + sel('set-seat', Array.from({ length: nSeats }, (_, i) => [i, 'Seat ' + (i + 1) + (nSeats > 1 && i === 0 ? ' (first base, plays first)' : nSeats > 1 && i === nSeats - 1 ? ' (third base, plays last)' : '')]), Math.min(draft.seatPos, nSeats - 1)) + '<small>Your seat does not change your odds. Other players\' moves do not either, on average.</small></div>' +
      '<div class="field"><label for="set-botbet">Computer players bet</label>' + sel('set-botbet', [[5, '$5'], [10, '$10'], [25, '$25'], [100, '$100']], draft.botBet) + '</div>' +
      '<div class="field"><label for="set-speed">Dealing speed</label>' + sel('set-speed', [[1100, 'Slow'], [650, 'Normal'], [250, 'Fast'], [0, 'Instant']], draft.speed) + '</div>' +
      '</div><div class="bots" style="margin-top:12px">' +
      draft.bots.map((b, i) => '<div class="row"><label for="set-bot-' + i + '" style="min-width:70px">' + BJ.BOT_NAMES[i] + '</label>' + sel('set-bot-' + i, Object.keys(BJ.BOT_STYLES).map((k) => [k, BJ.BOT_STYLES[k].label + ': ' + BJ.BOT_STYLES[k].blurb]), b) + '</div>').join('') +
      '</div></div>' +

      '<div class="section"><h3>Teaching tools</h3><div class="form-grid">' +
      chk('set-odds', draft.showOdds, 'Live odds panel', 'Shows the expected value of each move and the chance to bust.') +
      '<div class="field"><label for="set-coach">Strategy coach</label>' + sel('set-coach', [['hint', 'Show the best move before I act'], ['after', 'Tell me after I act'], ['off', 'Off']], draft.coach) + '</div>' +
      chk('set-count', draft.showCount, 'Show the count', 'Turn this off to practice counting. You can check your count at any time.') +
      '<div class="field"><label for="set-bank">Buy-in amount ($)</label><input type="number" id="set-bank" min="100" step="100" value="' + draft.startBankroll + '"><small>Used when you buy in again or reset.</small></div>' +
      '</div></div>' +
      '<div class="row"><button class="btn primary" id="set-apply">Apply and start a new shoe</button><button class="btn" id="set-default">Use default settings</button><span class="hint" id="set-msg">' + esc(setupMsg) + '</span></div>' +
      '<div class="section" id="saved-progress"></div>';

    const readDraft = () => {
      r.decks = Number($('set-decks').value);
      r.hitSoft17 = $('set-s17').value === 'h';
      r.blackjackPays = Number($('set-pay').value);
      r.maxHands = Number($('set-maxh').value);
      r.penetration = Number($('set-pen').value) / 100;
      r.doubleAfterSplit = $('set-das').checked;
      r.surrender = $('set-sur').checked;
      r.resplitAces = $('set-rsa').checked;
      const nb = Number($('set-nbots').value);
      const bots = draft.bots.map((_, i) => ($('set-bot-' + i) ? $('set-bot-' + i).value : 'basic'));
      const defaults = ['basic', 'mimic', 'counter', 'nobust', 'basic', 'mimic'];
      while (bots.length < nb) bots.push(defaults[bots.length]);
      draft.bots = bots.slice(0, nb);
      draft.seatPos = Math.min(Number($('set-seat').value), draft.bots.length);
      draft.botBet = Number($('set-botbet').value);
      draft.speed = Number($('set-speed').value);
      draft.showOdds = $('set-odds').checked;
      draft.coach = $('set-coach').value;
      draft.showCount = $('set-count').checked;
      draft.startBankroll = Math.max(100, Number($('set-bank').value) || 1000);
    };
    $('view-setup').onchange = (e) => {
      if (e.target.closest('#saved-progress')) return;
      readDraft();
      setupMsg = 'Not applied yet.';
      if (e.target.id === 'set-nbots' || e.target.id.startsWith('set-') && ['set-decks', 'set-s17', 'set-pay', 'set-das', 'set-sur', 'set-rsa', 'set-maxh'].includes(e.target.id)) renderSetup();
      else $('set-msg').textContent = setupMsg;
    };
    $('set-pen').oninput = () => { $('pen-out').textContent = $('set-pen').value + '%'; };
    $('set-apply').onclick = () => {
      readDraft();
      if (table.phase !== 'betting' && table.phase !== 'roundOver') {
        setupMsg = 'Finish the current hand first, then apply.';
        $('set-msg').textContent = setupMsg;
        return;
      }
      Object.assign(S, JSON.parse(JSON.stringify(draft)));
      buildTable();
      save();
      renderAll();
      setupMsg = 'Applied. New shoe shuffled.';
      draft = null;
      renderSetup();
    };
    $('set-default').onclick = () => {
      draft = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
      setupMsg = 'Defaults loaded. Not applied yet.';
      renderSetup();
    };
    renderSavedProgress();
  }

  // ---------------------------------------------------------------------------
  // Saved progress: profiles, export / import, reset everything
  // ---------------------------------------------------------------------------

  let profMsg = '';
  let armed = null; // id of a button waiting for its second click
  let exportText = '';

  function profileSummary(id) {
    const d = id === profiles.active ? currentData() : storeGet(profileKey(id));
    if (!d || !d.human) return 'New';
    const st = d.human.stats || {};
    return money(d.human.bankroll) + ' · ' + (st.rounds || 0).toLocaleString() + ' hands';
  }

  function saveIndex() {
    storeSet(INDEX_KEY, profiles);
  }

  function canChangeProfile() {
    if (busy || simRunning) {
      profMsg = 'Wait until the cards stop moving, then try again.';
      return false;
    }
    return true;
  }

  function loadProfile(id) {
    save();
    profiles.active = id;
    saveIndex();
    applyData(storeGet(profileKey(id)));
    renderAll();
    if (['playing', 'dealer', 'insurance', 'roundOver'].includes(table.phase)) run();
  }

  function newProfileId() {
    return 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
  }

  function uniqueName(base) {
    const names = new Set(profiles.list.map((x) => x.name));
    if (!names.has(base)) return base;
    for (let i = 2; ; i++) if (!names.has(base + ' ' + i)) return base + ' ' + i;
  }

  function cleanName(v, fallback) {
    const n = String(v || '').trim().slice(0, 30);
    return n || fallback;
  }

  // Checks pasted or loaded text. Returns {name, data} or throws an Error with a plain message.
  function parseImport(text) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error('This is not saved progress. Copy the whole text from Export, from { to }.'); }
    if (!obj || obj.app !== 'shoe-odds' || !obj.data || typeof obj.data !== 'object') throw new Error('This text is not from Shoe & Odds.');
    if (obj.v > DATA_VERSION) throw new Error('This save comes from a newer version of the game.');
    const d = obj.data;
    if (d.settings && typeof d.settings !== 'object') throw new Error('The settings in this save are damaged.');
    if (d.human && !(typeof d.human.bankroll === 'number' && d.human.bankroll >= 0)) throw new Error('The bankroll in this save is damaged.');
    if (d.table) {
      try { BJ.Table.fromSnapshot(d.table); } catch (e) { d.table = null; }
    }
    return { name: cleanName(obj.name, 'Imported'), data: d };
  }

  function confirmBtn(id, label, confirmLabel, extra) {
    return '<button class="btn' + (extra || '') + '" id="' + id + '">' + (armed === id ? confirmLabel : label) + '</button>';
  }

  function renderSavedProgress() {
    const box = $('saved-progress');
    if (!box) return;
    const active = activeProfile();
    const others = profiles.list.filter((x) => x.id !== profiles.active);
    box.innerHTML = '<h3>Saved progress</h3>' +
      (storageOK
        ? '<p>The game saves after every move, in this browser on this device. A reload continues the same hand. Your bankroll, stats, drill score, simulator results and settings stay until you reset them.</p>'
        : '<p class="neg">This browser blocks saving (for example, a private window). Your progress lasts only until you close the page. Use Export to keep a copy.</p>') +

      '<h4>Profiles</h4><p class="note">Each profile has its own bankroll, stats, drill score and settings. Use one for each person, or one for practice and one for "real" play.</p>' +
      '<div class="prof-list">' +
      '<div class="prof-row active"><div class="field"><label for="prof-name">Playing now</label><input id="prof-name" type="text" maxlength="30" value="' + esc(active.name) + '"></div>' +
      '<span class="prof-sum num">' + esc(profileSummary(active.id)) + '</span>' +
      '<button class="btn" id="prof-rename">Rename</button></div>' +
      others.map((x) => '<div class="prof-row"><b class="prof-title">' + esc(x.name) + '</b><span class="prof-sum num">' + esc(profileSummary(x.id)) + '</span>' +
        '<button class="btn" data-prof-switch="' + x.id + '">Switch to</button>' +
        confirmBtn('prof-del-' + x.id, 'Delete', 'Click again to delete') + '</div>').join('') +
      '</div>' +
      '<div class="row prof-new"><div class="field"><label for="prof-new-name">New profile</label><input id="prof-new-name" type="text" maxlength="30" placeholder="' + esc(uniqueName('Player ' + (profiles.list.length + 1))) + '"></div>' +
      '<button class="btn" id="prof-create">Create and switch</button></div>' +

      '<h4>Export and import</h4><p class="note">Export makes a copy of this profile as text. Paste it into a note or a message to keep it, or to move it to another device. Import adds a copy as a new profile.</p>' +
      '<div class="row"><button class="btn" id="prof-export">Export this profile</button>' + (exportText ? '<button class="btn" id="prof-copy">Copy text</button>' : '') + '</div>' +
      (exportText ? '<textarea id="prof-export-text" class="prof-text" readonly aria-label="Exported profile">' + esc(exportText) + '</textarea>' : '') +
      '<div class="field" style="margin-top:10px"><label for="prof-import-text">Paste saved text, or choose a file</label>' +
      '<textarea id="prof-import-text" class="prof-text" placeholder="{&quot;app&quot;:&quot;shoe-odds&quot;, ...}"></textarea></div>' +
      '<div class="row"><input id="prof-import-file" type="file" accept=".json,.txt,application/json,text/plain" aria-label="Choose a saved file"><button class="btn" id="prof-import">Import as new profile</button></div>' +

      '<h4>Reset everything</h4><p class="note">Clears this profile only: bankroll, stats, bankroll chart, drill score, simulator results, settings and the shoe. Other profiles stay. You cannot undo this. Export first if you want a copy.</p>' +
      '<div class="row">' + confirmBtn('prof-reset-all', 'Reset everything in "' + esc(active.name) + '"', 'Click again to reset everything', ' danger') + '</div>' +
      '<p class="hint" id="prof-msg" role="status">' + esc(profMsg) + '</p>';

    const rerender = (msg) => { if (msg !== undefined) profMsg = msg; renderSavedProgress(); };
    const disarmOthers = (id) => { armed = armed === id ? null : id; };

    $('prof-rename').onclick = () => {
      active.name = cleanName($('prof-name').value, active.name);
      saveIndex();
      rerender('Renamed to "' + active.name + '".');
    };
    box.querySelectorAll('[data-prof-switch]').forEach((b) => {
      b.onclick = () => {
        if (!canChangeProfile()) return rerender();
        const target = profiles.list.find((x) => x.id === b.dataset.profSwitch);
        armed = null;
        exportText = '';
        loadProfile(target.id);
        profMsg = 'Switched to "' + target.name + '".';
        renderSetup();
      };
    });
    for (const x of others) {
      $('prof-del-' + x.id).onclick = () => {
        if (armed !== 'prof-del-' + x.id) { disarmOthers('prof-del-' + x.id); return rerender(''); }
        armed = null;
        profiles.list = profiles.list.filter((y) => y.id !== x.id);
        storeDel(profileKey(x.id));
        saveIndex();
        rerender('Deleted "' + x.name + '".');
      };
    }
    $('prof-create').onclick = () => {
      if (!canChangeProfile()) return rerender();
      const name = uniqueName(cleanName($('prof-new-name').value, 'Player ' + (profiles.list.length + 1)));
      save();
      const id = newProfileId();
      profiles.list.push({ id, name });
      profiles.active = id;
      saveIndex();
      applyData(null);
      save();
      renderAll();
      armed = null;
      exportText = '';
      profMsg = 'Created "' + name + '". It starts with ' + money(S.startBankroll) + ' and default settings.';
      renderSetup();
    };
    $('prof-export').onclick = () => {
      exportText = JSON.stringify({ app: 'shoe-odds', v: DATA_VERSION, name: active.name, exported: new Date().toISOString(), data: currentData() });
      rerender('Export ready (' + Math.round(exportText.length / 1024) + ' KB of text). Copy it and keep it somewhere safe.');
    };
    if ($('prof-copy')) {
      $('prof-copy').onclick = () => {
        const ta = $('prof-export-text');
        const fallback = () => { ta.focus(); ta.select(); $('prof-msg').textContent = 'Copying is blocked here. The text is selected: copy it with your device\'s Copy command.'; };
        try {
          navigator.clipboard.writeText(exportText).then(() => { $('prof-msg').textContent = 'Copied. Paste it into a note or a message.'; }, fallback);
        } catch (e) { fallback(); }
      };
    }
    $('prof-import-file').onchange = () => {
      const f = $('prof-import-file').files[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => { $('prof-import-text').value = String(reader.result); $('prof-msg').textContent = 'File loaded. Select "Import as new profile".'; };
      reader.onerror = () => { $('prof-msg').textContent = 'The file could not be read. Try pasting the text.'; };
      reader.readAsText(f);
    };
    $('prof-import').onclick = () => {
      if (!canChangeProfile()) return rerender();
      let parsed;
      try { parsed = parseImport($('prof-import-text').value); } catch (e) { return rerender(e.message); }
      save();
      const id = newProfileId();
      const name = uniqueName(parsed.name);
      if (!storeSet(profileKey(id), parsed.data) && storageOK) return rerender('There is no space left to save this profile. Delete an old profile first.');
      profiles.list.push({ id, name });
      saveIndex();
      exportText = '';
      armed = null;
      if (!storageOK) {
        // Nothing persists, so load the data straight into the game.
        profiles.active = id;
        applyData(parsed.data);
        renderAll();
      } else {
        loadProfile(id);
      }
      profMsg = 'Imported as "' + name + '" and switched to it.';
      renderSetup();
    };
    $('prof-reset-all').onclick = () => {
      if (armed !== 'prof-reset-all') { disarmOthers('prof-reset-all'); return rerender(''); }
      if (!canChangeProfile()) return rerender();
      armed = null;
      exportText = '';
      applyData(null);
      save();
      renderAll();
      profMsg = 'Everything in "' + active.name + '" is reset.';
      renderSetup();
    };
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  const startData = storeGet(profileKey(profiles.active));
  try {
    applyData(startData);
    renderAll();
  } catch (e) {
    if (startData) storeSet('shoe-odds-backup:' + profiles.active, startData);
    applyData(null);
    addLog('info', 'Your saved progress could not be read, so this profile started fresh. A copy of the old data is kept in this browser.');
    renderAll();
  }
  show((location.hash || '').slice(1) || 'table');
  // A saved hand continues where it stopped.
  if (['playing', 'dealer', 'insurance', 'roundOver'].includes(table.phase)) run();
})();
