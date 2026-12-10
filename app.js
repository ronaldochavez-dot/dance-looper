/* Audio and video looper — Google Drive edition.
   Storage: videos live in Google Drive (scope drive.file). Markers and saved loops are stored
   on the video file itself in appProperties, as chunked JSON. Downloaded videos are kept in
   the Cache API so reopening a video doesn't download it again. */
'use strict';
(() => {
const CFG = window.LOOPER_CONFIG || {};
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE = 'https://www.googleapis.com/drive/v3/';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const APP = CFG.appName || 'Audio and video looper';
const FOLDER_NAME = CFG.folderName || 'Audio and Video Looper';
const FIELDS = 'id,name,mimeType,size,md5Checksum,headRevisionId,thumbnailLink,videoMediaMetadata(durationMillis),appProperties,createdTime,modifiedTime,ownedByMe,owners(displayName),sharingUser(displayName),capabilities(canEdit,canShare,canTrash)';
const set_ = v => v && !/YOUR_/.test(String(v));
const CONFIGURED = set_(CFG.clientId) && set_(CFG.apiKey) && set_(CFG.projectNumber);

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1); };
const mmss = t => { t = Math.round(t || 0); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
const mb = b => (b / 1048576 >= 100 ? Math.round(b / 1048576) : (b / 1048576).toFixed(1)) + ' MB';
const clone = o => JSON.parse(JSON.stringify(o));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = x => Math.round(x * 100) / 100;
const SPEEDS = [0.25, 0.4, 0.5, 0.6, 0.75, 0.8, 1, 1.25];
const ls = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};
const V = $('#vid'), B = document.body;

let files = {};            // id -> normalized file record
let libLive = false;       // true once the library came from Drive this session
let cur = null, loop = null, looping = true, speed = 1, locked = false, zoom = 1, sel = -1, reps = 0;
let tok = null, tokExp = 0, tc = null, me = ls.get('dl:me'), afterAuth = [];
let uploading = false;

/* ---------- toast + dialogs ---------- */
let toastT;
function toast(m) { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => t.hidden = true, 5000); }
function ask({ title, body = '', input = null, ok = 'OK', options = null }) {
  return new Promise(res => {
    $('#dT').textContent = title; $('#dP').textContent = body; $('#dP').hidden = !body;
    const I = $('#dI'); I.hidden = input === null; I.value = input || '';
    $('#dOk').textContent = ok; $('#dOk').hidden = !!options;
    const O = $('#dOpts'); O.hidden = !options;
    O.innerHTML = (options || []).map((o, i) => `<button type="button" data-o="${i}" class="${o.bad ? 'bad' : ''}">${esc(o.label)}</button>`).join('');
    $('#dlg').hidden = false;
    if (input !== null) setTimeout(() => I.focus(), 30);
    const done = v => { $('#dlg').hidden = true; $('#dform').onsubmit = null; $('#dNo').onclick = null; O.onclick = null; res(v); };
    $('#dform').onsubmit = e => { e.preventDefault(); done(input === null ? true : I.value.trim()); };
    $('#dNo').onclick = () => done(false);
    O.onclick = e => { const b = e.target.closest('[data-o]'); if (b) done(options[+b.dataset.o].v); };
  });
}
const setStatus = m => $('#status').textContent = m;
const prog = p => { $('#prog').hidden = p == null; if (p != null) $('#progBar').style.width = Math.round(p * 100) + '%'; };
const errMsg = e => e?.needAuth ? 'Your Google sign-in expired.' : (e?.message || 'Something went wrong.');

/* ---------- Google sign-in (Google Identity Services, token model) ---------- */
class NeedAuth extends Error { constructor() { super('Sign in to Google again.'); this.needAuth = true; } }
const hasTok = () => !!tok && Date.now() < tokExp - 60000;
try { const s = JSON.parse(sessionStorage.getItem('dl:tok')); if (s && s.tokExp > Date.now() + 60000) { tok = s.tok; tokExp = s.tokExp; } } catch (e) {}
const forgetTok = () => { tok = null; tokExp = 0; try { sessionStorage.removeItem('dl:tok'); } catch (e) {} };

function waitFor(test, ms = 20000) {
  return new Promise((res, rej) => { const t0 = Date.now(); (function poll() { const v = test(); if (v) return res(v); if (Date.now() - t0 > ms) return rej(new Error('timeout')); setTimeout(poll, 100); })(); });
}
function initAuth() {
  waitFor(() => window.google?.accounts?.oauth2).then(() => {
    tc = google.accounts.oauth2.initTokenClient({
      client_id: CFG.clientId, scope: SCOPE, callback: onToken,
      error_callback: e => {
        afterAuth = [];
        if (e?.type === 'popup_failed_to_open') toast('Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.');
      },
    });
    $('#bSignIn').disabled = false;
  }).catch(() => setStatus('Couldn\'t load Google sign-in. Check your connection, or turn off content blockers for this page.'));
}
function signIn(then) {
  if (!tc) { toast('Google sign-in is still loading. Try again in a moment.'); return; }
  if (then) afterAuth.push(then);
  tc.requestAccessToken(me?.email ? { prompt: '', login_hint: me.email } : { prompt: 'select_account' });
}
const withAuth = fn => hasTok() ? fn() : signIn(fn);
function onToken(r) {
  if (r.error) { afterAuth = []; toast('Google sign-in didn\'t finish: ' + r.error); return; }
  if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPE)) {
    afterAuth = [];
    toast(APP + ' needs access to the Drive files you use with it. Sign in again and leave the Drive box ticked.');
    return;
  }
  tok = r.access_token; tokExp = Date.now() + (+r.expires_in || 3599) * 1000;
  try { sessionStorage.setItem('dl:tok', JSON.stringify({ tok, tokExp })); } catch (e) {}
  authed();
}
let expT;
async function authed() {
  $('#reauth').hidden = true;
  clearTimeout(expT); expT = setTimeout(updateHeader, Math.max(0, tokExp - 60000 - Date.now()));
  const q = afterAuth; afterAuth = [];
  if (!me) {
    try { const a = await api('about', { query: { fields: 'user(displayName,emailAddress)' } }); me = { name: a.user.displayName, email: a.user.emailAddress }; ls.set('dl:me', me); } catch (e) {}
  }
  updateHeader();
  q.forEach(f => { try { f(); } catch (e) {} });
  flushAll();
  refreshLib().catch(e => setStatus('Couldn\'t load your videos. ' + errMsg(e)));
  if (cur) { refreshCur(); if (!$('#load').hidden && $('#loadBtn').dataset.act === 'signin') loadVideo(cur.f); }
  route();
}
function needAuth(msg) { $('#reauthMsg').textContent = msg; $('#reauth').hidden = false; }
$('#reauthBtn').onclick = () => signIn();
$('#bSignIn').onclick = () => signIn();
$('#bOut').onclick = async () => {
  if (!await ask({ title: 'Sign out?', body: 'Videos downloaded to this device stay here until you remove them.', ok: 'Sign out' })) return;
  forgetTok(); me = null; ls.del('dl:me'); ls.del('dl:lib'); ls.del('dl:dirty'); files = {}; libLive = false;
  if (cur) location.hash = '';
  updateHeader(); renderLib(); setStatus('Signed out.');
};
function updateHeader() {
  const inn = hasTok();
  $('#actsIn').hidden = !inn || !CONFIGURED; $('#actsOut').hidden = inn || !CONFIGURED;
  $('#signInLbl').textContent = me ? 'Continue as ' + (me.name || me.email) : 'Sign in with Google';
  $('#acct').hidden = !me; $('#who').textContent = me ? 'Signed in as ' + (me.email || me.name) : '';
}

