'use strict';
/* Squire: offline first accountability app. All data lives on this device (localStorage). */

const KEY = 'squire.v1';
const WINDOW = 60 * 60 * 1000;      // a scheduled check in can be answered for one hour
const STAY_M = 75;                  // quiet time counts as "stayed put" within this many meters
const NATURE_SPOT_M = 150;          // radius around a saved nature spot
const DAY = 24 * 60 * 60 * 1000;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const OVERPASS = 'https://overpass-api.de/api/interpreter';

const S = load();
let tab = 'today';
let busy = false;

/* ---------- coach: face, sayings, voice clips and links, all read from coach.json ---------- */

const COACH_KEY = 'squire.coach';
let C = (() => { try { return JSON.parse(localStorage.getItem(COACH_KEY)) || null; } catch (e) { return null; } })();

async function fetchCoach() {
  if (typeof fetch !== 'function') return;
  try {
    const r = await fetch('coach.json', { cache: 'no-cache' });
    if (!r.ok) return;
    C = await r.json();
    localStorage.setItem(COACH_KEY, JSON.stringify(C));   // last good copy, for off the grid
    render();
  } catch (e) { /* offline: keep the saved copy */ }
}

function coachMessage() {
  if (!C) return null;
  const now = Date.now();
  const kind = S.checkins.some(c => !c.ok && c.t > now - DAY) ? 'flagged'
    : occurrences().some(o => o.state === 'missed' && o.t > now - DAY) ? 'missed'
    : S.sessions.some(s => s.done && dayKey(s.start) === dayKey(now)) ? 'quietDone'
    : 'daily';
  const list = (C[kind] && C[kind].length) ? C[kind] : (C.daily || []);
  if (!list.length) return null;
  const d = new Date();
  const dayNumber = Math.floor((d - new Date(d.getFullYear(), 0, 0)) / DAY);
  return list[dayNumber % list.length];
}

function coachCard() {
  const m = coachMessage();
  if (!m) return '';
  let h = '<div class="card"><div style="display:flex;gap:12px;align-items:center">';
  if (C.avatar) h += '<img src="' + esc(C.avatar) + '" alt="" width="64" height="64" style="border-radius:50%;object-fit:cover;flex:none">';
  h += '<div><div class="mute">' + esc(C.name || 'Your coach') + '</div><div>' + esc(m.text) + '</div></div></div>';
  h += '<div class="row" style="margin-top:10px"><button data-act="speak">' + (m.audio ? 'Hear it' : 'Read it aloud') + '</button>';
  if (m.link && /^https:\/\//.test(m.link)) h += '<a href="' + esc(m.link) + '" target="_blank" rel="noopener" style="text-align:center">' + esc(m.linkLabel || 'Open link') + '</a>';
  return h + '</div></div>';
}

function speak() {
  const m = coachMessage();
  if (!m) return;
  const read = () => { if (window.speechSynthesis) { speechSynthesis.cancel(); speechSynthesis.speak(new SpeechSynthesisUtterance(m.text)); } };
  if (m.audio) new Audio(m.audio).play().catch(read);   // the coach's own recording, when one is supplied
  else read();
}

function blank() {
  return { sessions: [], checkins: [], avoid: [], nature: [], schedule: [], active: null, intentions: {}, reflect: null, attended: {}, rsvp: {}, quests: {}, portals: [] };
}

function load() {
  const base = blank();
  try { return Object.assign(base, JSON.parse(localStorage.getItem(KEY) || '{}')); }
  catch (e) { return base; }
}
function save() { localStorage.setItem(KEY, JSON.stringify(S)); }

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const fmtTime = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const fmtDay = t => new Date(t).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
const dayKey = t => { const d = new Date(t); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };

let msgTimer;
function say(text) {
  const el = $('#msg');
  el.textContent = text; el.style.display = 'block';
  clearTimeout(msgTimer); msgTimer = setTimeout(() => { el.style.display = 'none'; }, 5000);
}

/* ---------- location ---------- */

function getPos() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser has no location support.'));
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy || 0 }),
      e => reject(new Error(e.code === 1 ? 'Location permission is off. Turn it on for this site in the browser settings.'
        : 'Could not get a location fix. Step outside or try again.')),
      { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 });
  });
}

function dist(a, b) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* ---------- quiet time ---------- */

async function startQuiet(mins) {
  if (busy) return; busy = true;
  say('Getting your location...');
  let pos = null;
  try { pos = await getPos(); } catch (e) { say(e.message + ' Starting without a location.'); }
  S.active = { start: Date.now(), mins, pos, rang: false };
  save(); busy = false; render();
}

async function finishQuiet() {
  if (busy || !S.active) return; busy = true;
  const a = S.active, end = Date.now();
  say('Checking your location...');
  let pos = null;
  try { pos = await getPos(); } catch (e) { say(e.message); }
  let stayed = null, moved = null;
  if (a.pos && pos) {
    moved = Math.round(dist(a.pos, pos));
    stayed = moved <= Math.max(STAY_M, a.pos.acc + pos.acc);
  }
  const at = a.pos || pos;
  const s = {
    id: uid(), start: a.start, end, mins: a.mins,
    done: (end - a.start) >= a.mins * 60000 * 0.95,
    stayed, moved,
    lat: at ? at.lat : null, lon: at ? at.lon : null,
    nature: !at ? 'unknown' : (nearNatureSpot(at) ? 'yes' : 'pending')
  };
  S.sessions.push(s); S.active = null; S.reflect = s.id; save(); busy = false;
  tab = 'quiet'; render();
  resolveNature();
}

function cancelQuiet() { S.active = null; save(); render(); }

function bell() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'sine'; o.frequency.value = 528;
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 4);
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 4.1);
  } catch (e) { /* no audio available */ }
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function tick() {
  const a = S.active;
  if (!a) return;
  const left = a.start + a.mins * 60000 - Date.now();
  if (left <= 0 && !a.rang) { a.rang = true; save(); bell(); if (tab === 'quiet') render(); }
  const el = $('#timer');
  if (el) {
    const sec = Math.max(0, Math.ceil(left / 1000));
    el.textContent = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }
  const arc = $('#arc');
  if (arc && arc.setAttribute) {
    const f = Math.min(1, (Date.now() - a.start) / (a.mins * 60000));
    arc.setAttribute('stroke-dashoffset', (RING * (1 - f)).toFixed(1));
  }
}

