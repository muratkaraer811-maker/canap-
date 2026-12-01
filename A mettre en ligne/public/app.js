// Canapé — côté navigateur
{
const $ = (id) => document.getElementById(id);
const socket = io({ autoConnect: false, reconnectionDelayMax: 3000 });

// ---------- identité (gardée sur l'appareil) ----------
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} },
};
let uid = store.get('canape-uid');
if (!/^[a-z0-9]{8,32}$/.test(uid || '')) {
  uid = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');
  store.set('canape-uid', uid);
}
let myAvatar = store.get('canape-avatar');
let me = '', roomId = '', joined = false;

let player = null, playerReady = false;
let state = { id: null, playing: false, time: 0, at: Date.now() };
let suppressUntil = 0, pendingState = null, lastSender = null;
let users = [];          // [{uid, name, avatar}]
const avatars = {};      // uid -> dataURL (aussi pour les gens partis)

// ---------- utilitaires ----------
const COLORS = ['#ffb3c7', '#b8e6d4', '#b3d4ff', '#ffc9a8', '#d6bfff', '#ffe08a', '#c4e8a4'];
function color(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; }
const safeImg = (a) => typeof a === 'string' && /^data:image\/(jpeg|png|webp);base64,/.test(a);

function avatarEl(name, id, el = document.createElement('span')) {
  el.classList.add('av');
  el.textContent = '';
  const src = id === uid ? myAvatar : avatars[id];
  if (safeImg(src)) {
    const img = document.createElement('img'); img.src = src; img.alt = ''; el.appendChild(img);
    el.style.background = '';
  } else {
    el.style.background = color(name || '?');
    el.textContent = ((name || '?')[0]).toUpperCase();
  }
  return el;
}
function toast(t) {
  const el = $('toast'); el.textContent = t; el.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('show'), 2500);
}
function status(t) {
  const el = $('status'); el.textContent = t; el.classList.add('show');
  clearTimeout(status.t); status.t = setTimeout(() => el.classList.remove('show'), 3000);
}
const openSheet = (id) => $(id).classList.remove('hidden');
const closeSheet = (id) => $(id).classList.add('hidden');
document.querySelectorAll('.veil').forEach((v) => v.addEventListener('click', (e) => { if (e.target === v) v.classList.add('hidden'); }));

// ---------- photo de profil ----------
function resizeImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const S = 160, c = document.createElement('canvas'); c.width = c.height = S;
      const side = Math.min(img.width, img.height);
      c.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, S, S);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(); };
    img.src = url;
  });
}
function refreshPick() {
  const b = $('avBtn');
  if (safeImg(myAvatar)) { avatarEl(me || $('pseudo').value, uid, b); b.classList.add('has'); }
  else { b.textContent = '+'; b.style.background = ''; b.classList.remove('has'); }
}
$('avBtn').onclick = () => $('avFile').click();
$('photoBtn').onclick = () => { closeSheet('usersSheet'); $('avFile').click(); };
$('avFile').onchange = async () => {
  const f = $('avFile').files[0]; $('avFile').value = '';
  if (!f) return;
  try {
    myAvatar = await resizeImage(f);
    store.set('canape-avatar', myAvatar);
    refreshPick();
    if (joined) { socket.emit('profile', { avatar: myAvatar }); toast('Photo mise à jour'); rerenderAvatars(); }
  } catch { toast('Image pas lisible, essaie une autre'); }
};

// ---------- Accueil ----------
$('pseudo').value = store.get('canape-pseudo') || '';
refreshPick();
const urlRoom = (location.pathname.match(/^\/r\/([a-zA-Z0-9_-]{1,32})$/) || [])[1];
if (urlRoom) {
  $('create').textContent = 'Rejoindre le salon ' + urlRoom;
  $('create').onclick = () => enter(urlRoom);
  $('orTxt').classList.add('hidden'); $('code').parentElement.classList.add('hidden');
} else {
  $('create').onclick = () => enter(randomCode());
}
function randomCode() {
  const c = 'abcdefghjkmnpqrstuvwxyz23456789'; let s = '';
  for (let i = 0; i < 6; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}
function enter(room) {
  const p = $('pseudo').value.trim();
  if (!p) { $('err').textContent = 'Mets un pseudo d\'abord'; $('pseudo').focus(); return; }
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(room)) { $('err').textContent = 'Code invalide'; return; }
  store.set('canape-pseudo', p);
  me = p; roomId = room; joined = true;
  history.replaceState(null, '', '/r/' + room);
  $('roomCode').textContent = room;
  $('home').classList.add('hidden');
  $('room').classList.remove('hidden');
  document.body.classList.add('inroom'); fit();
  socket.connect(); // le 'join' part dans l'événement 'connect'
}
$('join').onclick = () => enter($('code').value.trim());
$('code').onkeydown = (e) => { if (e.key === 'Enter') enter($('code').value.trim()); };
$('pseudo').onkeydown = (e) => { if (e.key === 'Enter') $('create').click(); };
$('pseudo').oninput = () => { if (!safeImg(myAvatar)) refreshPick(); };