/* ---------- Drive REST helper ---------- */
async function api(path, { method = 'GET', query, body, headers = {}, raw = false, signal } = {}) {
  for (let attempt = 0; ; attempt++) {
    if (!hasTok()) throw new NeedAuth();
    const u = new URL(path.startsWith('https:') ? path : DRIVE + path);
    if (query) for (const [k, v] of Object.entries(query)) if (v != null && v !== '') u.searchParams.set(k, v);
    const h = { Authorization: 'Bearer ' + tok, ...headers };
    let b;
    if (body !== undefined) { h['Content-Type'] = 'application/json; charset=UTF-8'; b = JSON.stringify(body); }
    const r = await fetch(u, { method, headers: h, body: b, signal });
    if (r.status === 401) { forgetTok(); updateHeader(); throw new NeedAuth(); }
    if ((r.status === 429 || r.status >= 500) && attempt < 3) { await sleep(800 * 2 ** attempt); continue; }
    if (!r.ok) {
      let d = null; try { d = (await r.json()).error; } catch (e) {}
      const e = new Error(d?.message || 'Google Drive answered ' + r.status + '.');
      e.status = r.status; e.reason = d?.errors?.[0]?.reason || ''; throw e;
    }
    return raw ? r : (r.status === 204 ? null : r.json());
  }
}

/* ---------- markers + loops <-> appProperties ----------
   Drive allows 30 private properties per app per file, 124 bytes each (key + value).
   The JSON is made pure ASCII (non-ASCII escaped as \uXXXX) and cut into 120-char chunks d0..dN,
   with dn = number of chunks and dur = duration in seconds. */
const CH = 120, MAXCH = 26;
function decodeProps(p = {}) {
  const n = +p.dn || 0; let s = '';
  for (let i = 0; i < n; i++) { if (p['d' + i] == null) return { m: [], l: [] }; s += p['d' + i]; }
  if (!s) return { m: [], l: [] };
  try {
    const j = JSON.parse(s);
    return {
      m: (j.m || []).map(Number).filter(Number.isFinite).sort((a, b) => a - b),
      l: (j.l || []).map(x => ({ n: String(x[0] ?? 'Loop'), s: +x[1] || 0, e: +x[2] || 0, r: +x[3] || 1 })),
    };
  } catch (e) { return { m: [], l: [] }; }
}
function encodeProps(d, oldKeys = []) {
  const s = JSON.stringify({ m: d.markers.map(r2), l: d.loops.map(l => [l.n, r2(l.s), r2(l.e), l.r || 1]) })
    .replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const n = Math.ceil(s.length / CH);
  if (n > MAXCH) return null;
  const p = { dn: String(n) };
  for (let i = 0; i < n; i++) p['d' + i] = s.slice(i * CH, (i + 1) * CH);
  oldKeys.forEach(k => { const m = /^d(\d+)$/.exec(k); if (m && +m[1] >= n) p[k] = null; });
  if (d.dur) p.dur = String(r2(d.dur));
  return p;
}
const fits = d => !!encodeProps(d);

const stripExt = n => String(n || 'Video').replace(/\.[a-z0-9]{2,4}$/i, '');
const extOf = n => (/\.[a-z0-9]{2,4}$/i.exec(n || '') || [''])[0];
function norm(f) {
  const p = f.appProperties || {}, d = decodeProps(p);
  return {
    id: f.id, name: f.name, title: stripExt(f.name), ext: extOf(f.name), mime: f.mimeType || '',
    size: +f.size || 0, h: f.md5Checksum || f.headRevisionId || String(f.size || ''),
    thumb: f.thumbnailLink || '', dur: (+f.videoMediaMetadata?.durationMillis || 0) / 1000 || +p.dur || 0,
    markers: d.m, loops: d.l, props: Object.keys(p),
    canEdit: !!f.capabilities?.canEdit, canShare: !!f.capabilities?.canShare, canTrash: !!f.capabilities?.canTrash,
    from: f.ownedByMe ? '' : (f.sharingUser?.displayName || f.owners?.[0]?.displayName || ''),
    at: Date.parse(f.createdTime || f.modifiedTime) || 0,
    audio: /^audio\//.test(f.mimeType || ''),
  };
}
// unsaved local edits (kept across reloads until they reach Drive)
const dirtyMap = () => ls.get('dl:dirty') || {};
const setDirty = m => ls.set('dl:dirty', m);
function overlay(f, d) { return d ? { ...f, title: d.title || f.title, markers: d.markers, loops: d.loops } : f; }
function persistLib() { ls.set('dl:lib', { who: me?.email || '', files: Object.values(files) }); }
{ const c = ls.get('dl:lib'); if (c && Array.isArray(c.files)) c.files.forEach(f => files[f.id] = f); }
async function getFile(id) {
  const f = norm(await api('files/' + encodeURIComponent(id), { query: { fields: FIELDS, supportsAllDrives: true } }));
  files[id] = overlay(f, dirtyMap()[id]); persistLib(); return files[id];
}
const hidden = () => ls.get('dl:hidden') || [];
const unhide = id => ls.set('dl:hidden', hidden().filter(x => x !== id));