/* ---------- nature ---------- */

function nearNatureSpot(pos) { return S.nature.some(n => dist(n, pos) <= NATURE_SPOT_M); }

function natureQuery(lat, lon) {
  const at = lat.toFixed(5) + ',' + lon.toFixed(5);
  const lei = '[leisure~"^(park|nature_reserve|garden|dog_park)$"]';
  const land = '[landuse~"^(forest|meadow|grass|recreation_ground|orchard)$"]';
  const nat = '[natural~"^(wood|water|grassland|heath|scrub|wetland|beach)$"]';
  const bnd = '[boundary~"^(national_park|protected_area)$"]';
  return '[out:json][timeout:15];is_in(' + at + ')->.a;(' +
    'area.a' + lei + ';area.a' + land + ';area.a' + nat + ';area.a' + bnd + ';' +
    'nwr(around:50,' + at + ')' + lei + ';nwr(around:50,' + at + ')' + nat + ';' +
    ');out tags 3;';
}

let resolving = false;
async function resolveNature() {
  if (resolving || !navigator.onLine) return;
  resolving = true;
  for (const s of S.sessions) {
    if (s.nature !== 'pending' || s.lat == null) continue;
    try {
      const r = await fetch(OVERPASS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(natureQuery(s.lat, s.lon))
      });
      if (!r.ok) break;                       // service busy: leave pending, try again later
      const d = await r.json();
      s.nature = (d.elements && d.elements.length) ? 'yes' : 'no';
      save();
    } catch (e) { break; }                    // offline or blocked: stay pending
  }
  resolving = false; render();
}

/* ---------- check ins ---------- */

function occurrences() {
  const now = Date.now(), out = [];
  for (const sc of S.schedule) {
    const [h, m] = sc.time.split(':').map(Number);
    for (let d = 0; d < 7; d++) {
      const dt = new Date(); dt.setDate(dt.getDate() - d); dt.setHours(h, m, 0, 0);
      const t = dt.getTime();
      if (!sc.days.includes(dt.getDay()) || t > now || t < sc.created) continue;
      const hit = S.checkins.find(c => c.t >= t && c.t <= t + WINDOW);
      out.push({ t, state: hit ? (hit.ok ? 'clear' : 'flagged') : (now <= t + WINDOW ? 'due' : 'missed') });
    }
  }
  return out.sort((a, b) => b.t - a.t);
}

async function checkIn() {
  if (busy) return; busy = true;
  say('Getting your location...');
  try {
    const pos = await getPos();
    const hit = S.avoid.find(p => dist(p, pos) <= p.radius);
    // Only the yes or no is kept. The check in location itself is not stored.
    S.checkins.push({ t: Date.now(), ok: !hit });
    save();
    say(hit ? 'You are at a place on your list: ' + hit.name + '. Time to get back on the horse.' : 'All clear. Logged.');
  } catch (e) { say(e.message + ' Check in not logged.'); }
  busy = false; render();
}

/* ---------- places and schedule ---------- */

async function addPlace(kind) {
  if (busy) return;
  const name = ($('#' + kind + '-name').value || '').trim();
  if (!name) return say('Give it a name first.');
  busy = true; say('Getting your location...');
  try {
    const pos = await getPos();
    const item = { id: uid(), name, lat: pos.lat, lon: pos.lon };
    if (kind === 'avoid') { item.radius = Number($('#avoid-radius').value); S.avoid.push(item); }
    else S.nature.push(item);
    save(); say('Saved where you are standing now.');
  } catch (e) { say(e.message); }
  busy = false; render();
}

function addSchedule() {
  const time = $('#sc-time').value;
  const days = [...document.querySelectorAll('.days input:checked')].map(i => Number(i.value));
  if (!time || !days.length) return say('Pick a time and at least one day.');
  S.schedule.push({ id: uid(), time, days, created: Date.now() });
  save(); render();
}

function removeItem(list, id) {
  S[list] = S[list].filter(x => x.id !== id); save(); render();
}

function calendarFile() {
  if (!S.schedule.length) return say('Add a check in time first.');
  const pad = n => String(n).padStart(2, '0');
  const code = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Squire//Check in//EN'];
  for (const sc of S.schedule) {
    const [h, m] = sc.time.split(':').map(Number);
    const d = new Date(); d.setHours(h, m, 0, 0);
    while (!sc.days.includes(d.getDay())) d.setDate(d.getDate() + 1);
    const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + 'T' + pad(h) + pad(m) + '00';
    lines.push('BEGIN:VEVENT', 'UID:' + sc.id + '@squire', 'DTSTAMP:' + stamp, 'DTSTART:' + stamp, 'DURATION:PT15M',
      'RRULE:FREQ=WEEKLY;BYDAY=' + sc.days.map(x => code[x]).join(','),
      'SUMMARY:Squire check in', 'URL:' + location.origin + location.pathname,
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Squire check in', 'TRIGGER:PT0M', 'END:VALARM', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar' }));
  a.download = 'squire-check-ins.ics';
  document.body.appendChild(a); a.click(); a.remove();
}

/* ---------- coach summary ---------- */