// ---------- Invitation ----------
async function invite() {
  const url = location.href;
  if (navigator.share) {
    try { await navigator.share({ title: 'Canapé', text: 'Viens regarder avec moi', url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(url); toast('Lien copié, envoie-le à ton pote'); }
  catch { toast(url); }
}
$('shareBtn').onclick = invite;
$('codeBtn').onclick = invite;
$('inviteBtn').onclick = () => { closeSheet('usersSheet'); invite(); };
$('usersBtn').onclick = () => openSheet('usersSheet');

// ---------- Connexion (reconnexion automatique) ----------
function setOnline(on) {
  $('net').classList.toggle('hidden', on);
  $('text').disabled = !on;
  $('sendBtn').disabled = !on || !$('text').value.trim();
}
socket.on('connect', () => {
  if (!joined) return;
  socket.emit('join', { room: roomId, pseudo: me, uid, avatar: safeImg(myAvatar) ? myAvatar : null });
});
let offTimer = 0;
socket.on('disconnect', () => {
  // on n'affiche le bandeau que si ça dure (évite le clignotement)
  clearTimeout(offTimer);
  offTimer = setTimeout(() => { if (!socket.connected) setOnline(false); }, 1500);
});
// quand on revient sur l'onglet / l'appli, on se reconnecte tout de suite
function wake() {
  if (!joined) return;
  if (!socket.connected) { socket.disconnect(); socket.connect(); }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
window.addEventListener('pageshow', wake);
window.addEventListener('online', wake);

// ---------- Vidéo ----------
function parseVideoId(input) {
  const s = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1, 12);
    if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
    const m = u.pathname.match(/\/(shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
    if (m) return m[2];
  } catch {}
  return null;
}
const showAdd = () => { openSheet('videoSheet'); setTimeout(() => $('url').focus(), 250); };
$('addBtn').onclick = showAdd;
$('emptyAdd').onclick = showAdd;
$('pasteBtn').onclick = async () => {
  try { $('url').value = await navigator.clipboard.readText(); } catch { toast('Appuie longtemps dans le champ puis « Coller »'); $('url').focus(); }
};
$('urlForm').onsubmit = (e) => {
  e.preventDefault();
  const id = parseVideoId($('url').value);
  if (!id) { toast('Lien YouTube pas reconnu'); return; }
  $('url').value = ''; $('url').blur();
  closeSheet('videoSheet');
  socket.emit('load', id);
};

const tag = document.createElement('script');
tag.src = 'https://www.youtube.com/iframe_api';
document.head.appendChild(tag);
window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player('yt', {
    playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
    events: {
      onReady: () => { playerReady = true; if (pendingState) applyState(pendingState); },
      onStateChange: onPlayerState,
    },
  });
};

const expectedTime = () => (state.playing ? state.time + (Date.now() - state.at) / 1000 : state.time);

function applyState(s) {
  state = { id: s.id, playing: s.playing, time: s.time, at: Date.now() };
  if (!playerReady) { pendingState = s; return; }
  pendingState = null;
  if (!s.id) return;
  $('empty').classList.add('hidden');
  suppressUntil = Date.now() + 1200;
  const current = player.getVideoData && player.getVideoData().video_id;
  if (current !== s.id) {
    if (s.playing) player.loadVideoById(s.id, s.time); else player.cueVideoById(s.id, s.time);
    return;
  }
  if (Math.abs(player.getCurrentTime() - s.time) > 1) player.seekTo(s.time, true);
  if (s.playing) player.playVideo(); else player.pauseVideo();
}

function onPlayerState(e) {
  if (Date.now() < suppressUntil || !state.id || !socket.connected) return;
  const t = player.getCurrentTime();
  if (e.data === YT.PlayerState.PLAYING) { state = { ...state, playing: true, time: t, at: Date.now() }; socket.emit('play', t); }
  else if (e.data === YT.PlayerState.PAUSED) { state = { ...state, playing: false, time: t, at: Date.now() }; socket.emit('pause', t); }
}

setInterval(() => {
  if (!playerReady || !state.id || Date.now() < suppressUntil || !socket.connected) return;
  const t = player.getCurrentTime();
  const diff = t - expectedTime();
  const ps = player.getPlayerState();
  if (!state.playing && ps !== YT.PlayerState.PLAYING && Math.abs(diff) > 1) {
    state = { ...state, time: t, at: Date.now() }; socket.emit('seek', t);
  } else if (state.playing && ps === YT.PlayerState.PLAYING && Math.abs(diff) > 2) {
    suppressUntil = Date.now() + 1000; player.seekTo(expectedTime(), true);
  }
}, 1000);

// ---------- Messages du serveur ----------
const labels = { play: 'a relancé', pause: 'a mis pause', seek: 'a avancé la vidéo', load: 'a mis une vidéo' };
socket.on('init', ({ video, chat, users: list, avatars: av }) => {
  clearTimeout(offTimer); setOnline(true);
  Object.assign(avatars, av || {});
  renderUsers(list);
  lastSender = null;
  $('msgs').innerHTML = '';
  chat.forEach((m) => addMsg(m, true));
  $('msgs').scrollTop = $('msgs').scrollHeight;
  applyState(video);
});
socket.on('video', (v) => { applyState(v); if (v.by && labels[v.action]) status(`${v.by} ${labels[v.action]}`); });
socket.on('users', (list) => { renderUsers(list); rerenderAvatars(); });
socket.on('chat', (m) => addMsg(m, false));
socket.on('typing', (n) => {
  $('typing').textContent = `${n} écrit…`;
  clearTimeout(socket.tt); socket.tt = setTimeout(() => $('typing').textContent = '', 2000);
});

function renderUsers(list) {
  users = list;
  for (const u of list) if (u.avatar) avatars[u.uid] = u.avatar; else if (u.uid !== uid) delete avatars[u.uid];
  $('userCount').textContent = list.length;
  const ul = $('ulist'); ul.innerHTML = '';
  list.forEach((u) => {
    const li = document.createElement('li');
    li.appendChild(avatarEl(u.name, u.uid));
    const n = document.createElement('span'); n.textContent = u.name; li.appendChild(n);
    if (u.uid === uid) { const s = document.createElement('small'); s.textContent = '(toi)'; li.appendChild(s); }
    ul.appendChild(li);
  });
}
// met à jour les photos déjà affichées dans le chat
function rerenderAvatars() {
  document.querySelectorAll('#msgs .m').forEach((el) => avatarEl(el.dataset.name, el.dataset.uid, el.querySelector('.av')));
}

// ---------- Mentions @ ----------
function knownNames() {
  const set = new Set(users.map((u) => u.name));
  set.add(me);
  return [...set].filter(Boolean).sort((a, b) => b.length - a.length);
}
// découpe le texte en morceaux normaux / mentions (sans HTML)
function renderText(text, into) {
  const names = knownNames();
  let i = 0, buf = '';
  const flush = () => { if (buf) { into.appendChild(document.createTextNode(buf)); buf = ''; } };
  while (i < text.length) {
    if (text[i] === '@') {
      const rest = text.slice(i + 1).toLowerCase();
      const hit = names.find((n) => rest.startsWith(n.toLowerCase()));
      if (hit) {
        flush();
        const s = document.createElement('span'); s.className = 'at'; s.textContent = '@' + text.substr(i + 1, hit.length);
        into.appendChild(s); i += hit.length + 1; continue;
      }
    }
    buf += text[i++];
  }
  flush();
}
const mentionsMe = (text) => text.toLowerCase().includes('@' + me.toLowerCase());

let mentionSel = 0, mentionList = [];
function mentionQuery() {
  const input = $('text'), pos = input.selectionStart ?? input.value.length;
  const m = input.value.slice(0, pos).match(/(^|\s)@([^\s@]{0,20})$/);
  return m ? { q: m[2], start: pos - m[2].length - 1, end: pos } : null;
}
function updateMentions() {
  const box = $('mentions'), mq = mentionQuery();
  mentionList = mq ? users.filter((u) => u.uid !== uid && u.name.toLowerCase().startsWith(mq.q.toLowerCase())) : [];
  if (!mq || !mentionList.length) { box.classList.add('hidden'); return; }
  mentionSel = Math.min(mentionSel, mentionList.length - 1);
  box.innerHTML = '';
  mentionList.forEach((u, i) => {
    const b = document.createElement('button'); b.type = 'button'; if (i === mentionSel) b.className = 'sel';
    b.appendChild(avatarEl(u.name, u.uid));
    b.appendChild(document.createTextNode(u.name));
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); pickMention(u.name); }); // garde le clavier ouvert
    box.appendChild(b);
  });
  box.classList.remove('hidden');
}
function pickMention(name) {
  const mq = mentionQuery(); if (!mq) return;
  const input = $('text'), v = input.value;
  input.value = v.slice(0, mq.start) + '@' + name + ' ' + v.slice(mq.end);
  const caret = mq.start + name.length + 2;
  input.setSelectionRange(caret, caret);
  $('mentions').classList.add('hidden');
  $('sendBtn').disabled = false;
}
$('atBtn').addEventListener('pointerdown', (e) => e.preventDefault()); // ne ferme pas le clavier
$('atBtn').onclick = () => {
  const input = $('text');
  if (input.disabled) return;
  const pos = input.selectionStart ?? input.value.length, v = input.value;
  const pre = v.slice(0, pos), sp = pre && !/\s$/.test(pre) ? ' ' : '';
  input.value = pre + sp + '@' + v.slice(pos);
  const c = pos + sp.length + 1; input.focus({ preventScroll: true }); input.setSelectionRange(c, c);
  mentionSel = 0; updateMentions();
  if (!users.some((u) => u.uid !== uid)) toast('Personne d\'autre dans le salon pour l\'instant');
};
$('text').addEventListener('keydown', (e) => {
  if ($('mentions').classList.contains('hidden')) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault(); mentionSel = (mentionSel + (e.key === 'ArrowDown' ? 1 : -1) + mentionList.length) % mentionList.length; updateMentions();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    e.preventDefault(); pickMention(mentionList[mentionSel].name);
  } else if (e.key === 'Escape') $('mentions').classList.add('hidden');
});
$('text').addEventListener('blur', () => setTimeout(() => $('mentions').classList.add('hidden'), 150));

