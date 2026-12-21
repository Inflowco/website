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

function occurrences(n = 7) {
  const now = Date.now(), out = [];
  for (const sc of S.schedule) {
    const [h, m] = sc.time.split(':').map(Number);
    for (let d = 0; d < n; d++) {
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
    // The check in location itself is not stored. A hit keeps only which listed place it was, on this phone, for the hot spot view.
    S.checkins.push(hit ? { t: Date.now(), ok: false, place: hit.id } : { t: Date.now(), ok: true });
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

// Growth banner: the tree grows with completed quiet times and the sky follows the clock.
const STAGES = [[0, 'Seed'], [1, 'Sprout'], [3, 'Seedling'], [7, 'Sapling'], [15, 'Young tree'], [30, 'Standing tree']];

function growthTree(st, x, by) {
  const trunk = '#6b4a2f', g1 = '#2f7a4a', g2 = '#3f8f5a', g3 = '#56a86f';
  if (st === 0) return '<ellipse cx="' + x + '" cy="' + by + '" rx="13" ry="4" fill="#5a4630"/><ellipse cx="' + x + '" cy="' + (by - 3) + '" rx="3.5" ry="2.5" fill="#c9a36a"/>';
  if (st === 1) return '<ellipse cx="' + x + '" cy="' + by + '" rx="13" ry="4" fill="#5a4630"/><path d="M' + x + ' ' + by + 'v-13" stroke="' + g2 + '" stroke-width="2.5" stroke-linecap="round"/>' +
    '<ellipse cx="' + (x - 5) + '" cy="' + (by - 14) + '" rx="6" ry="3" fill="' + g3 + '" transform="rotate(-28 ' + (x - 5) + ' ' + (by - 14) + ')"/><ellipse cx="' + (x + 5) + '" cy="' + (by - 15) + '" rx="6" ry="3" fill="' + g2 + '" transform="rotate(28 ' + (x + 5) + ' ' + (by - 15) + ')"/>';
  const h = [0, 0, 24, 40, 56, 70][st], r = [0, 0, 10, 17, 24, 31][st], w = [0, 0, 2, 3.5, 5, 7][st], cy = by - h;
  let t = '<path d="M' + (x - w) + ' ' + by + 'L' + (x - w * 0.45) + ' ' + (cy + r * 0.3) + 'H' + (x + w * 0.45) + 'L' + (x + w) + ' ' + by + 'Z" fill="' + trunk + '"/>';
  if (st >= 4) t += '<path d="M' + x + ' ' + (by - h * 0.45) + 'l' + (-r * 0.55) + ' ' + (-r * 0.5) + 'M' + x + ' ' + (by - h * 0.55) + 'l' + (r * 0.5) + ' ' + (-r * 0.45) + '" stroke="' + trunk + '" stroke-width="' + (w * 0.5) + '" stroke-linecap="round" fill="none"/>';
  const c = (dx, dy, k, col) => '<circle cx="' + (x + dx * r).toFixed(1) + '" cy="' + (cy + dy * r).toFixed(1) + '" r="' + (k * r).toFixed(1) + '" fill="' + col + '"/>';
  return t + c(-0.72, 0.28, 0.72, g1) + c(0.74, 0.24, 0.76, g1) + c(0, 0, 1, g2) + c(-0.42, -0.45, 0.66, g3) + c(0.4, -0.52, 0.6, g2) + c(0.05, -0.2, 0.55, g3);
}

function heroBanner(count, hour) {
  if (count == null) count = S.sessions.filter(s => s.done).length;
  if (hour == null) hour = new Date().getHours();
  let st = 0; STAGES.forEach((x, i) => { if (count >= x[0]) st = i; });
  const next = STAGES[st + 1];
  const mode = hour >= 5 && hour < 9 ? 'dawn' : hour >= 9 && hour < 17 ? 'day' : hour >= 17 && hour < 21 ? 'dusk' : 'night';
  const sky = { dawn: ['#f3a56b', '#fbe3b8'], day: ['#6fb3e0', '#dff1f8'], dusk: ['#3d3a6b', '#f29a63'], night: ['#0b1530', '#2a4470'] }[mode];
  const sun = { dawn: [262, 96, 20, '#fff1c4'], day: [286, 38, 17, '#fff3b0'], dusk: [92, 98, 20, '#ffd9a0'], night: [290, 36, 12, '#f2f0e4'] }[mode];
  const shade = { dawn: ['#7a4a2a', 0.12], day: ['#000000', 0], dusk: ['#3d2a55', 0.3], night: ['#0b1530', 0.55] }[mode];
  let g = '<defs><linearGradient id="hsky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + sky[0] + '"/><stop offset="1" stop-color="' + sky[1] + '"/></linearGradient>' +
    '<linearGradient id="hlake" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + sky[1] + '"/><stop offset="1" stop-color="' + sky[0] + '"/></linearGradient><linearGradient id="hshade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="' + shade[0] + '" stop-opacity="0"/><stop offset="0.55" stop-color="' + shade[0] + '" stop-opacity="' + shade[1] + '"/><stop offset="1" stop-color="' + shade[0] + '" stop-opacity="' + shade[1] + '"/></linearGradient><clipPath id="hclip"><rect width="360" height="170" rx="14"/></clipPath></defs><g clip-path="url(#hclip)">' +
    '<rect width="360" height="112" fill="url(#hsky)"/>';
  if (mode === 'night') g += [[30, 20], [70, 44], [112, 16], [150, 38], [188, 22], [226, 50], [250, 14], [330, 60], [52, 66], [204, 70]].map(p => '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="1.1" fill="#fff" opacity="0.85"/>').join('');
  g += '<circle cx="' + sun[0] + '" cy="' + sun[1] + '" r="' + (sun[2] * 1.9) + '" fill="' + sun[3] + '" opacity="0.22"/><circle cx="' + sun[0] + '" cy="' + sun[1] + '" r="' + sun[2] + '" fill="' + sun[3] + '"/>';
  if (mode === 'night') g += '<circle cx="' + (sun[0] + 5) + '" cy="' + (sun[1] - 3) + '" r="' + (sun[2] - 1) + '" fill="' + sky[0] + '"/>';
  g += '<path d="M0 104L34 76L62 92L108 54L150 90L196 64L238 94L292 70L330 90L360 80V114H0Z" fill="#8aa3ad"/><path d="M108 54l10 12-9-2-7 6zM196 64l9 10-8-2-6 5z" fill="#fff" opacity="0.55"/>' +
    '<path d="M0 110Q58 86 128 104T262 100T360 106V118H0Z" fill="#5f9370"/>' +
    [[22, 104], [40, 100], [150, 104], [168, 102], [316, 102], [334, 104]].map(p => '<path d="M' + p[0] + ' ' + p[1] + 'l6-17 6 17z" fill="#2f5f44"/>').join('') +
    '<rect y="114" width="360" height="40" fill="url(#hlake)"/>' +
    '<path d="M' + (sun[0] - 16) + ' 119h32M' + (sun[0] - 11) + ' 124h22M' + (sun[0] - 14) + ' 129h28M' + (sun[0] - 7) + ' 134h14" stroke="' + sun[3] + '" stroke-width="2" stroke-linecap="round" opacity="0.75"/>' +
    '<path d="M20 123h26M120 128h34M200 121h22M300 131h30M64 134h20" stroke="#fff" stroke-width="1" stroke-linecap="round" opacity="0.4"/>' +
    '<path d="M0 140Q86 124 186 136T360 130V170H0Z" fill="#2f6a48"/><path d="M0 152Q110 138 220 150T360 146V170H0Z" fill="#245639"/>' +
    growthTree(st, 292, 142);
  if (shade[1]) g += '<rect y="40" width="360" height="130" fill="url(#hshade)"/>';
  g += '<text x="16" y="150" font-size="16" font-weight="700" fill="#fff" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">' + STAGES[st][1] + '</text>' +
    '<text x="16" y="164" font-size="11" fill="#fff" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">' + count + ' quiet time' + (count === 1 ? '' : 's') + (next ? '. ' + next[1] + ' at ' + next[0] + '.' : '. Fully grown.') + '</text></g>';
  return '<div class="hero"><svg viewBox="0 0 360 170" role="img" aria-label="Your growth: ' + STAGES[st][1] + ', ' + count + ' quiet times">' + g + '</svg></div>';
}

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

/* ---------- dashboard charts, timeline switch and hot spots ---------- */

let dashRange = 30;
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [0, 'All']];
const SERIES = 'var(--series)', TROUBLE = 'var(--warn)';
const startOfDay = t => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const nice = v => { v = Math.max(v, 1); const p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p; return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p; };
const shortLabel = l => String(l).replace('Week of ', '');
const DAYPARTS = ['Morning', 'Afternoon', 'Evening', 'Night'];
const daypart = t => { const h = new Date(t).getHours(); return h >= 5 && h < 12 ? 0 : h >= 12 && h < 17 ? 1 : h >= 17 && h < 22 ? 2 : 3; };

function rangeBounds() {
  const now = Date.now();
  if (dashRange) { const from = startOfDay(addDays(now, -(dashRange - 1))); return { from, to: now + 1, prev: { from: addDays(from, -dashRange), to: from } }; }
  const first = Math.min(now, ...S.sessions.map(s => s.start), ...S.checkins.map(c => c.t));
  return { from: startOfDay(first), to: now + 1, prev: null };
}

function metrics(from, to) {
  const all = S.sessions.filter(s => s.start >= from && s.start < to), ses = all.filter(s => s.done), rated = ses.filter(s => s.mood);
  const cks = S.checkins.filter(c => c.t >= from && c.t < to), flagged = cks.filter(c => !c.ok);
  const missed = occurrences(400).filter(o => o.state === 'missed' && o.t >= from && o.t < to);
  return {
    minutes: Math.round(all.reduce((a, x) => a + (x.end - x.start) / 60000, 0)), count: ses.length, nature: ses.filter(x => x.nature === 'yes').length,
    mood: rated.length ? rated.reduce((a, x) => a + x.mood, 0) / rated.length : null, clear: cks.filter(c => c.ok).length,
    trouble: flagged.length + missed.length, troubleTimes: flagged.map(c => c.t).concat(missed.map(o => o.t)), flagged
  };
}

function buckets(from, to) {
  const span = Math.round((startOfDay(to) - from) / DAY) + 1, out = [];
  const md = t => { const d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate(); };
  if (span <= 31) for (let t = from; t < to; t = addDays(t, 1)) out.push({ t0: t, t1: addDays(t, 1), label: md(t) });
  else if (span <= 120) for (let t = from; t < to; t = addDays(t, 7)) out.push({ t0: t, t1: addDays(t, 7), label: 'Week of ' + md(t) });
  else {
    const d = new Date(from); d.setDate(1); let t = d.getTime();
    while (t < to) { const n = new Date(t); n.setMonth(n.getMonth() + 1); out.push({ t0: t, t1: n.getTime(), label: new Date(t).toLocaleDateString([], { month: 'short', year: '2-digit' }) }); t = n.getTime(); }
  }
  return out.slice(-36);
}

function barChart(vals, labels, unit, color, aria) {
  const W = 320, H = 150, L = 30, R = 6, T = 12, B = 22, pw = W - L - R, ph = H - T - B, n = vals.length || 1;
  const max = nice(Math.max(...vals, 1)), slot = pw / n, bw = Math.max(2, Math.min(26, slot - 2)), y0 = T + ph, f = x => x.toFixed(1);
  let g = '';
  vals.forEach((v, i) => {
    const x = L + i * slot + (slot - bw) / 2, h = v / max * ph, y = y0 - h, r = Math.min(4, bw / 2, h);
    const tip = esc(labels[i] + ': ' + v + ' ' + unit);
    g += '<g data-tip="' + tip + '"><title>' + tip + '</title><rect x="' + f(L + i * slot) + '" y="' + T + '" width="' + f(slot) + '" height="' + ph + '" fill="transparent"/>' +
      (v > 0 ? '<path d="M' + f(x) + ',' + y0 + 'V' + f(y + r) + 'Q' + f(x) + ',' + f(y) + ' ' + f(x + r) + ',' + f(y) + 'H' + f(x + bw - r) + 'Q' + f(x + bw) + ',' + f(y) + ' ' + f(x + bw) + ',' + f(y + r) + 'V' + y0 + 'Z" fill="' + color + '"/>' : '') + '</g>';
  });
  const ticks = n <= 8 ? vals.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1];
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(aria) + '">' +
    '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + T + '" y2="' + T + '" stroke="var(--line)" stroke-dasharray="2 3"/><line x1="' + L + '" x2="' + (W - R) + '" y1="' + y0 + '" y2="' + y0 + '" stroke="var(--line)"/>' +
    '<text x="' + (L - 5) + '" y="' + (T + 4) + '" text-anchor="end">' + max + '</text><text x="' + (L - 5) + '" y="' + (y0 + 3) + '" text-anchor="end">0</text>' + g +
    ticks.map((i, k) => '<text x="' + f(L + i * slot + slot / 2) + '" y="' + (H - 6) + '" text-anchor="' + (n <= 8 || k === 1 ? 'middle' : k === 0 ? 'start' : 'end') + '">' + esc(shortLabel(labels[i])) + '</text>').join('') + '</svg>';
}

function moodChart(vals, labels) {
  const W = 320, H = 140, L = 44, R = 10, T = 12, B = 22, pw = W - L - R, ph = H - T - B, n = vals.length || 1, f = x => x.toFixed(1);
  const X = i => L + (n === 1 ? pw / 2 : i * pw / (n - 1)), Y = v => T + (5 - v) / 4 * ph;
  let grid = '', line = '', dots = '', seg = [];
  [[5, 'Great'], [3, 'Okay'], [1, 'Rough']].forEach(([v, name]) => { grid += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + f(Y(v)) + '" y2="' + f(Y(v)) + '" stroke="var(--line)"' + (v === 1 ? '' : ' stroke-dasharray="2 3"') + '/><text x="' + (L - 6) + '" y="' + f(Y(v) + 3) + '" text-anchor="end">' + name + '</text>'; });
  const flush = () => { if (seg.length > 1) line += '<polyline points="' + seg.join(' ') + '" fill="none" stroke="' + SERIES + '" stroke-width="2" stroke-linejoin="round"/>'; seg = []; };
  vals.forEach((v, i) => {
    if (v == null) return flush();
    seg.push(f(X(i)) + ',' + f(Y(v)));
    const tip = esc(labels[i] + ': felt ' + v.toFixed(1) + ' of 5');
    dots += '<g data-tip="' + tip + '"><title>' + tip + '</title><circle cx="' + f(X(i)) + '" cy="' + f(Y(v)) + '" r="12" fill="transparent"/><circle cx="' + f(X(i)) + '" cy="' + f(Y(v)) + '" r="4" fill="' + SERIES + '" stroke="var(--card)" stroke-width="2"/></g>';
  });
  flush();
  const ticks = n <= 8 ? vals.map((_, i) => i) : [0, Math.floor((n - 1) / 2), n - 1];
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Feeling after quiet time over time">' + grid + line + dots +
    ticks.map((i, k) => '<text x="' + f(X(i)) + '" y="' + (H - 6) + '" text-anchor="' + (n === 1 || k === 1 || (n <= 8 && i > 0 && i < n - 1) ? 'middle' : i === 0 ? 'start' : 'end') + '">' + esc(shortLabel(labels[i])) + '</text>').join('') + '</svg>';
}

function placeHits(from, to) {
  return S.avoid.map(p => ({ p, hits: S.checkins.filter(c => !c.ok && c.place === p.id && c.t >= from && c.t < to).length }));
}

function hotSpotMap(from, to) {
  const hits = placeHits(from, to), ses = S.sessions.filter(x => x.lat != null && x.start >= from && x.start < to);
  const pts = hits.map(h => h.p).concat(S.nature, ses);
  if (!pts.length) return '<p class="mute">No locations saved yet.</p>';
  const W = 320, H = 230, lat0 = pts.reduce((a, p) => a + p.lat, 0) / pts.length, lon0 = pts.reduce((a, p) => a + p.lon, 0) / pts.length;
  const mx = p => (p.lon - lon0) * Math.cos(lat0 * Math.PI / 180) * 111320, my = p => (p.lat - lat0) * 110540;
  const ext = Math.max(300, ...pts.map(p => Math.max(Math.abs(mx(p)), Math.abs(my(p))) * 1.3));
  const k = (H / 2 - 16) / ext, X = p => W / 2 + mx(p) * k, Y = p => H / 2 - my(p) * k, f = x => x.toFixed(1);
  const barM = nice(ext / 2), barLabel = barM >= 1000 ? (barM / 1000) + ' km' : barM + ' m';
  let g = '<rect x="0" y="0" width="' + W + '" height="' + H + '" rx="10" fill="var(--bg)" stroke="var(--line)"/>';
  ses.forEach(p => { g += '<circle cx="' + f(X(p)) + '" cy="' + f(Y(p)) + '" r="3" fill="var(--mute)" opacity="0.6"/>'; });
  S.nature.forEach(p => { const tip = esc(p.name + ': nature spot'); g += '<g data-tip="' + tip + '"><title>' + tip + '</title><circle cx="' + f(X(p)) + '" cy="' + f(Y(p)) + '" r="6" fill="var(--ok)" stroke="var(--card)" stroke-width="2"/><text x="' + f(X(p) + 9) + '" y="' + f(Y(p) + 3) + '">' + esc(p.name) + '</text></g>'; });
  hits.forEach(({ p, hits: n }) => {
    const r = 9 + Math.min(n, 6) * 3, tip = esc(p.name + ': ' + n + ' check in' + (n === 1 ? '' : 's') + ' at this place');
    g += '<g data-tip="' + tip + '"><title>' + tip + '</title><circle cx="' + f(X(p)) + '" cy="' + f(Y(p)) + '" r="' + r + '" fill="var(--bad)" fill-opacity="0.2" stroke="var(--bad)" stroke-width="2"/><text x="' + f(X(p)) + '" y="' + f(Y(p) + 3) + '" text-anchor="middle" style="fill:var(--ink);font-weight:700">' + n + '</text><text x="' + f(X(p)) + '" y="' + f(Y(p) + r + 11) + '" text-anchor="middle" style="fill:var(--ink)">' + esc(p.name) + '</text></g>';
  });
  g += '<line x1="12" x2="' + f(12 + barM * k) + '" y1="' + (H - 12) + '" y2="' + (H - 12) + '" stroke="var(--mute)" stroke-width="2"/><text x="' + f(16 + barM * k) + '" y="' + (H - 9) + '">' + barLabel + '</text><text x="' + (W - 10) + '" y="16" text-anchor="end">North is up</text>';
  return '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Map of your saved places">' + g + '</svg>' +
    '<p class="mute" style="margin:8px 0 0">Red ring with a number: a place to stay away from and how many check ins happened there. Green: your nature spots. Gray dots: quiet times. No streets are drawn. This map never leaves your phone.</p>';
}

function hotSpotWarnings(m, prev, from, to) {
  const out = [];
  placeHits(from, to).filter(h => h.hits > 0).sort((a, b) => b.hits - a.hits).forEach(h => out.push(esc(h.p.name) + ': ' + h.hits + ' check in' + (h.hits === 1 ? '' : 's') + ' at this place'));
  if (m.trouble >= 2) {
    const byDay = [0, 0, 0, 0, 0, 0, 0], byPart = [0, 0, 0, 0];
    m.troubleTimes.forEach(t => { byDay[new Date(t).getDay()]++; byPart[daypart(t)]++; });
    const d = byDay.indexOf(Math.max(...byDay)), p = byPart.indexOf(Math.max(...byPart));
    out.push('Most trouble falls on ' + DAYS[d] + ' and in the ' + DAYPARTS[p].toLowerCase() + ' (' + byDay[d] + ' and ' + byPart[p] + ' of ' + m.trouble + ')');
  }
  if (prev && m.trouble > prev.trouble) out.push('Trouble is up: ' + m.trouble + ' this period against ' + prev.trouble + ' the period before');
  return out;
}

function dashTop() {
  const b = rangeBounds(), m = metrics(b.from, b.to), prev = b.prev ? metrics(b.prev.from, b.prev.to) : null;
  const label = RANGES.find(r => r[0] === dashRange)[1];
  let h = '<div class="card"><h2>My dashboard</h2><div class="seg">' + RANGES.map(r => '<button data-act="range" data-n="' + r[0] + '"' + (r[0] === dashRange ? ' class="on"' : '') + '>' + r[1] + '</button>').join('') + '</div></div>';

  const warn = hotSpotWarnings(m, prev, b.from, b.to);
  h += '<div class="card' + (warn.length ? ' banner' : '') + '"><h2>' + (warn.length ? '<span class="warn">&#9888;</span> Hot spot warnings' : 'Hot spot warnings') + '</h2>' +
    (warn.length ? '<ul class="list">' + warn.map(w => '<li>' + w + '</li>').join('') + '</ul>' : '<p class="mute">None in this period.</p>') + '</div>';

  const change = (cur, was, upIsGood, digits) => {
    if (!prev || cur == null || was == null) return '';
    const d = cur - was, txt = Math.abs(d).toFixed(digits || 0);
    if (Math.abs(d) < (digits ? 0.05 : 0.5)) return '<small class="mute">No change</small>';
    return '<small class="mute"><span class="' + ((d > 0) === upIsGood ? 'ok' : 'bad') + '">' + (d > 0 ? '&#9650;' : '&#9660;') + '</span> ' + (d > 0 ? 'Up ' : 'Down ') + txt + '</small>';
  };
  const tile = (n, name, ch) => '<div><b>' + n + '</b><span class="mute">' + name + '</span>' + ch + '</div>';
  h += '<div class="card"><h2>' + (dashRange ? 'Last ' + label : 'All time') + '</h2><div class="stats">' +
    tile(m.minutes, 'quiet minutes', change(m.minutes, prev && prev.minutes, true)) + tile(m.count, 'quiet times', change(m.count, prev && prev.count, true)) + tile(m.nature, 'in nature', change(m.nature, prev && prev.nature, true)) +
    '</div><div class="stats" style="margin-top:12px">' +
    tile(m.mood == null ? 'n/a' : m.mood.toFixed(1), 'feeling of 5', change(m.mood, prev && prev.mood, true, 1)) + tile(m.clear, 'clear check ins', change(m.clear, prev && prev.clear, true)) + tile(m.trouble, 'missed or flagged', change(m.trouble, prev && prev.trouble, false)) +
    '</div>' + (prev ? '<p class="mute" style="margin:10px 0 0">Up and down compare with the ' + label + ' before.</p>' : '') + '</div>';

  const bk = buckets(b.from, b.to), labels = bk.map(x => x.label);
  const inB = (t, x) => t >= x.t0 && t < x.t1;
  h += '<div class="card"><h2>Quiet minutes</h2>' + barChart(bk.map(x => Math.round(S.sessions.filter(s => inB(s.start, x)).reduce((a, s) => a + (s.end - s.start) / 60000, 0))), labels, 'min', SERIES, 'Quiet minutes over time') + '<p class="mute" style="margin:6px 0 0">Tap a bar for its number.</p></div>';
  const moods = bk.map(x => { const r = S.sessions.filter(s => s.mood && inB(s.start, x)); return r.length ? r.reduce((a, s) => a + s.mood, 0) / r.length : null; });
  h += '<div class="card"><h2>Feeling after quiet time</h2>' + (moods.some(v => v != null) ? moodChart(moods, labels) : '<p class="mute">No ratings in this period.</p>') + '</div>';

  const byDay = [0, 0, 0, 0, 0, 0, 0], byPart = [0, 0, 0, 0];
  m.troubleTimes.forEach(t => { byDay[new Date(t).getDay()]++; byPart[daypart(t)]++; });
  h += '<div class="card"><h2>When trouble happens</h2>' + (m.trouble ? '<p class="mute">Missed and flagged check ins by day of the week</p>' + barChart(byDay, DAYS, 'missed or flagged', TROUBLE, 'Missed and flagged check ins by day of the week') +
    '<p class="mute">By time of day</p>' + barChart(byPart, DAYPARTS, 'missed or flagged', TROUBLE, 'Missed and flagged check ins by time of day') : '<p class="mute">No missed or flagged check ins in this period.</p>') + '</div>';

  h += '<div class="card"><h2>Hot spot map</h2>' + hotSpotMap(b.from, b.to) + '</div>';
  return h;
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
  h = dashTop() + h.replace('<h2>My dashboard</h2>', '<h2>All time</h2>');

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
  let h = heroBanner() + coachCard() + activeQuestCard() + nextEventCard() + weekCard() + '<div class="card"><button class="go" data-tab="dash">My dashboard</button><p class="mute" style="margin:8px 0 0">Review everything you have entered and save a backup.</p></div>' + intentionCard() + portalCard();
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
  const tipEl = e.target.closest('[data-tip]');
  if (tipEl) return say(tipEl.dataset.tip);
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
  else if (act === 'range') { dashRange = Number(b.dataset.n); render(); }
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

// A link ending in #dash, #quests and so on opens straight to that tab.
const startTab = (location.hash || '').slice(1);
if (['today', 'quests', 'quiet', 'checkin', 'places', 'coach', 'dash'].includes(startTab)) tab = startTab;

render();
resolveNature();
fetchCoach();