function summary() {
  const since = Date.now() - 7 * DAY;
  const ses = S.sessions.filter(s => s.start >= since && s.done);
  const days = new Set(ses.map(s => dayKey(s.start))).size;
  const rated = ses.filter(x => x.mood);
  const qNow = quests().filter(q => S.quests[q.id] && !S.quests[q.id].completedAt).map(q => q.title + ' ' + Math.round(questProgress(q).pct * 100) + '%');
  const qDone = quests().filter(q => S.quests[q.id] && S.quests[q.id].completedAt).map(q => q.title);
  const went = events().filter(ev => S.attended[evId(ev)] && S.attended[evId(ev)].t >= since).map(ev => ev.title);
  const occ = occurrences();
  const count = st => occ.filter(o => o.state === st).length;
  const extra = S.checkins.filter(c => c.t >= since);
  const lines = [
    'Squire summary, last 7 days (' + fmtDay(since) + ' to ' + fmtDay(Date.now()) + ')',
    '',
    'Quiet time: ' + days + ' of 7 days, ' + ses.length + ' full sessions',
    'Stayed in one place: ' + ses.filter(s => s.stayed === true).length + ' yes, ' + ses.filter(s => s.stayed === false).length + ' no, ' + ses.filter(s => s.stayed == null).length + ' not confirmed',
    'In nature: ' + ses.filter(s => s.nature === 'yes').length + ' yes, ' + ses.filter(s => s.nature === 'no').length + ' no, ' + ses.filter(s => s.nature === 'pending' || s.nature === 'unknown').length + ' not confirmed',
    'Feeling after quiet time: ' + (rated.length ? (rated.reduce((a, x) => a + x.mood, 0) / rated.length).toFixed(1) + ' of 5 on ' + rated.length + ' ratings' : 'not rated'),
    'Intention set: ' + lastDays(7).filter(x => S.intentions[dayKey(x)]).length + ' of 7 days',
    'Gratitude notes: ' + ses.filter(x => x.grateful).length,
    'Quests in progress: ' + (qNow.length ? qNow.join(', ') : 'none'),
    'Quests completed: ' + (qDone.length ? qDone.join(', ') : 'none'),
    'Events attended: ' + (went.length ? went.length + ' (' + went.join(', ') + ')' : '0'),
    '',
    'Scheduled check ins: ' + (count('clear') + count('flagged')) + ' made of ' + (occ.length - count('due')) + ', ' + count('missed') + ' missed',
    'All check ins: ' + extra.filter(c => c.ok).length + ' clear, ' + extra.filter(c => !c.ok).length + ' at a listed place'
  ];
  return lines.join('\n');
}

async function shareSummary() {
  const text = summary();
  try {
    if (navigator.share) await navigator.share({ text });
    else { await navigator.clipboard.writeText(text); say('Copied. Paste it into a message to your coach.'); }
  } catch (e) { /* share sheet closed */ }
}

/* ---------- graphics, week strip, intention and reflection ---------- */

const RING = 628.3;   // circumference of the timer ring, radius 100
const MOODS = ['Rough', 'Low', 'Okay', 'Good', 'Great'];
let tempMood = 0;
const LEAF = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 19c0-8 5-13 14-14 0 9-5 14-14 14zM5 19l7-7"/></svg>';
const HERO = '<div class="hero"><svg viewBox="0 0 360 120" preserveAspectRatio="xMidYMid slice" role="img" aria-label="Trail through hills at sunrise"><rect width="360" height="120" fill="#f3d9a4"/><circle cx="270" cy="62" r="26" fill="#f6b756"/><path d="M0 78 Q60 40 130 70 T260 62 T360 70 V120 H0Z" fill="#7fae7a"/><path d="M0 96 Q90 62 180 90 T360 84 V120 H0Z" fill="#3f7d57"/><path d="M150 120 Q170 100 200 96 T250 80" fill="none" stroke="#f6f4ee" stroke-width="5" stroke-linecap="round" stroke-dasharray="2 9"/><g fill="#1f3d2b"><path d="M48 96l10-26 10 26z"/><path d="M70 100l8-20 8 20z"/><path d="M300 98l9-24 9 24z"/></g></svg></div>';

function lastDays(n) {
  const out = [];
  for (let d = n - 1; d >= 0; d--) { const x = new Date(); x.setDate(x.getDate() - d); out.push(x); }
  return out;
}

function streak() {
  const has = k => S.sessions.some(s => s.done && dayKey(s.start) === k);
  const x = new Date(); let n = 0;
  if (!has(dayKey(x))) x.setDate(x.getDate() - 1);   // today still open: count through yesterday
  while (has(dayKey(x))) { n++; x.setDate(x.getDate() - 1); }
  return n;
}

function weekCard() {
  const since = Date.now() - 7 * DAY;
  const wk = S.sessions.filter(s => s.start >= since && s.done);
  let h = '<div class="card"><div class="week">' + lastDays(7).map((x, i) => {
    const ses = S.sessions.filter(s => s.done && dayKey(s.start) === dayKey(x));
    const nat = ses.some(s => s.nature === 'yes');
    return '<div><div class="dot' + (ses.length ? ' on' : '') + (i === 6 ? ' today' : '') + '">' + (ses.length ? (nat ? LEAF : '&#10003;') : '') + '</div>' + DAYS[x.getDay()] + '</div>';
  }).join('') + '</div>';
  h += '<div class="stats"><div><b>' + streak() + '</b><span class="mute">day streak</span></div>' +
    '<div><b>' + Math.round(wk.reduce((a, s) => a + (s.end - s.start) / 60000, 0)) + '</b><span class="mute">quiet minutes</span></div>' +
    '<div><b>' + wk.filter(s => s.nature === 'yes').length + '</b><span class="mute">in nature</span></div></div>' +
    '<p class="mute" style="margin:10px 0 0">Filled circle: quiet time done. Leaf: done in nature.</p></div>';
  return h;
}

function intentionCard() {
  const v = S.intentions[dayKey(Date.now())];
  return '<div class="card"><h2>Intention for today</h2>' + (v ? '<p>' + esc(v) + '</p>' : '') +
    '<div class="row"><input type="text" id="intent" maxlength="140" placeholder="' + (v ? 'Change it' : 'One thing I will do today') + '"><button data-act="save-intention">Save</button></div></div>';
}

function saveIntention() {
  const v = ($('#intent').value || '').trim();
  if (!v) return say('Type your intention first.');
  S.intentions[dayKey(Date.now())] = v; save(); render();
}