// ---------- Chat ----------
let titleBlink = 0;
function ping(name) {
  try { navigator.vibrate && navigator.vibrate([60, 40, 60]); } catch {}
  if (document.hidden) {
    clearInterval(titleBlink); let on = false;
    titleBlink = setInterval(() => { document.title = (on = !on) ? `${name} t'a mentionné` : 'Canapé'; }, 1000);
  }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) { clearInterval(titleBlink); document.title = 'Canapé'; } });

const REACTIONS = ['😂', '❤️', '🔥', '😮', '😢', '👍'];
const FLOATS = ['😂', '❤️', '🔥', '😮', '😢', '👍', '😭', '💀', '👀', '🥶', '😍', '🎉'];
const msgById = {};   // mid -> message
let replyTo = null;   // message auquel on répond

function addMsg(m, fromHistory) {
  const box = $('msgs');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let el;
  if (m.system) {
    el = document.createElement('div'); el.className = 'sys'; el.textContent = m.text; lastSender = null;
  } else {
    msgById[m.mid] = m;
    const mine = m.uid === uid;
    const pinged = !mine && mentionsMe(m.text);
    el = document.createElement('div');
    el.className = 'm' + (mine ? ' me' : '') + (lastSender === m.uid && !m.reply ? ' cont' : '') + (pinged ? ' ping' : '');
    el.dataset.uid = m.uid; el.dataset.name = m.name; el.dataset.mid = m.mid;
    el.appendChild(avatarEl(m.name, m.uid));
    const col = document.createElement('div'); col.className = 'col';
    const b = document.createElement('div'); b.className = 'b';
    const n = document.createElement('span'); n.className = 'n'; n.textContent = m.name;
    b.appendChild(n);
    if (m.reply) {
      const q = document.createElement('span'); q.className = 'q';
      const qn = document.createElement('b'); qn.textContent = m.reply.name;
      const qt = document.createElement('span'); qt.textContent = m.reply.text;
      q.append(qn, qt);
      q.addEventListener('click', (e) => { e.stopPropagation(); jumpTo(m.reply.mid); });
      b.appendChild(q);
    }
    renderText(m.text, b);
    const rxs = document.createElement('div'); rxs.className = 'rxs';
    col.append(b, rxs);
    el.appendChild(col);
    lastSender = m.uid;
    renderRx(m.mid, el);
    if (!fromHistory) {
      if (pinged) ping(m.name);
      const only = emojiOnly(m.text);
      if (only) only.forEach((e, i) => setTimeout(() => spawnFloat(e), i * 120));
    }
  }
  box.appendChild(el);
  if (!fromHistory && (atBottom || m.uid === uid)) box.scrollTop = box.scrollHeight;
}