/* ---------- library ---------- */
async function refreshLib() {
  const out = []; let pageToken;
  do {
    const r = await api('files', { query: {
      q: "(mimeType contains 'video/' or mimeType contains 'audio/') and trashed=false", fields: 'nextPageToken,files(' + FIELDS + ')',
      pageSize: 200, corpora: 'allDrives', includeItemsFromAllDrives: true, supportsAllDrives: true, pageToken } });
    out.push(...(r.files || [])); pageToken = r.nextPageToken;
  } while (pageToken);
  const dm = dirtyMap(), next = {};
  out.forEach(f => { const n = norm(f); next[n.id] = overlay(n, dm[n.id]); });
  if (cur && !next[cur.id] && files[cur.id]) next[cur.id] = files[cur.id];
  files = next; libLive = true; persistLib();
  if (!uploading) setStatus('');
  renderLib();
}
const cachedIds = new Set();
function card(f) {
  const th = ls.get('dl:th:' + f.id);
  const line = `${f.markers.length} marker${f.markers.length === 1 ? '' : 's'} · ${f.loops.length} saved loop${f.loops.length === 1 ? '' : 's'}`;
  return `<button class="card" data-id="${esc(f.id)}"><div class="thumb"${th ? ` style="background-image:url('${th}')"` : ''}>`
    + (f.audio && !th ? '<svg class="i ico"><use href="#i-note"/></svg>' : '')
    + (f.thumb && libLive && !f.audio ? `<img src="${esc(f.thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : '')
    + (f.dur ? `<span class="dur">${mmss(f.dur)}</span>` : '') + (cachedIds.has(f.id) ? '<span class="off">On device</span>' : '')
    + `</div><div class="meta"><b>${esc(f.title || 'Untitled')}</b><span>${esc(line)}</span>${f.from ? `<span>From ${esc(f.from)}</span>` : ''}</div></button>`;
}
function renderLib() {
  const g = $('#grid'), note = $('#libNote');
  const opened = ls.get('dl:opened') || {}, hid = new Set(hidden());
  const list = Object.values(files).filter(f => !hid.has(f.id)).sort((a, b) => (opened[b.id] || b.at) - (opened[a.id] || a.at));
  note.hidden = true;
  if (!CONFIGURED) { g.innerHTML = '<div class="empty"><b>Setup needed.</b> Put your Google client ID, API key and project number in <code>config.js</code>, then reload.</div>'; return; }
  if (!list.length) {
    g.innerHTML = !hasTok() ? '<div class="empty">Sign in with Google to see your videos.</div>'
      : !libLive ? '<div class="empty">Loading your videos…</div>'
      : '<div class="empty">No videos yet. Tap <b>Add from Drive</b> to pick videos or songs you already have, or <b>Upload</b> from this device. This app only sees files you add here or open from a shared link.</div>';
    return;
  }
  if (!libLive) { note.hidden = false; note.textContent = 'Showing your library from last time. Files marked “On device” play without signing in.'; }
  g.innerHTML = list.map(card).join('');
}
$('#grid').addEventListener('click', e => { const c = e.target.closest('.card'); if (c) location.hash = 'v=' + c.dataset.id; });

/* ---------- Add from Drive (Google Picker) ---------- */
const MEDIA_TYPES = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v', 'video/x-matroska', 'video/x-msvideo', 'video/3gpp', 'video/mpeg',
  'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac', 'audio/x-aac', 'audio/wav', 'audio/x-wav', 'audio/vnd.wave',
  'audio/ogg', 'audio/opus', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/aiff', 'audio/x-aiff', 'audio/3gpp'].join(',');
let pickerP = null;
const loadPicker = () => pickerP || (pickerP = waitFor(() => window.gapi).then(() => new Promise((res, rej) =>
  gapi.load('picker', { callback: res, onerror: rej, timeout: 15000, ontimeout: rej }))).catch(e => { pickerP = null; throw e; }));
async function pick(fileId) {
  await loadPicker();
  if (!hasTok()) throw new NeedAuth();
  const P = google.picker;
  const b = new P.PickerBuilder().setOAuthToken(tok).setDeveloperKey(CFG.apiKey).setAppId(String(CFG.projectNumber));
  if (fileId) {
    const v = new P.DocsView(P.ViewId.DOCS);
    if (v.setFileIds) v.setFileIds(fileId);
    if (v.setMode) v.setMode(P.DocsViewMode.LIST);
    b.addView(v).enableFeature(P.Feature.NAV_HIDDEN).enableFeature(P.Feature.SUPPORT_DRIVES).setTitle('Tap the video, then Select');
  } else {
    const mk = (label, cfg) => { const v = new P.DocsView(P.ViewId.DOCS).setMimeTypes(MEDIA_TYPES); cfg(v); if (v.setLabel) v.setLabel(label); return v; };
    b.addView(mk('My Drive', v => v.setOwnedByMe(true)))
      .addView(mk('Shared with me', v => v.setOwnedByMe(false)))
      .addView(mk('Shared drives', v => v.setEnableDrives(true).setIncludeFolders(true)))
      .enableFeature(P.Feature.MULTISELECT_ENABLED).enableFeature(P.Feature.SUPPORT_DRIVES)
      .setTitle('Pick videos or audio');
  }
  return new Promise(res => {
    b.setCallback(d => {
      const a = d[P.Response.ACTION];
      if (a === P.Action.PICKED) res((d[P.Response.DOCUMENTS] || []).map(x => x[P.Document.ID]));
      else if (a === P.Action.CANCEL) res([]);
    });
    b.build().setVisible(true);
  });
}
$('#bPick').onclick = () => withAuth(async () => {
  try {
    const ids = await pick(); if (!ids.length) return;
    setStatus(`Adding ${ids.length} file${ids.length > 1 ? 's' : ''}…`);
    const got = [];
    for (const id of ids) { try { got.push(await getFile(id)); unhide(id); } catch (e) {} }
    renderLib();
    setStatus(got.length ? `Added ${got.length} file${got.length > 1 ? 's' : ''}.` : 'Couldn\'t add those files.');
    if (got.length === 1) location.hash = 'v=' + got[0].id;
  } catch (e) { if (e.needAuth) needAuth('Reconnect to Google to add videos.'); else toast('Couldn\'t open Google Drive. ' + errMsg(e)); }
});

/* ---------- opening a shared link (#v=<fileId>) ---------- */
let grantId = null;
function askGrant(id) {
  grantId = id;
  $('#grant').hidden = false;
  $('#grantMsg').textContent = 'Someone shared a video with you. In the Google window, tap the video, then Select. That lets this app open it.';
  pick(id).then(ids => afterGrant(id, ids)).catch(e => {
    if (e.needAuth) needAuth('Reconnect to Google to open the shared video.');
    else $('#grantMsg').textContent = 'Couldn\'t open the Google window. Tap “Choose the video” to try again.';
  });
}
async function afterGrant(id, ids) {
  if (!ids.includes(id)) {
    $('#grantMsg').textContent = 'The video wasn\'t added yet. Tap “Choose the video” to try again. If the list was empty, your Google account can\'t see this file yet: ask your friend to share it with you (Share → Invite by email).';
    return;
  }
  try { await getFile(id); unhide(id); $('#grant').hidden = true; grantId = null; renderLib(); cur = null; openFile(id); }
  catch (e) { $('#grantMsg').textContent = 'Still can\'t open it. ' + errMsg(e); }
}
$('#bGrant').onclick = () => { if (grantId) withAuth(() => askGrant(grantId)); };
$('#bGrantNo').onclick = () => { $('#grant').hidden = true; grantId = null; location.hash = ''; };

/* ---------- uploading (resumable, full quality) ---------- */
async function ensureFolder() {
  const k = 'dl:folder:' + (me?.email || ''); let id = ls.get(k);
  if (id) { try { const f = await api('files/' + id, { query: { fields: 'id,trashed' } }); if (!f.trashed) return id; } catch (e) { if (e.needAuth) throw e; } }
  const q = `name='${FOLDER_NAME.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`;
  const r = await api('files', { query: { q, fields: 'files(id)', pageSize: 1 } });
  id = r.files?.[0]?.id;
  if (!id) id = (await api('files', { method: 'POST', query: { fields: 'id' }, body: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' } })).id;
  ls.set(k, id); return id;
}
function grab(v, w = 240) {
  if (!v.videoWidth) return '';
  try {
    const c = document.createElement('canvas'), s = w / Math.max(1, v.videoWidth);
    c.width = w; c.height = Math.max(1, Math.round(v.videoHeight * s));
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); return c.toDataURL('image/jpeg', 0.7);
  } catch (e) { return ''; }
}
// read duration + a thumbnail frame from a local file, without uploading it anywhere
function probe(file) {
  return new Promise(res => {
    const v = document.createElement('video'), u = URL.createObjectURL(file); let done = false;
    const fin = th => { if (done) return; done = true; clearTimeout(t); const d = isFinite(v.duration) ? v.duration : 0; v.removeAttribute('src'); v.load(); URL.revokeObjectURL(u); res({ dur: d, th }); };
    const t = setTimeout(() => fin(''), 10000);
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    v.onloadedmetadata = () => { v.currentTime = Math.min(1, (v.duration || 3) / 3); };
    v.onseeked = () => fin(grab(v)); v.onerror = () => fin('');
    v.src = u;
  });
}
const guessType = n => ({ mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', flac: 'audio/flac', aif: 'audio/aiff', aiff: 'audio/aiff' })[(/\.(\w+)$/.exec(n) || [])[1]?.toLowerCase()] || 'video/mp4';
function xput(url, body, headers, onUp) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest(); x.open('PUT', url);
    if (hasTok()) x.setRequestHeader('Authorization', 'Bearer ' + tok);
    for (const k in headers) x.setRequestHeader(k, headers[k]);
    if (onUp && x.upload) x.upload.onprogress = e => onUp(e.loaded);
    x.onload = () => res({ status: x.status, text: x.responseText, range: x.getResponseHeader('Range') });
    x.onerror = x.ontimeout = () => rej(new Error('network'));
    x.send(body);
  });
}
const CHUNK = 16 * 1024 * 1024; // a multiple of 256 KiB, as Drive requires
async function sendChunks(loc, file, onP) {
  const size = file.size; let off = 0, fails = 0;
  const after = (r, fallback) => { const m = /bytes=0-(\d+)/.exec(r.range || ''); return m ? +m[1] + 1 : fallback; };
  for (;;) {
    const end = Math.min(off + CHUNK, size); let r;
    try { r = await xput(loc, file.slice(off, end), { 'Content-Range': `bytes ${off}-${end - 1}/${size}` }, n => onP((off + n) / size)); }
    catch (e) { r = { status: 0 }; }
    if (r.status === 200 || r.status === 201) return JSON.parse(r.text);
    if (r.status === 308) { fails = 0; off = after(r, end); onP(off / size); continue; }
    if (r.status === 404 || r.status === 410) throw new Error('The upload session expired. Please start it again.');
    if (r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 408 && r.status !== 429) throw new Error('Drive refused the upload (' + r.status + ').');
    if (++fails > 7) throw new Error('The connection keeps dropping. Try again on better Wi-Fi.');
    await sleep(Math.min(30000, 1000 * 2 ** fails));
    try { // ask Drive how much it already has, then carry on from there
      const s = await xput(loc, null, { 'Content-Range': `bytes */${size}` });
      if (s.status === 200 || s.status === 201) return JSON.parse(s.text);
      if (s.status === 308) off = after(s, off);
    } catch (e) {}
  }
}
async function uploadOne(file, i, n) {
  const of = n > 1 ? ` (${i + 1} of ${n})` : '';
  setStatus(`Getting ${file.name} ready${of}…`); prog(0);
  const { dur, th } = await probe(file);
  const folder = await ensureFolder();
  const type = file.type || guessType(file.name);
  const meta = { name: file.name, mimeType: type, parents: [folder], appProperties: dur ? { dur: String(r2(dur)) } : {} };
  if (th) meta.contentHints = { thumbnail: { image: th.split(',')[1].replace(/\+/g, '-').replace(/\//g, '_'), mimeType: 'image/jpeg' } };
  const init = await api(UPLOAD, { method: 'POST', raw: true, body: meta,
    query: { uploadType: 'resumable', supportsAllDrives: true, fields: FIELDS },
    headers: { 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(file.size) } });
  const loc = init.headers.get('Location');
  if (!loc) throw new Error('Google Drive didn\'t start the upload.');
  const res = await sendChunks(loc, file, p => {
    prog(p); setStatus(`Uploading ${file.name}${of}: ${Math.floor(p * 100)}% (${mb(p * file.size)} of ${mb(file.size)}). Keep this page open.`);
  });
  const f = norm(res); files[f.id] = f; unhide(f.id);
  if (th) ls.set('dl:th:' + f.id, th);
  // keep the local copy so this device never has to download it again
  if (HAS_CACHE) { try { const c = await caches.open(CN); await c.put(ckey(f), new Response(file, { headers: { 'Content-Type': type } })); cachedIds.add(f.id); askPersist(); } catch (e) {} }
  persistLib(); renderLib();
  return f;
}
$('#upLbl').addEventListener('click', e => { if (!hasTok()) { e.preventDefault(); signIn(() => toast('Signed in. Tap Upload again.')); } });
$('#fUp').addEventListener('change', async e => {
  const fs = [...e.target.files]; e.target.value = ''; if (!fs.length) return;
  if (uploading) return toast('An upload is already running. Wait for it to finish.');
  uploading = true; let last = null, done = 0;
  try {
    for (let i = 0; i < fs.length; i++) { last = await uploadOne(fs[i], i, fs.length); done++; }
    setStatus(`Uploaded ${done > 1 ? done + ' files ' : ''}to the “${FOLDER_NAME}” folder in your Drive.`);
    if (fs.length === 1 && last) location.hash = 'v=' + last.id;
  } catch (err) {
    setStatus(done ? `Uploaded ${done} of ${fs.length}.` : '');
    if (err.needAuth) needAuth('Reconnect to Google, then upload again.'); else toast('The upload didn\'t finish. ' + errMsg(err));
  } finally { uploading = false; prog(null); }
});
addEventListener('beforeunload', e => { if (uploading) { e.preventDefault(); e.returnValue = ''; } });

/* ---------- video cache (Cache API) ---------- */
const HAS_CACHE = 'caches' in window && window.isSecureContext;
const CN = 'dance-looper-videos-v1';
const CBASE = new URL('./__video/', location.href).href;
const ckey = f => CBASE + encodeURIComponent(f.id) + '?h=' + encodeURIComponent(f.h || '');
const idOfKey = u => u.startsWith(CBASE) ? decodeURIComponent(u.slice(CBASE.length).split('?')[0]) : null;
let persistAsked = false;
const askPersist = () => { if (!persistAsked && navigator.storage?.persist) { persistAsked = true; navigator.storage.persist().catch(() => {}); } };
async function scanCache() {
  if (!HAS_CACHE) return;
  try { const c = await caches.open(CN); (await c.keys()).forEach(k => { const id = idOfKey(k.url); if (id) cachedIds.add(id); }); } catch (e) {}
  renderLib();
}
async function fromCache(f) {
  if (!HAS_CACHE) return null;
  try {
    const c = await caches.open(CN), want = ckey(f); let hit = null;
    for (const k of await c.keys()) {
      if (idOfKey(k.url) !== f.id) continue;
      if (k.url === want || !f.h) hit = k; else await c.delete(k); // the file's content changed in Drive
    }
    if (!hit) { cachedIds.delete(f.id); return null; }
    const r = await c.match(hit); return r ? await r.blob() : null;
  } catch (e) { return null; }
}
async function dropCache(id) {
  if (!HAS_CACHE) return;
  try { const c = await caches.open(CN); for (const k of await c.keys()) if (idOfKey(k.url) === id) await c.delete(k); } catch (e) {}
  cachedIds.delete(id);
}
async function download(f, onP, signal, noCache) {
  const r = await api('files/' + encodeURIComponent(f.id), { query: { alt: 'media', supportsAllDrives: true }, raw: true, signal });
  const total = f.size || +r.headers.get('content-length') || 0;
  const type = f.mime || r.headers.get('content-type') || 'video/mp4';
  if (!r.body) return r.blob();
  let got = 0;
  const body = r.body.pipeThrough(new TransformStream({ transform(ch, ctl) { got += ch.byteLength; onP(total ? Math.min(1, got / total) : 0, got, total); ctl.enqueue(ch); } }));
  let cacheIt = HAS_CACHE && !noCache;
  if (cacheIt && navigator.storage?.estimate) {
    try { const est = await navigator.storage.estimate(); if (est.quota && est.quota - est.usage < total * 1.2) cacheIt = false; } catch (e) {}
  }
  if (cacheIt) {
    try {
      const c = await caches.open(CN), key = ckey(f);
      await c.put(key, new Response(body, { headers: { 'Content-Type': type } }));
      const m = await c.match(key);
      if (m) { cachedIds.add(f.id); askPersist(); return await m.blob(); }
    } catch (e) { if (e.name === 'AbortError' || signal?.aborted) throw e; }
    toast('Not enough space to keep this file on the device, so it will download again next time.');
    return download(f, onP, signal, true);
  }
  if (HAS_CACHE && !noCache) toast('Not enough space to keep this file on the device, so it will download again next time.');
  return new Response(body, { headers: { 'Content-Type': type } }).blob();
}

/* ---------- opening + playback source ---------- */
let vurl = null, vblob = null, retyped = false, dlCtl = null, openSeq = 0;
function setSrc(b) {
  if (vurl) URL.revokeObjectURL(vurl);
  vblob = b; vurl = b ? URL.createObjectURL(b) : null;
  if (vurl) V.src = vurl; else { V.removeAttribute('src'); V.load(); }
}
function showLoad(msg, p, btn) {
  $('#load').hidden = msg == null; if (msg == null) return;
  $('#loadMsg').textContent = msg;
  $('#loadProg').hidden = p == null; if (p != null) $('#loadBar').style.width = Math.round(p * 100) + '%';
  const b = $('#loadBtn'); b.hidden = !btn; b.dataset.act = btn?.act || '';
  if (btn) { b.textContent = btn.label; b.onclick = btn.fn; }
}
async function loadVideo(f) {
  dlCtl?.abort(); const ctl = dlCtl = new AbortController();
  const still = () => ctl === dlCtl && cur && cur.id === f.id;
  setSrc(null); retyped = false; showLoad('Opening…', null);
  try {
    let blob = await fromCache(f);
    if (!still()) return;
    if (!blob) {
      if (!hasTok()) { showLoad('Sign in to download this file.', null, { label: 'Sign in with Google', act: 'signin', fn: () => signIn() }); return; }
      showLoad('Downloading… 0%', 0);
      blob = await download(f, (p, got, total) => { if (still()) showLoad(`Downloading… ${Math.floor(p * 100)}%` + (total ? ` (${mb(got)} of ${mb(total)})` : ''), p); }, ctl.signal);
    }
    if (!still()) return;
    setSrc(blob); showLoad(null);
  } catch (e) {
    if (e.name === 'AbortError' || !still()) return;
    if (e.needAuth) showLoad('Your Google sign-in expired.', null, { label: 'Reconnect', act: 'signin', fn: () => signIn() });
    else showLoad('Couldn\'t download it. ' + errMsg(e), null, { label: 'Try again', fn: () => loadVideo(cur.f) });
  }
}
async function openFile(id) {
  const seq = ++openSeq;
  let f = files[id];
  if (!f) {
    if (!hasTok()) { showLib(); setStatus('Sign in to open the file that was shared with you.'); return; }
    try { f = await getFile(id); }
    catch (e) {
      if (seq !== openSeq) return;
      showLib();
      if (e.needAuth) setStatus('Sign in to open the file that was shared with you.');
      else if (e.status === 404 || e.status === 403) askGrant(id);
      else toast('Couldn\'t open that file. ' + errMsg(e));
      return;
    }
    if (seq !== openSeq) return;
  }
  $('#grant').hidden = true; grantId = null;
  cur = { id, f, data: { title: f.title, dur: f.dur, markers: [...f.markers], loops: clone(f.loops) } };
  const dd = dirtyMap()[id]; if (dd) Object.assign(cur.data, clone(dd));
  const op = ls.get('dl:opened') || {}; op[id] = Date.now(); ls.set('dl:opened', op);
  showPlayer();
  loadVideo(f);
  refreshCur();
}
function showPlayer() {
  const last = ls.get('dl:last:' + cur.id) || {};
  loop = last.s != null ? { s: last.s, e: last.e } : null; setSpeed(last.r || 1); reps = 0; sel = -1; $('#reps').hidden = true;
  $('#ttl').value = cur.data.title || '';
  setAudio(!!cur.f.audio);
  $('#libView').hidden = true; $('#plView').hidden = false; scrollTo(0, 0);
  renderAll();
}
function setAudio(on) { // audio files: show a card instead of a black screen; mirroring makes no sense
  $('#aud').hidden = !on; $('#audT').textContent = on ? cur?.data.title || '' : '';
  $('#bMirror').hidden = on; if (on) { V.classList.remove('mir'); $('#bMirror').classList.remove('on'); }
}
function showLib() {
  V.pause(); dlCtl?.abort(); dlCtl = null;
  if (B.classList.contains('focus')) setFocus(false);
  if (cur) { cur = null; setSrc(null); showLoad(null); }
  $('#plView').hidden = true; $('#libView').hidden = false; renderLib();
}
const hashId = () => new URLSearchParams(location.hash.slice(1)).get('v');
function route() {
  const id = hashId();
  if (id) { if (!cur || cur.id !== id) openFile(id); }
  else { if (cur) showLib(); $('#grant').hidden = true; grantId = null; }
}
addEventListener('hashchange', route);
$('#bBack').onclick = () => location.hash = '';

/* ---------- saving to Drive ---------- */
let saveT = null, saving = false;
const canEdit = () => cur && cur.f.canEdit;
function save() {
  if (!cur || !canEdit()) return;
  const id = cur.id, d = clone(cur.data), dm = dirtyMap();
  dm[id] = d; setDirty(dm);
  if (files[id]) { files[id] = overlay(files[id], d); persistLib(); }
  clearTimeout(saveT); saveT = setTimeout(() => flush(id), 700);
}
async function flush(id) {
  const d = dirtyMap()[id], f = files[id] || (cur?.id === id ? cur.f : null);
  if (!d || !f) return;
  if (saving) { clearTimeout(saveT); saveT = setTimeout(() => flush(id), 500); return; }
  if (!hasTok()) { needAuth('Reconnect to Google to save your changes.'); return; }
  const props = encodeProps(d, f.props);
  if (!props) return;
  const body = { appProperties: props };
  if (d.title && d.title !== f.title) body.name = d.title + f.ext;
  saving = true;
  try {
    const nf = norm(await api('files/' + encodeURIComponent(id), { method: 'PATCH', body, query: { fields: FIELDS, supportsAllDrives: true } }));
    const dm = dirtyMap();
    if (JSON.stringify(dm[id]) === JSON.stringify(d)) { delete dm[id]; setDirty(dm); }
    files[id] = overlay(nf, dm[id]);
    if (cur?.id === id) cur.f = files[id];
    persistLib();
    if (dm[id]) { clearTimeout(saveT); saveT = setTimeout(() => flush(id), 300); }
  } catch (e) {
    if (e.needAuth) needAuth('Reconnect to Google to save your changes.');
    else if ((e.status === 403 && !/rate|limit/i.test(e.reason)) || e.status === 404) {
      const dm = dirtyMap(); delete dm[id]; setDirty(dm);
      f.canEdit = false; if (cur?.id === id) { cur.f.canEdit = false; updLock(); }
      toast('Couldn\'t save: you only have view access to this video in Drive. Ask the owner to make you an editor.');
    } else toast('Couldn\'t save that change yet. It will retry when you\'re back online.');
  } finally { saving = false; }
}
function flushAll() { Object.keys(dirtyMap()).forEach((id, i) => setTimeout(() => flush(id), i * 400)); }
addEventListener('online', flushAll);
const remember = () => cur && ls.set('dl:last:' + cur.id, loop ? { s: loop.s, e: loop.e, r: speed } : { r: speed });
// pick up changes friends made to markers
async function refreshCur() {
  if (!cur || !hasTok() || saving || dirtyMap()[cur.id]) return;
  const id = cur.id;
  try {
    const f = await getFile(id);
    if (!cur || cur.id !== id || saving || dirtyMap()[id]) return;
    const same = JSON.stringify([f.markers, f.loops, f.title]) === JSON.stringify([cur.data.markers, cur.data.loops, cur.data.title]);
    cur.f = f;
    if (!same) {
      cur.data = { ...cur.data, title: f.title, markers: [...f.markers], loops: clone(f.loops) };
      if (document.activeElement !== $('#ttl')) $('#ttl').value = f.title;
      sel = -1; renderTimeline(); renderChips();
    }
    updLock();
  } catch (e) { if (e.status === 404) toast('This file is no longer available in Drive.'); }
}
setInterval(() => { if (document.visibilityState === 'visible') refreshCur(); }, 30000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (cur) refreshCur(); else if (hasTok()) refreshLib().catch(() => {});
});

/* ---------- timeline ---------- */
const dur = () => (isFinite(V.duration) && V.duration) || cur?.data.dur || 0;
const marks = () => cur.data.markers || (cur.data.markers = []);
const bounds = () => [0, ...marks(), dur()];
function lbl(t) { const d = dur(); if (Math.abs(t) < .03) return 'Start'; if (Math.abs(t - d) < .03) return 'End'; const i = marks().findIndex(m => Math.abs(m - t) < .03); return i >= 0 ? String(i + 1) : fmt(t); }
const pct = t => (dur() ? t / dur() * 100 : 0) + '%';
function renderTimeline() {
  const d = dur(), m = marks();
  $('#tin').style.width = `max(${zoom * 100}%, ${(m.length + 1) * 40 * zoom}px)`;
  if (!d) { $('#pins').innerHTML = $('#secs').innerHTML = $('#mlines').innerHTML = $('#mmks').innerHTML = ''; return; }
  const b = bounds();
  $('#mmks').innerHTML = m.map(t => `<div class="mmk" style="left:${pct(t)}"></div>`).join('');
  const ml = $('#mlb'); ml.hidden = !loop; if (loop) { ml.style.left = pct(loop.s); ml.style.width = pct(loop.e - loop.s); }
  $('#pins').innerHTML = m.map((t, i) => `<button class="pin${i === sel ? ' sel' : ''}" style="left:${pct(t)}" data-i="${i}" aria-label="Marker ${i + 1} at ${fmt(t)}">${i + 1}</button>`).join('');
  $('#mlines').innerHTML = m.map(t => `<div class="mline" style="left:${pct(t)}"></div>`).join('');
  $('#secs').innerHTML = b.slice(0, -1).map((s, i) => {
    const e = b[i + 1], on = loop && s >= loop.s - .02 && e <= loop.e + .02;
    return `<button class="sec${on ? ' on' : ''}" style="left:${pct(s)};width:${pct(e - s)}" data-i="${i}" aria-label="Loop ${lbl(s)} to ${lbl(e)}">${lbl(s)}–${lbl(e)}</button>`;
  }).join('');
  const lb = $('#lbox'); lb.hidden = !loop; if (loop) { lb.style.left = pct(loop.s); lb.style.width = pct(loop.e - loop.s); }
  const L = $('#lpLbl'); L.hidden = !loop; if (loop) L.textContent = 'Loop ' + lbl(loop.s) + '–' + lbl(loop.e);
}
function renderChips() {
  const L = cur.data.loops || [];
  $('#chips').innerHTML = L.length
    ? L.map((l, i) => `<span class="chip"><button data-i="${i}">${esc(l.n)}<small>${esc(l.r || 1)}x</small></button>${canEdit() ? `<button class="del" data-d="${i}" aria-label="Delete saved loop ${esc(l.n)}"><svg class="i"><use href="#i-x"/></svg></button>` : ''}</span>`).join('')
    : `<span class="hint" style="padding:0">${canEdit() ? 'Set a loop, then tap <b>Save loop</b> to name it (like “chorus” or “8 counts after the turn”).' : 'No saved loops on this video yet.'}</span>`;
}
function renderAll() { renderTimeline(); renderChips(); updLock(); }

$('#pins').addEventListener('click', e => { const p = e.target.closest('.pin'); if (!p) return; sel = +p.dataset.i; V.currentTime = marks()[sel]; renderTimeline(); });
$('#secs').addEventListener('click', e => {
  const s = e.target.closest('.sec'); if (!s) return;
  if (locked) { toast('Unlock to change the loop.'); return; }
  const b = bounds(), i = +s.dataset.i, a = b[i], z = b[i + 1];
  const single = loop && b.slice(0, -1).filter((x, j) => x >= loop.s - .02 && b[j + 1] <= loop.e + .02).length === 1;
  if (loop && single && !(a >= loop.s - .02 && z <= loop.e + .02)) loop = { s: Math.min(a, loop.s), e: Math.max(z, loop.e) };
  else loop = { s: a, e: z };
  reps = 0; V.currentTime = loop.s; remember(); renderTimeline();
});
function scrubber(el) {
  let drag = false;
  const seek = e => { const r = el.getBoundingClientRect(); V.currentTime = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * dur(); };
  el.addEventListener('pointerdown', e => { if (!dur()) return; drag = true; el.setPointerCapture(e.pointerId); seek(e); });
  el.addEventListener('pointermove', e => { if (drag) seek(e); });
  el.addEventListener('pointerup', () => drag = false); el.addEventListener('pointercancel', () => drag = false);
}
scrubber($('#lane')); scrubber($('#mtl'));
$('#bZoom').onclick = () => {
  zoom = zoom >= 4 ? 1 : zoom * 2; $('#bZoom').classList.toggle('on', zoom > 1); renderTimeline();
  const tl = $('#tl'); tl.scrollLeft = (V.currentTime / (dur() || 1)) * tl.scrollWidth - tl.clientWidth / 2;
};

/* ---------- playback ---------- */
const ladder = $('#ladder');
ladder.innerHTML = SPEEDS.map(s => `<button data-s="${s}">${s}x</button>`).join('');
function setSpeed(s) { speed = s; V.playbackRate = s; V.defaultPlaybackRate = s; ladder.querySelectorAll('button').forEach(b => b.classList.toggle('on', +b.dataset.s === s)); $('#fSpeed').textContent = s + 'x'; }
ladder.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { setSpeed(+b.dataset.s); remember(); } });
function toggle() {
  if (!V.src) return;
  if (V.paused) { if (loop && (V.currentTime < loop.s - .05 || V.currentTime >= loop.e - .05)) V.currentTime = loop.s; V.playbackRate = speed; V.play().catch(() => toast('Tap play again to start.')); }
  else V.pause();
}
$('#bPlay').onclick = toggle;
const setPP = () => {
  const p = V.paused, ic = `<svg class="i"><use href="#i-${p ? 'play' : 'pause'}"/></svg>`;
  ['#bPlay', '#fPlay', '#mPlay'].forEach(s => { $(s).innerHTML = ic; $(s).setAttribute('aria-label', p ? 'Play' : 'Pause'); });
};
V.addEventListener('play', setPP); V.addEventListener('pause', setPP);
V.addEventListener('loadedmetadata', () => {
  V.playbackRate = speed;
  if (cur && !V.videoWidth) setAudio(true);
  if (cur && isFinite(V.duration)) { const had = cur.f.dur; cur.data.dur = V.duration; if (!had && canEdit()) save(); }
  if (loop) V.currentTime = loop.s;
  renderTimeline();
});
let thumbed = false;
V.addEventListener('timeupdate', () => { // keep a local thumbnail in case Drive hasn't made one
  if (!cur || thumbed || V.currentTime < 1) return; thumbed = true;
  if (!ls.get('dl:th:' + cur.id)) { const t = grab(V, 160); if (t) ls.set('dl:th:' + cur.id, t); }
});
V.addEventListener('emptied', () => thumbed = false);
V.addEventListener('error', () => {
  if (!cur || !vblob) return;
  if (!retyped && !cur.f.audio && vblob.type !== 'video/mp4') { retyped = true; setSrc(new Blob([vblob], { type: 'video/mp4' })); return; } // e.g. .mov files
  showLoad(cur.f.audio ? 'This audio format can\'t play in this browser. Try another browser, or export it as MP3 or M4A.' : 'This video format can\'t play in this browser. Try another browser, or export it as MP4 (H.264).', null);
});
$('#bLoop').onclick = () => { looping = !looping; ['#bLoop', '#fLoop'].forEach(s => { $(s).classList.toggle('on', looping); $(s).setAttribute('aria-label', looping ? 'Loop on' : 'Loop off'); }); };
/* full-screen practice mode */
function setFocus(on) {
  B.classList.toggle('focus', on); B.classList.remove('bare');
  try {
    if (on) { const el = document.documentElement, fn = el.requestFullscreen || el.webkitRequestFullscreen; const p = fn && fn.call(el); if (p && p.catch) p.catch(() => {}); }
    else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  } catch (e) {}
}
$('#bFull').onclick = () => setFocus(true); $('#fExit').onclick = () => setFocus(false);
$('#fHide').onclick = () => B.classList.add('bare'); $('#mShow').onclick = e => { e.stopPropagation(); B.classList.remove('bare'); };
$('#mPlay').onclick = e => { e.stopPropagation(); toggle(); };
$('#fPlay').onclick = toggle; $('#fLoop').onclick = () => $('#bLoop').click();
$('#fPrev').onclick = () => jump(-1); $('#fNext').onclick = () => jump(1);
$('#fSpeed').onclick = () => { setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]); remember(); };
$('#stage').addEventListener('click', e => { if (B.classList.contains('focus') && !e.target.closest('.mini,.load')) toggle(); });
document.addEventListener('fullscreenchange', () => { if (!document.fullscreenElement && B.classList.contains('focus')) setFocus(false); });
$('#bClear').onclick = () => { if (locked) return toast('Unlock to change the loop.'); loop = null; reps = 0; remember(); renderTimeline(); };
function jump(dir) {
  const t = V.currentTime, b = bounds(); const pts = loop ? [...new Set([...b, loop.s, loop.e])].sort((x, y) => x - y) : b;
  const n = dir < 0 ? [...pts].reverse().find(x => x < t - .4) : pts.find(x => x > t + .05); if (n != null) V.currentTime = Math.min(n, dur() - .05);
}
$('#bPrev').onclick = () => jump(-1); $('#bNext').onclick = () => jump(1);