function viewReflect() {
  return '<div class="card"><h2>Quiet time logged</h2><p class="mute">How do you feel now?</p><div class="moods">' +
    MOODS.map((m, i) => '<button data-act="mood" data-mood="' + (i + 1) + '">' + m + '</button>').join('') + '</div>' +
    '<p class="mute">One thing I am grateful for</p><input type="text" id="grateful" maxlength="140">' +
    '<p><button class="go" data-act="save-reflect">Save</button></p><p><button data-act="skip-reflect">Skip</button></p>' +
    '<p class="mute">Your words stay on this phone. Your coach sees only the rating average and counts.</p></div>';
}

function saveReflect(skip) {
  const s = S.sessions.find(x => x.id === S.reflect);
  if (s && !skip) { s.mood = tempMood || null; s.grateful = ($('#grateful').value || '').trim() || null; }
  S.reflect = null; tempMood = 0; save(); tab = 'today'; render();
}

/* ---------- in person events and videos, both read from coach.json ---------- */

const HOUR = 60 * 60 * 1000;
const events = () => (C && C.events) || [];
const evId = ev => ev.id || (ev.title + '|' + ev.date);
const evStart = ev => new Date(ev.date + 'T' + (ev.time || '09:00') + ':00').getTime();
const upcoming = () => events().filter(ev => evStart(ev) > Date.now() - 4 * HOUR).sort((a, b) => evStart(a) - evStart(b));
const safeUrl = u => /^https:\/\//.test(u || '') || /^coach\/[\w.\- ]+$/.test(u || '');

function eventCard(ev, heading) {
  const id = evId(ev), t = evStart(ev), now = Date.now(), att = S.attended[id];
  const where = [ev.place, ev.address].filter(Boolean).join(', ');
  let h = '<div class="card">' + (heading ? '<div class="mute">' + heading + '</div>' : '') + '<h2>' + esc(ev.title) + '</h2>' +
    '<p>' + fmtDay(t) + ' at ' + fmtTime(t) + (where ? '<br>' + esc(where) : '') + '</p>' +
    (ev.note ? '<p class="mute">' + esc(ev.note) + '</p>' : '');
  if (att) h += '<p class="ok">You checked in at this event' + (att.verified ? ', location confirmed.' : '.') + '</p>';
  else if (now >= t - HOUR && now <= t + 4 * HOUR) h += '<p><button class="go" data-act="event-here" data-id="' + esc(id) + '">I am here</button></p>';
  h += '<div class="row"><button data-act="rsvp" data-id="' + esc(id) + '">' + (S.rsvp[id] ? 'Going. Tap to undo' : 'I plan to come') + '</button>' +
    '<button data-act="event-cal" data-id="' + esc(id) + '">Add to calendar</button></div>';
  const q = ev.lat != null ? ev.lat + ',' + ev.lon : (ev.address || '');
  if (q) h += '<p style="margin-bottom:0"><a href="https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(q) + '" target="_blank" rel="noopener">Directions</a></p>';
  if (ev.link && safeUrl(ev.link)) h += '<p style="margin-bottom:0"><a href="' + esc(ev.link) + '" target="_blank" rel="noopener">More about this event</a></p>';
  return h + '</div>';
}

function nextEventCard() { const u = upcoming(); return u.length ? eventCard(u[0], 'Next event') : ''; }

function eventsSection() {
  const u = upcoming();
  return u.length ? u.map((ev, i) => eventCard(ev, i ? '' : 'In person events')).join('')
    : '<div class="card"><h2>In person events</h2><p class="mute">Nothing scheduled yet.</p></div>';
}

async function eventHere(id) {
  const ev = events().find(x => evId(x) === id);
  if (!ev || busy) return;
  if (ev.lat == null) { S.attended[id] = { t: Date.now(), verified: false }; save(); say('Checked in. Welcome.'); return render(); }
  busy = true; say('Getting your location...');
  try {
    const pos = await getPos();
    if (dist(ev, pos) <= (ev.radius || 300) + Math.min(pos.acc, 200)) { S.attended[id] = { t: Date.now(), verified: true }; save(); say('Checked in. Welcome.'); }
    else say('You do not look to be at the event yet. Try again when you arrive.');
  } catch (e) { say(e.message + ' Not checked in.'); }
  busy = false; render();
}

function eventCalendar(id) {
  const ev = events().find(x => evId(x) === id);
  if (!ev) return;
  const pad = n => String(n).padStart(2, '0'), d = new Date(evStart(ev));
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + 'T' + pad(d.getHours()) + pad(d.getMinutes()) + '00';
  const clean = x => String(x || '').replace(/[\r\n]+/g, ' ').replace(/([,;\\])/g, '\\$1');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Squire//Event//EN', 'BEGIN:VEVENT', 'UID:' + encodeURIComponent(id) + '@squire',
    'DTSTAMP:' + stamp, 'DTSTART:' + stamp, 'DURATION:PT' + (ev.minutes || 90) + 'M', 'SUMMARY:' + clean(ev.title),
    'LOCATION:' + clean([ev.place, ev.address].filter(Boolean).join(', ')), 'DESCRIPTION:' + clean(ev.note),
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + clean(ev.title), 'TRIGGER:-PT60M', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/calendar' }));
  a.download = 'squire-event.ics';
  document.body.appendChild(a); a.click(); a.remove();
}

function videoCard(v) {
  let h = '<div class="card"><h2>' + esc(v.title || 'Video') + '</h2>';
  const yt = /(?:youtu\.be\/|[?&]v=|\/embed\/|\/shorts\/)([\w-]{11})/.exec(v.url || '');
  if (yt) h += '<iframe src="https://www.youtube-nocookie.com/embed/' + yt[1] + '" title="' + esc(v.title || 'Video') + '" style="width:100%;aspect-ratio:16/9;border:0;border-radius:10px" allow="fullscreen; picture-in-picture" allowfullscreen loading="lazy"></iframe>';
  else if (safeUrl(v.url) && /\.(mp4|m4v|mov|webm)$/i.test(v.url)) h += '<video controls playsinline preload="metadata" style="width:100%;border-radius:10px" src="' + esc(v.url) + '"></video>';
  else if (safeUrl(v.url)) h += '<p><a href="' + esc(v.url) + '" target="_blank" rel="noopener">Watch the video</a></p>';
  return h + (v.note ? '<p class="mute">' + esc(v.note) + '</p>' : '') + '</div>';
}