function renderRx(mid, el = document.querySelector(`.m[data-mid="${mid}"]`)) {
  if (!el) return;
  const box = el.querySelector('.rxs'); box.innerHTML = '';
  const r = (msgById[mid] && msgById[mid].reactions) || {};
  REACTIONS.forEach((e) => {
    const list = r[e]; if (!list || !list.length) return;
    const btn = document.createElement('button'); btn.type = 'button';
    btn.textContent = list.length > 1 ? `${e} ${list.length}` : e;
    if (list.includes(uid)) btn.className = 'mine';
    btn.addEventListener('click', () => socket.emit('react', { mid, emoji: e }));
    box.appendChild(btn);
  });
}
socket.on('reaction', ({ mid, reactions }) => {
  if (!msgById[mid]) return;
  const box = $('msgs'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  msgById[mid].reactions = reactions; renderRx(mid);
  if (atBottom) box.scrollTop = box.scrollHeight;
});

function jumpTo(mid) {
  const el = document.querySelector(`.m[data-mid="${mid}"]`);
  if (!el) { toast('Message trop ancien'); return; }
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
}

// ---- appui long (menu) et double-tap (❤️) sur un message ----
let pressTimer = 0, pressEl = null, pressX = 0, pressY = 0, lastTap = { mid: null, t: 0 };
$('msgs').addEventListener('pointerdown', (e) => {
  const b = e.target.closest('.m .b'); if (!b || e.target.closest('.q')) return;
  pressEl = b.closest('.m'); pressX = e.clientX; pressY = e.clientY;
  pressEl.classList.add('press');
  clearTimeout(pressTimer);
  pressTimer = setTimeout(() => {
    const el = pressEl; endPress();
    if (el) { try { navigator.vibrate && navigator.vibrate(15); } catch {} openMsgMenu(el.dataset.mid); }
  }, 450);
});
function endPress() { clearTimeout(pressTimer); if (pressEl) pressEl.classList.remove('press'); pressEl = null; }
$('msgs').addEventListener('pointermove', (e) => { if (pressEl && Math.hypot(e.clientX - pressX, e.clientY - pressY) > 10) endPress(); });
$('msgs').addEventListener('pointercancel', endPress);
$('msgs').addEventListener('pointerup', (e) => {
  const wasPressing = !!pressEl; endPress();
  const m = e.target.closest('.m'); if (!wasPressing || !m || e.target.closest('.q')) return;
  const now = Date.now();
  if (lastTap.mid === m.dataset.mid && now - lastTap.t < 320) {
    const r = (msgById[m.dataset.mid] || {}).reactions || {};
    if (!(r['❤️'] || []).includes(uid)) socket.emit('react', { mid: m.dataset.mid, emoji: '❤️' });
    lastTap = { mid: null, t: 0 };
  } else lastTap = { mid: m.dataset.mid, t: now };
});
$('msgs').addEventListener('contextmenu', (e) => {
  const m = e.target.closest('.m'); if (!m) return;
  e.preventDefault(); endPress(); openMsgMenu(m.dataset.mid);
});

let menuMid = null;
function openMsgMenu(mid) {
  const m = msgById[mid]; if (!m) return;
  menuMid = mid;
  const prev = $('msgPrev'); prev.innerHTML = '';
  const n = document.createElement('b'); n.textContent = m.name; prev.append(n, document.createTextNode(m.text));
  const row = $('rxRow'); row.innerHTML = '';
  const r = m.reactions || {};
  REACTIONS.forEach((e) => {
    const btn = document.createElement('button'); btn.type = 'button'; btn.textContent = e;
    if ((r[e] || []).includes(uid)) btn.className = 'mine';
    btn.addEventListener('click', () => { socket.emit('react', { mid, emoji: e }); closeSheet('msgSheet'); });
    row.appendChild(btn);
  });
  openSheet('msgSheet');
}
$('replyMsg').onclick = () => {
  const m = msgById[menuMid]; closeSheet('msgSheet'); if (!m) return;
  replyTo = m;
  $('replyName').textContent = 'Réponse à ' + (m.uid === uid ? 'toi-même' : m.name);
  $('replyText').textContent = m.text;
  $('replyBar').classList.remove('hidden');
  $('text').focus();
  fit();
};
$('copyMsg').onclick = async () => {
  const m = msgById[menuMid]; closeSheet('msgSheet'); if (!m) return;
  try { await navigator.clipboard.writeText(m.text); toast('Copié'); } catch { toast('Impossible de copier'); }
};
function clearReply() { replyTo = null; $('replyBar').classList.add('hidden'); fit(); }
$('replyClose').addEventListener('pointerdown', (e) => e.preventDefault());
$('replyClose').onclick = clearReply;

// ---- emojis volants ----
FLOATS.forEach((e) => {
  const b = document.createElement('button'); b.type = 'button'; b.textContent = e;
  b.addEventListener('pointerdown', (ev) => ev.preventDefault()); // garde le clavier tel quel
  b.addEventListener('click', () => { spawnFloat(e); if (socket.connected) socket.emit('float', e); });
  $('tray').appendChild(b);
});
$('emoBtn').addEventListener('pointerdown', (e) => e.preventDefault());
$('emoBtn').onclick = () => { $('tray').classList.toggle('hidden'); fit(); };

function spawnFloat(emoji) {
  const layer = $('floats');
  if (layer.childElementCount > 40) layer.firstElementChild.remove();
  const el = document.createElement('span'); el.className = 'fl'; el.textContent = emoji;
  const H = window.visualViewport ? visualViewport.height : window.innerHeight;
  el.style.left = (6 + Math.random() * 80) + '%';
  el.style.fontSize = (28 + Math.random() * 18) + 'px';
  el.style.setProperty('--dx', (Math.random() * 80 - 40) + 'px');
  el.style.setProperty('--h', (H + 60) + 'px');
  el.style.setProperty('--t', (2.2 + Math.random() * 0.9) + 's');
  el.addEventListener('animationend', () => el.remove());
  layer.appendChild(el);
}
socket.on('float', spawnFloat);

// message composé seulement d'emojis (1 à 5) -> ils s'envolent aussi
function emojiOnly(text) {
  let rest = text.replace(/\s+/g, ''); const found = [];
  while (rest && found.length <= 5) {
    const e = FLOATS.find((f) => rest.startsWith(f)) || (rest.startsWith('❤') ? '❤️' : null);
    if (!e) return null;
    found.push(e); rest = rest.slice(rest.startsWith(e) ? e.length : 1).replace(/^️/, '');
  }
  return found.length && found.length <= 5 && !rest ? found : null;
}

$('text').oninput = () => {
  $('sendBtn').disabled = !$('text').value.trim() || !socket.connected;
  mentionSel = 0; updateMentions();
  if (socket.connected && Date.now() - (socket.lt || 0) > 1500) { socket.lt = Date.now(); socket.emit('typing'); }
};
$('text').addEventListener('click', updateMentions);
$('form').onsubmit = (e) => {
  e.preventDefault();
  if (!$('mentions').classList.contains('hidden')) return;
  const t = $('text').value.trim(); if (!t) return;
  if (!socket.connected) { toast('Pas connecté, réessaie dans 2 s'); wake(); return; }
  socket.emit('chat', { text: t, replyTo: replyTo ? replyTo.mid : null });
  $('text').value = ''; $('sendBtn').disabled = true;
  if (replyTo) clearReply();
  $('text').focus({ preventScroll: true }); // garde le clavier ouvert
};

// ---------- iPhone : clavier sans que la page saute ----------
let fitRaf = 0;
function fit() {
  cancelAnimationFrame(fitRaf);
  fitRaf = requestAnimationFrame(() => {
    const vv = window.visualViewport; if (!vv) return;
    const room = $('room'), box = $('msgs');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (window.scrollY) window.scrollTo(0, 0);
    room.style.height = vv.height + 'px';
    room.style.transform = vv.offsetTop ? `translateY(${vv.offsetTop}px)` : '';
    room.classList.toggle('kb', vv.height < window.innerHeight * 0.8);
    if (atBottom) box.scrollTop = box.scrollHeight;
  });
}
if (window.visualViewport) {
  visualViewport.addEventListener('resize', fit);
  visualViewport.addEventListener('scroll', fit);
}
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function focusNoScroll(e) {
  const input = $('text');
  if (!isIOS || input.disabled || document.activeElement === input) return;
  e.preventDefault();
  input.style.transform = 'translateY(-100vh)';
  input.focus({ preventScroll: true });
  requestAnimationFrame(() => requestAnimationFrame(() => { input.style.transform = ''; }));
}
$('text').addEventListener('touchend', focusNoScroll, { passive: false });
$('text').addEventListener('blur', () => setTimeout(fit, 50));
}