const head = $('#head'), mhd = $('#mhd'), tNow = $('#tNow'), repEl = $('#reps');
let touchedTl = 0; ['pointerdown', 'wheel', 'touchstart'].forEach(ev => $('#tl').addEventListener(ev, () => touchedTl = performance.now(), { passive: true }));
(function tick() {
  if (cur && dur()) {
    const t = V.currentTime;
    if (loop && looping && !V.paused && t >= loop.e - .03) { V.currentTime = loop.s; reps++; repEl.hidden = false; repEl.textContent = '×' + reps; }
    head.style.left = pct(t); mhd.style.left = pct(t); tNow.textContent = fmt(t);
    if (!V.paused && performance.now() - touchedTl > 2500) { // keep the playhead in view on a wide timeline
      const tl = $('#tl'), x = t / dur() * tl.scrollWidth;
      if (tl.scrollWidth > tl.clientWidth && (x < tl.scrollLeft + 16 || x > tl.scrollLeft + tl.clientWidth - 16)) tl.scrollLeft = x - tl.clientWidth * .25;
    }
  }
  requestAnimationFrame(tick);
})();

/* ---------- markers + loops ---------- */
const VIEW_ONLY = 'View only. Ask the owner for edit access in Drive to change markers.';
const TOO_BIG = 'That\'s more than fits on the video file. Delete a saved loop or use shorter names.';
$('#bMark').onclick = () => {
  if (locked) return; if (!canEdit()) return toast(VIEW_ONLY);
  const t = +V.currentTime.toFixed(2), m = marks();
  if (!dur() || m.some(x => Math.abs(x - t) < .15) || t < .1) return toast('There\'s already a marker here.');
  m.push(t); m.sort((a, b) => a - b);
  if (!fits(cur.data)) { m.splice(m.indexOf(t), 1); return toast(TOO_BIG); }
  sel = m.indexOf(t); save(); renderTimeline();
};
$('#bDel').onclick = () => {
  if (locked) return; if (!canEdit()) return toast(VIEW_ONLY);
  const m = marks(); if (!m.length) return toast('No markers yet.');
  let i = sel; if (i < 0) { const t = V.currentTime; i = m.reduce((bi, x, j) => Math.abs(x - t) < Math.abs(m[bi] - t) ? j : bi, 0); }
  m.splice(i, 1); sel = -1; save(); renderTimeline();
};
$('#bSaveLoop').onclick = async () => {
  if (!canEdit()) return toast(VIEW_ONLY);
  if (!loop) return toast('Set a loop first: tap a section under the timeline.');
  const n = await ask({ title: 'Name this loop', body: `${lbl(loop.s)}–${lbl(loop.e)} at ${speed}x`, input: '', ok: 'Save' });
  if (!n || !cur) return;
  const L = cur.data.loops || (cur.data.loops = []);
  L.push({ n: n.slice(0, 40), s: loop.s, e: loop.e, r: speed });
  if (!fits(cur.data)) { L.pop(); return toast(TOO_BIG); }
  save(); renderChips();
};
$('#chips').addEventListener('click', async e => {
  const d = e.target.closest('[data-d]'), b = e.target.closest('[data-i]'), L = cur.data.loops || [];
  if (d) { if (locked || !canEdit()) return; const l = L[+d.dataset.d]; if (await ask({ title: 'Delete “' + l.n + '”?', ok: 'Delete' })) { L.splice(L.indexOf(l), 1); save(); renderChips(); } return; }
  if (b) { const l = L[+b.dataset.i]; loop = { s: l.s, e: l.e }; setSpeed(l.r || 1); reps = 0; V.currentTime = l.s; remember(); renderTimeline(); }
});
$('#ttl').addEventListener('change', () => { if (!cur || !canEdit()) return; cur.data.title = $('#ttl').value.trim().slice(0, 80) || 'Untitled'; if (!$('#aud').hidden) $('#audT').textContent = cur.data.title; save(); });
$('#bMirror').onclick = () => { const on = V.classList.toggle('mir'); $('#bMirror').classList.toggle('on', on); };
function updLock() {
  const ro = cur && !canEdit();
  $('#bLock').classList.toggle('on', locked); $('#bLock').innerHTML = `<svg class="i"><use href="#i-${locked ? 'lock' : 'unlock'}"/></svg>`;
  ['#bMark', '#bDel'].forEach(s => $(s).disabled = locked || ro); $('#bSaveLoop').disabled = ro;
  $('#ttl').readOnly = !!ro;
  $('#hint').textContent = ro ? 'View only: tap sections to loop them. Ask the owner for edit access to change markers.'
    : locked ? 'Locked: markers and loop are protected. Playback still works.'
    : 'Tap a section under the timeline to loop it. Tap another to stretch the loop.';
  if (cur) renderChips();
}
$('#bLock').onclick = () => { locked = !locked; updLock(); };