function videosSection() {
  const vs = (C && C.videos) || [];
  return vs.length ? vs.map(videoCard).join('') : '<div class="card"><h2>Videos from your coach</h2><p class="mute">No videos yet.</p></div>';
}

/* ---------- quests: multi step challenges set by the coach in coach.json ---------- */

const quests = () => (C && C.quests) || [];
const stepId = (st, i) => st.id || String(i);

function stepProgress(st, i, state) {
  const since = state.start, n = st.count || 1;
  const ses = S.sessions.filter(s => s.done && s.start >= since);
  const day0 = new Date(since); day0.setHours(0, 0, 0, 0);
  let have;
  switch (st.type) {
    case 'quiet': have = ses.length; break;
    case 'nature': have = ses.filter(s => s.nature === 'yes').length; break;
    case 'grateful': have = ses.filter(s => s.grateful).length; break;
    case 'clear': have = S.checkins.filter(c => c.ok && c.t >= since).length; break;
    case 'event': have = Object.values(S.attended).filter(a => a.t >= since).length; break;
    case 'intention': have = Object.keys(S.intentions).filter(k => { const p = k.split('-').map(Number); return S.intentions[k] && new Date(p[0], p[1] - 1, p[2]) >= day0; }).length; break;
    case 'streak': have = streak(); break;
    default: have = state.done[stepId(st, i)] ? n : 0;       // manual step the person marks done
  }
  return { have: Math.min(have, n), n };
}

function questProgress(q) {
  const state = S.quests[q.id];
  if (!state) return { pct: 0, done: 0, total: (q.steps || []).length, complete: false };
  let sum = 0, done = 0;
  (q.steps || []).forEach((st, i) => { const p = stepProgress(st, i, state); sum += p.have / p.n; if (p.have >= p.n) done++; });
  const total = (q.steps || []).length;
  return { pct: total ? sum / total : 0, done, total, complete: total > 0 && done === total };
}

function refreshQuests() {
  for (const q of quests()) {
    const state = S.quests[q.id];
    if (state && !state.completedAt && questProgress(q).complete) { state.completedAt = Date.now(); save(); say('Quest complete: ' + q.title); }
  }
}

const bar = pct => '<div class="bar"><i style="width:' + Math.round(pct * 100) + '%"></i></div>';

function questCard(q) {
  const state = S.quests[q.id], p = questProgress(q);
  let h = '<div class="card"><h2>' + esc(q.title) + '</h2>' + (q.note ? '<p class="mute">' + esc(q.note) + '</p>' : '');
  if (state && state.completedAt) h += '<p class="ok"><b>Completed ' + fmtDay(state.completedAt) + '</b></p>';
  else if (state) h += bar(p.pct) + '<p class="mute">' + p.done + ' of ' + p.total + ' steps done. Started ' + fmtDay(state.start) + '.</p>';
  h += '<ul class="list">' + (q.steps || []).map((st, i) => {
    let right = '';
    if (state) {
      const sp = stepProgress(st, i, state);
      if (state.completedAt || sp.have >= sp.n) right = '<span class="ok">&#10003; done</span>';
      else if (!st.type || st.type === 'manual') right = '<button class="small" data-act="quest-step" data-id="' + esc(q.id) + '" data-step="' + esc(stepId(st, i)) + '">Mark done</button>';
      else right = '<span class="mute">' + sp.have + ' of ' + sp.n + '</span>';
    }
    return '<li><span>' + esc(st.text) + '</span>' + right + '</li>';
  }).join('') + '</ul>';
  if (!state) h += '<p><button class="go" data-act="quest-start" data-id="' + esc(q.id) + '">Start this quest</button></p>';
  else h += '<p style="margin-bottom:0"><button class="small" data-act="' + (state.completedAt ? 'quest-start' : 'quest-quit') + '" data-id="' + esc(q.id) + '">' + (state.completedAt ? 'Do it again' : 'Drop this quest') + '</button></p>';
  return h + '</div>';
}

function viewQuests() {
  const qs = quests();
  if (!qs.length) return '<div class="card"><h2>Quests</h2><p class="mute">No quests yet.</p></div>';
  const rank = q => !S.quests[q.id] ? 1 : S.quests[q.id].completedAt ? 2 : 0;      // in progress first, finished last
  return qs.slice().sort((a, b) => rank(a) - rank(b)).map(questCard).join('');
}

function activeQuestCard() {
  const q = quests().find(x => S.quests[x.id] && !S.quests[x.id].completedAt);
  if (!q) return '';
  const p = questProgress(q);
  return '<div class="card"><div class="mute">Your quest</div><h2>' + esc(q.title) + '</h2>' + bar(p.pct) +
    '<p class="mute">' + p.done + ' of ' + p.total + ' steps done.</p><button data-tab="quests">Open quest</button></div>';
}

/* ---------- launchpad: doors to other guides, apps and accounts ---------- */

const TILE_COLORS = ['#3f7d57', '#b3541e', '#2d6a8a', '#7a4f9a', '#8a6d1f', '#a32828'];

function portalTile(p, i) {
  return '<a class="tile" href="' + esc(p.url) + '" target="_blank" rel="noopener"><span style="background:' + TILE_COLORS[i % TILE_COLORS.length] + '">' +
    esc((p.name || '?').trim().charAt(0).toUpperCase()) + '</span><b>' + esc(p.name) + '</b><small>' + esc(p.cat || '') + '</small></a>';
}