/* ---------- remove ---------- */
$('#bRemove').onclick = async () => {
  if (!cur) return;
  const f = cur.f, opts = [];
  if (cachedIds.has(f.id)) opts.push({ v: 'dev', label: 'Delete the download from this device' });
  if (f.canTrash) opts.push({ v: 'trash', label: 'Move to Google Drive trash (for everyone)', bad: true });
  opts.push({ v: 'hide', label: 'Hide from my library' });
  const v = await ask({ title: cur.f.audio ? 'Remove this audio?' : 'Remove this video?', body: f.canTrash ? '' : 'You don\'t own this file, so it stays in Drive.', options: opts });
  if (!v) return;
  if (v === 'dev') { await dropCache(f.id); toast('Removed from this device. It will download again next time you open it.'); return; }
  if (v === 'hide') { ls.set('dl:hidden', [...new Set([...hidden(), f.id])]); await dropCache(f.id); location.hash = ''; toast('Hidden. Add it again any time from Drive.'); return; }
  if (!await ask({ title: 'Move to trash for everyone?', body: 'The file, its markers and saved loops go to your Google Drive trash. Anyone you shared it with loses it too. You can restore it from Drive for 30 days.', ok: 'Move to trash' })) return;
  withAuth(async () => {
    try {
      await api('files/' + encodeURIComponent(f.id), { method: 'PATCH', body: { trashed: true }, query: { supportsAllDrives: true, fields: 'id' } });
      await dropCache(f.id); delete files[f.id]; persistLib(); location.hash = ''; toast('Moved to Drive trash.');
    } catch (e) { toast('Couldn\'t move it to trash. ' + errMsg(e)); }
  });
};