function portalCard() {
  const all = ((C && C.portals) || []).concat(S.portals).filter(p => /^https:\/\//.test(p.url || ''));
  let h = '<div class="card"><h2>My guides and apps</h2>';
  h += all.length ? '<div class="tiles">' + all.map(portalTile).join('') + '</div>' : '<p class="mute">Add the other apps, coaches and sites you use.</p>';
  h += '<details><summary class="mute">Add or remove my own</summary>';
  if (S.portals.length) h += '<ul class="list">' + S.portals.map(p => '<li><span>' + esc(p.name) + '</span><button class="small" data-act="remove-portal" data-id="' + p.id + '">Remove</button></li>').join('') + '</ul>';
  h += '<p><input type="text" id="portal-name" placeholder="Name" maxlength="30"></p><p><input type="text" id="portal-url" placeholder="Web address, starting with https://" inputmode="url" autocapitalize="off"></p>' +
    '<div class="row"><select id="portal-cat"><option>Personal development</option><option>Workout</option><option>Information</option><option>Other</option></select><button data-act="add-portal">Add</button></div></details></div>';
  return h;
}

function addPortal() {
  const name = ($('#portal-name').value || '').trim();
  let url = ($('#portal-url').value || '').trim();
  if (url && !/^[a-z]+:\/\//i.test(url)) url = 'https://' + url;
  if (!name || !/^https:\/\/[^\s.]+\.[^\s]+$/.test(url)) return say('Give it a name and a web address that starts with https.');
  S.portals.push({ id: uid(), name, url, cat: $('#portal-cat').value }); save(); render();
}

/* ---------- dashboard: review every input, plus backup and restore ---------- */

const keyDate = k => { const p = k.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2]); };

function longestStreak() {
  const days = [...new Set(S.sessions.filter(s => s.done).map(s => keyDate(dayKey(s.start)).getTime()))].sort((a, b) => a - b);
  let best = 0, run = 0, prev = null;
  for (const d of days) { run = (prev != null && Math.round((d - prev) / DAY) === 1) ? run + 1 : 1; best = Math.max(best, run); prev = d; }
  return best;
}

function section(title, count, body, open) {
  return '<div class="card"><details' + (open ? ' open' : '') + '><summary><b>' + title + '</b> <span class="mute">(' + count + ')</span></summary>' +
    (count ? body : '<p class="mute">Nothing yet.</p>') + '</details></div>';
}

function viewDash() {
  const done = S.sessions.filter(s => s.done);
  const stat = (n, label) => '<div><b>' + n + '</b><span class="mute">' + label + '</span></div>';
  let h = '<div class="card"><h2>My dashboard</h2><div class="stats">' + stat(done.length, 'quiet times') +
    stat(Math.round(S.sessions.reduce((a, s) => a + (s.end - s.start) / 60000, 0)), 'minutes') + stat(done.filter(s => s.nature === 'yes').length, 'in nature') + '</div>' +
    '<div class="stats" style="margin-top:10px">' + stat(longestStreak(), 'best streak') + stat(S.checkins.filter(c => c.ok).length, 'clear check ins') +
    stat(quests().filter(q => S.quests[q.id] && S.quests[q.id].completedAt).length, 'quests done') + '</div></div>';

  const ses = S.sessions.slice().sort((a, b) => b.start - a.start);
  h += section('Quiet times', ses.length, '<ul class="list">' + ses.map(s => '<li style="display:block"><div>' + fmtDay(s.start) + ', ' + fmtTime(s.start) + ', ' +
    Math.round((s.end - s.start) / 60000) + ' min' + (s.done ? '' : ' (cut short)') + '</div><div>' + stayLabel(s) + ', ' + natureLabel(s) +
    (s.mood ? ', felt ' + MOODS[s.mood - 1].toLowerCase() : '') + '</div>' + (s.grateful ? '<div class="mute">Grateful for: ' + esc(s.grateful) + '</div>' : '') + '</li>').join('') + '</ul>', true);

  const ints = Object.keys(S.intentions).filter(k => S.intentions[k]).sort((a, b) => keyDate(b) - keyDate(a));
  h += section('Intentions', ints.length, '<ul class="list">' + ints.map(k => '<li style="display:block"><div class="mute">' + fmtDay(keyDate(k)) + '</div>' + esc(S.intentions[k]) + '</li>').join('') + '</ul>');

  const cks = S.checkins.slice().sort((a, b) => b.t - a.t);
  h += section('Check ins', cks.length, '<ul class="list">' + cks.map(c => '<li><span>' + fmtDay(c.t) + ', ' + fmtTime(c.t) + '</span>' + (c.ok ? '<span class="ok">clear</span>' : '<span class="bad">at a listed place</span>') + '</li>').join('') + '</ul>');

  const qs = quests().filter(q => S.quests[q.id]);
  h += section('Quests', qs.length, '<ul class="list">' + qs.map(q => { const st = S.quests[q.id]; return '<li><span>' + esc(q.title) + '</span><span class="mute">' +
    (st.completedAt ? 'completed ' + fmtDay(st.completedAt) : Math.round(questProgress(q).pct * 100) + '% since ' + fmtDay(st.start)) + '</span></li>'; }).join('') + '</ul>');

  const evs = events().filter(ev => S.attended[evId(ev)]);
  h += section('Events attended', evs.length, '<ul class="list">' + evs.map(ev => '<li><span>' + esc(ev.title) + '</span><span class="mute">' + fmtDay(S.attended[evId(ev)].t) + '</span></li>').join('') + '</ul>');

  h += section('My places, times and apps', S.avoid.length + S.nature.length + S.schedule.length + S.portals.length, '<ul class="list">' +
    S.avoid.map(p => '<li><span>' + esc(p.name) + '</span><span class="mute">stay away, ' + p.radius + ' m</span></li>').join('') +
    S.nature.map(p => '<li><span>' + esc(p.name) + '</span><span class="mute">nature spot</span></li>').join('') +
    S.schedule.map(x => '<li><span>' + x.days.slice().sort().map(d => DAYS[d]).join(' ') + ' at ' + x.time + '</span><span class="mute">check in time</span></li>').join('') +
    S.portals.map(p => '<li><span>' + esc(p.name) + '</span><span class="mute">' + esc(p.cat || 'app') + '</span></li>').join('') + '</ul><p class="mute">Change these on the Places tab and the Today screen.</p>');

  h += '<div class="card"><h2>Keep it long term</h2><p class="mute">Everything lives on this phone only. Save a backup file to iCloud, Google Drive or email so a lost or new phone does not lose it.</p>' +
    '<p class="mute">Last backup: ' + (S.lastBackup ? fmtDay(S.lastBackup) : 'never') + '</p>' +
    '<button class="go" data-act="backup">Save a backup file</button>' +
    '<p><button data-act="csv">Save quiet times as a spreadsheet file</button></p>' +
    '<p><button data-act="restore">Restore from a backup file</button><input type="file" id="restore-file" accept=".json,application/json" hidden></p></div>';
  return h;
}

function buildBackup() { S.lastBackup = Date.now(); save(); return JSON.stringify({ app: 'squire', version: 1, saved: S.lastBackup, data: S }); }

function applyBackup(text) {
  let o;
  try { o = JSON.parse(text); } catch (e) { return false; }
  if (!o || o.app !== 'squire' || !o.data || !Array.isArray(o.data.sessions)) return false;
  Object.keys(S).forEach(k => delete S[k]);
  Object.assign(S, blank(), o.data, { active: null, reflect: null });
  save(); return true;
}

async function sendFile(name, type, text) {
  try {
    const f = new File([text], name, { type });
    if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f] }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
}

const fileDate = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

async function backupFile() { await sendFile('squire-backup-' + fileDate() + '.json', 'application/json', buildBackup()); render(); }

function buildCsv() {
  const q = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const rows = [['Date', 'Start', 'Minutes', 'Completed', 'Stayed put', 'In nature', 'Feeling', 'Grateful for', 'Intention that day']];
  S.sessions.slice().sort((a, b) => a.start - b.start).forEach(s => rows.push([new Date(s.start).toLocaleDateString(), fmtTime(s.start), Math.round((s.end - s.start) / 60000),
    s.done ? 'Yes' : 'No', s.stayed == null ? '' : (s.stayed ? 'Yes' : 'No'), s.nature, s.mood ? MOODS[s.mood - 1] : '', s.grateful || '', S.intentions[dayKey(s.start)] || '']));
  return rows.map(r => r.map(q).join(',')).join('\r\n');
}

function csvFile() { sendFile('squire-quiet-times-' + fileDate() + '.csv', 'text/csv', buildCsv()); }

/* ---------- views ---------- */

function natureLabel(s) {
  return s.nature === 'yes' ? '<span class="ok">in nature</span>'
    : s.nature === 'no' ? '<span class="warn">not in nature</span>'
    : s.nature === 'pending' ? '<span class="mute">nature check waits for signal</span>'
    : '<span class="mute">no location</span>';
}
function stayLabel(s) {
  return s.stayed === true ? '<span class="ok">stayed put</span>'
    : s.stayed === false ? '<span class="warn">moved ' + s.moved + ' m</span>'
    : '<span class="mute">place not confirmed</span>';
}
function stateLabel(o) {
  return { clear: '<span class="ok">clear</span>', flagged: '<span class="bad">at a listed place</span>', due: '<span class="warn">due now</span>', missed: '<span class="bad">missed</span>' }[o.state];
}

function viewToday() {
  const today = S.sessions.filter(s => dayKey(s.start) === dayKey(Date.now()));
  const due = occurrences().filter(o => o.state === 'due');
  let h = HERO + coachCard() + activeQuestCard() + nextEventCard() + weekCard() + '<div class="card"><button class="go" data-tab="dash">My dashboard</button><p class="mute" style="margin:8px 0 0">Review everything you have entered and save a backup.</p></div>' + intentionCard() + portalCard();
  if (due.length) h += '<div class="card banner"><h2>Check in is due</h2><p class="mute">Scheduled for ' + fmtTime(due[0].t) + '. Open until ' + fmtTime(due[0].t + WINDOW) + '.</p><button class="go" data-act="checkin">Check in now</button></div>';
  if (S.active) h += '<div class="card banner"><h2>Quiet time is running</h2><button class="go" data-tab="quiet">Go to the timer</button></div>';
  h += '<div class="card"><h2>Quiet time today</h2>';
  if (!today.length) h += '<p class="mute">Not yet. Find your spot and start.</p>';
  else h += '<ul class="list">' + today.map(s => '<li><span>' + fmtTime(s.start) + ', ' + Math.round((s.end - s.start) / 60000) + ' min' + (s.done ? '' : ' (cut short)') + '</span><span>' + stayLabel(s) + ', ' + natureLabel(s) + '</span></li>').join('') + '</ul>';
  if (!S.active) h += '<p><button class="go" data-tab="quiet">Start quiet time</button></p>';
  h += '</div>';
  const last = S.sessions[S.sessions.length - 1];
  if (last && last.nature === 'no' && last.lat != null) h += '<div class="card"><p class="mute">The map did not show your last spot as a park or natural area. If it is your own nature spot, save it on the Places tab while you are standing there.</p></div>';
  return h;
}

function viewQuiet() {
  if (S.reflect && !S.active) return viewReflect();
  if (S.active) {
    const over = Date.now() >= S.active.start + S.active.mins * 60000;
    return '<div class="card"><h2>' + S.active.mins + ' minute quiet time</h2><svg class="ring" width="230" height="230" viewBox="0 0 230 230"><circle cx="115" cy="115" r="100" fill="none" stroke="var(--line)" stroke-width="10"/><circle id="arc" cx="115" cy="115" r="100" fill="none" stroke="var(--ok)" stroke-width="10" stroke-linecap="round" stroke-dasharray="' + RING + '" stroke-dashoffset="' + RING + '" transform="rotate(-90 115 115)"/><text id="timer" x="115" y="132" text-anchor="middle" font-size="50" font-weight="300" fill="currentColor">0:00</text></svg>' +
      '<p class="mute">' + (S.active.pos ? 'Start location saved.' : 'No start location.') + ' Stay where you are. You can lock the phone.</p>' +
      '<button class="go" data-act="finish">' + (over ? 'Finish' : 'Finish early') + '</button>' +
      '<p><button data-act="cancel">Cancel without logging</button></p></div>';
  }
  return '<div class="card"><h2>Start quiet time</h2><p class="mute">Your location is read at the start and at the end to confirm you stayed in one place.</p>' +
    '<div class="row">' + [5, 10, 20, 30].map(m => '<button data-act="start" data-mins="' + m + '">' + m + ' min</button>').join('') + '</div></div>';
}