/* ---------- share ---------- */
const shareLink = id => location.origin + location.pathname + '#v=' + encodeURIComponent(id);
function openShare() {
  if (!cur) return;
  const f = cur.f;
  $('#sInv').hidden = !f.canShare; $('#sNo').hidden = f.canShare;
  $('#sNative').hidden = !navigator.share; $('#sRes').textContent = ''; $('#sEmail').value = '';
  $('#sdlg').hidden = false;
}
$('#bShare').onclick = openShare;
$('#sClose').onclick = () => $('#sdlg').hidden = true;
$('#sdlg').addEventListener('click', e => { if (e.target === $('#sdlg')) $('#sdlg').hidden = true; });
$('#sCopy').onclick = async () => {
  const u = shareLink(cur.id);
  try { await navigator.clipboard.writeText(u); toast('Link copied.'); }
  catch (e) { await ask({ title: 'Copy this link', input: u, ok: 'Done' }); }
};
$('#sNative').onclick = () => navigator.share({ title: cur.data.title, text: 'Practice this with me in ' + APP, url: shareLink(cur.id) }).catch(() => {});
$('#sForm').addEventListener('submit', e => {
  e.preventDefault();
  const email = $('#sEmail').value.trim(), id = cur.id, title = cur.data.title;
  if (!email) return;
  withAuth(async () => {
    $('#sGo').disabled = true; $('#sRes').textContent = 'Inviting…';
    try {
      await api('files/' + encodeURIComponent(id) + '/permissions', { method: 'POST', body: { type: 'user', role: 'writer', emailAddress: email },
        query: { sendNotificationEmail: true, supportsAllDrives: true, fields: 'id',
          emailMessage: `Let's practice "${title}" together. Open it in ${APP} to see the markers and saved loops: ${shareLink(id)}` } });
      $('#sRes').textContent = `Invited ${email} as an editor. Google is emailing them the link.`; $('#sEmail').value = '';
    } catch (err) { $('#sRes').textContent = 'Couldn\'t invite them. ' + errMsg(err); }
    finally { $('#sGo').disabled = false; }
  });
});

/* ---------- keyboard ---------- */
document.addEventListener('keydown', e => {
  if (!cur || e.target.matches('input') || !$('#dlg').hidden || !$('#sdlg').hidden) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); toggle(); } else if (k === 'm') $('#bMark').click();
  else if (k === 'f') setFocus(!B.classList.contains('focus')); else if (k === 'Escape') setFocus(false); else if (k === 'l') $('#bLoop').click();
  else if (k === 'ArrowLeft') jump(-1); else if (k === 'ArrowRight') jump(1);
  else if (k === '[' || k === ']') { const i = SPEEDS.indexOf(speed) + (k === ']' ? 1 : -1); if (SPEEDS[i]) { setSpeed(SPEEDS[i]); remember(); } }
});

/* ---------- start ---------- */
document.title = APP; $('#appName').textContent = APP;
updateHeader(); renderLib(); scanCache();
if (!CONFIGURED) { setStatus('Setup needed: fill in config.js.'); return; }
initAuth();
loadPicker().catch(() => {});
if (hasTok()) authed();
else {
  if (hashId() && !files[hashId()]) setStatus('Someone shared a video with you. Sign in with Google to open it.');
  else if (!Object.keys(files).length) setStatus('Sign in with Google to see your videos.');
  route();
}
})();