function viewCheckin() {
  const occ = occurrences();
  let h = '<div class="card"><h2>Check in</h2><p class="mute">Reads where you are and compares it with your list on this phone. Only clear or not clear is kept.</p><button class="go" data-act="checkin">Check in now</button></div>';
  h += '<div class="card"><h2>Scheduled, last 7 days</h2>';
  h += occ.length ? '<ul class="list">' + occ.map(o => '<li><span>' + fmtDay(o.t) + ', ' + fmtTime(o.t) + '</span>' + stateLabel(o) + '</li>').join('') + '</ul>'
    : '<p class="mute">Nothing scheduled yet. Add check in times on the Places tab.</p>';
  return h + '</div>';
}

function viewPlaces() {
  const del = (list, x) => '<button class="small" data-act="remove" data-list="' + list + '" data-id="' + x.id + '">Remove</button>';
  let h = '<div class="card"><h2>Places to stay away from</h2><p class="mute">Kept only on this phone. Never sent to your coach.</p>';
  h += S.avoid.length ? '<ul class="list">' + S.avoid.map(p => '<li><span>' + esc(p.name) + ' <span class="mute">(' + p.radius + ' m)</span></span>' + del('avoid', p) + '</li>').join('') + '</ul>' : '';
  h += '<p><input type="text" id="avoid-name" placeholder="Name, for your eyes only" maxlength="40"></p><div class="row"><select id="avoid-radius"><option value="100">Within 100 m</option><option value="200" selected>Within 200 m</option><option value="400">Within 400 m</option></select><button data-act="add-avoid">Add where I am now</button></div></div>';

  h += '<div class="card"><h2>My nature spots</h2><p class="mute">Spots the map may not know, like your own woods. These count with no signal.</p>';
  h += S.nature.length ? '<ul class="list">' + S.nature.map(p => '<li><span>' + esc(p.name) + '</span>' + del('nature', p) + '</li>').join('') + '</ul>' : '';
  h += '<div class="row"><input type="text" id="nature-name" placeholder="Name" maxlength="40"><button data-act="add-nature">Add where I am now</button></div></div>';

  h += '<div class="card"><h2>Check in times</h2><p class="mute">Set these for your risky hours.</p>';
  h += S.schedule.length ? '<ul class="list">' + S.schedule.map(s => '<li><span>' + s.days.slice().sort().map(d => DAYS[d]).join(' ') + ' at ' + s.time + '</span>' + del('schedule', s) + '</li>').join('') + '</ul>' : '';
  h += '<div class="days">' + DAYS.map((d, i) => '<label><input type="checkbox" value="' + i + '"><span>' + d + '</span></label>').join('') + '</div>';
  h += '<div class="row"><input type="time" id="sc-time" value="21:00"><button data-act="add-schedule">Add time</button></div>';
  h += '<p><button data-act="calendar">Add reminders to my calendar</button></p><p class="mute">The calendar alert is what reminds you when the app is closed.</p></div>';
  return h;
}

function viewCoach() {
  return eventsSection() + videosSection() + '<div class="card"><h2>Summary for your coach</h2><pre>' + esc(summary()) + '</pre><p><button class="go" data-act="share">Send to my coach</button></p><p class="mute">Counts only. No locations and no place names leave this phone.</p></div>';
}

function render() {
  refreshQuests();
  const views = { dash: viewDash, quests: viewQuests, today: viewToday, quiet: viewQuiet, checkin: viewCheckin, places: viewPlaces, coach: viewCoach };
  $('#view').innerHTML = views[tab]();
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#net').textContent = navigator.onLine ? '' : 'offline';
  tick();
}

document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.tab) { tab = b.dataset.tab; return render(); }
  const act = b.dataset.act;
  if (act === 'start') startQuiet(Number(b.dataset.mins));
  else if (act === 'finish') finishQuiet();
  else if (act === 'cancel') cancelQuiet();
  else if (act === 'checkin') checkIn();
  else if (act === 'add-avoid') addPlace('avoid');
  else if (act === 'add-nature') addPlace('nature');
  else if (act === 'add-schedule') addSchedule();
  else if (act === 'remove') removeItem(b.dataset.list, b.dataset.id);
  else if (act === 'calendar') calendarFile();
  else if (act === 'share') shareSummary();
  else if (act === 'speak') speak();
  else if (act === 'mood') { tempMood = Number(b.dataset.mood); document.querySelectorAll('.moods button').forEach(x => x.classList.toggle('on', x === b)); }
  else if (act === 'save-reflect') saveReflect(false);
  else if (act === 'skip-reflect') saveReflect(true);
  else if (act === 'save-intention') saveIntention();
  else if (act === 'quest-start') { S.quests[b.dataset.id] = { start: Date.now(), done: {}, completedAt: null }; save(); render(); }
  else if (act === 'quest-quit') { delete S.quests[b.dataset.id]; save(); render(); }
  else if (act === 'quest-step') { const q = S.quests[b.dataset.id]; if (q) { q.done[b.dataset.step] = true; save(); render(); } }
  else if (act === 'add-portal') addPortal();
  else if (act === 'backup') backupFile();
  else if (act === 'csv') csvFile();
  else if (act === 'restore') $('#restore-file').click();
  else if (act === 'remove-portal') removeItem('portals', b.dataset.id);
  else if (act === 'rsvp') { S.rsvp[b.dataset.id] = !S.rsvp[b.dataset.id]; save(); render(); }
  else if (act === 'event-here') eventHere(b.dataset.id);
  else if (act === 'event-cal') eventCalendar(b.dataset.id);
});

document.addEventListener('change', e => {
  if (e.target.id !== 'restore-file' || !e.target.files[0]) return;
  const r = new FileReader();
  r.onload = () => { if (confirm('Replace everything on this phone with the backup file?')) say(applyBackup(r.result) ? 'Backup restored.' : 'That file is not a Squire backup.'); render(); };
  r.readAsText(e.target.files[0]);
});

window.addEventListener('online', () => { render(); resolveNature(); });
window.addEventListener('offline', render);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); resolveNature(); } });
setInterval(tick, 500);

if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

render();
resolveNature();
fetchCoach();
