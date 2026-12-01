// Canapé — regarder YouTube à plusieurs, synchronisé, avec chat
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,   // vérifie la connexion toutes les 20 s
  pingTimeout: 60000,    // tolère 1 min sans réponse (tel en veille, réseau qui saute)
  maxHttpBufferSize: 300 * 1024, // assez pour une photo de profil
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/r/:room', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// rooms: id -> { video, chat: [], users: Map(socketId -> {uid, name}), avatars: Map(uid -> dataURL) }
const rooms = new Map();
// départs en attente : si la personne revient vite (changement d'appli, réseau), on n'affiche rien
const pendingLeaves = new Map();
let nextMid = 1;
const REACTIONS = ['😂', '❤️', '🔥', '😮', '😢', '👍'];
const FLOATS = ['😂', '❤️', '🔥', '😮', '😢', '👍', '😭', '💀', '👀', '🥶', '😍', '🎉'];

function getRoom(id) {
  if (!rooms.has(id)) {
    rooms.set(id, { video: { id: null, playing: false, time: 0, at: Date.now() }, chat: [], users: new Map(), avatars: new Map() });
  }
  return rooms.get(id);
}

const currentTime = (v) => (v.playing ? v.time + (Date.now() - v.at) / 1000 : v.time);
const snapshot = (v) => ({ id: v.id, playing: v.playing, time: currentTime(v) });

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
const validRoom = (r) => typeof r === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(r);
const validVideo = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(v);
const validUid = (u) => typeof u === 'string' && /^[a-z0-9]{8,32}$/.test(u);
const validAvatar = (a) => typeof a === 'string' && a.length < 250000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(a);

// une ligne par personne (même si elle a 2 onglets)
function userList(room) {
  const seen = new Map();
  for (const u of room.users.values()) seen.set(u.uid, { uid: u.uid, name: u.name, avatar: room.avatars.get(u.uid) || null });
  return [...seen.values()];
}

function pushChat(roomId, msg) {
  msg.mid = String(nextMid++);
  const room = getRoom(roomId);
  room.chat.push(msg);
  if (room.chat.length > 150) room.chat.shift();
  io.to(roomId).emit('chat', msg);
}

io.on('connection', (socket) => {
  let roomId = null;
  let me = null; // {uid, name}

  const system = (text) => pushChat(roomId, { system: true, text, ts: Date.now() });

  socket.on('join', ({ room, pseudo, uid, avatar } = {}) => {
    if (roomId || !validRoom(room) || !validUid(uid)) return;
    roomId = room;
    me = { uid, name: clean(pseudo, 20) || 'Anonyme' };
    const r = getRoom(roomId);
    const alreadyHere = [...r.users.values()].some((u) => u.uid === uid);
    r.users.set(socket.id, me);
    if (validAvatar(avatar)) r.avatars.set(uid, avatar);
    socket.join(roomId);

    // avatars des gens présents dans l'historique du chat
    const avatars = {};
    for (const [k, v] of r.avatars) avatars[k] = v;
    socket.emit('init', { video: snapshot(r.video), chat: r.chat, users: userList(r), avatars });
    io.to(roomId).emit('users', userList(r));

    const key = roomId + '|' + uid;
    if (pendingLeaves.has(key)) { clearTimeout(pendingLeaves.get(key)); pendingLeaves.delete(key); }
    else if (!alreadyHere) system(`${me.name} a rejoint le salon`);
  });

  socket.on('profile', ({ avatar } = {}) => {
    if (!roomId) return;
    const r = getRoom(roomId);
    if (avatar === null) r.avatars.delete(me.uid);
    else if (validAvatar(avatar)) r.avatars.set(me.uid, avatar);
    else return;
    io.to(roomId).emit('users', userList(r));
  });

  function update(patch, label) {
    if (!roomId) return;
    const v = getRoom(roomId).video;
    Object.assign(v, patch, { at: Date.now() });
    socket.to(roomId).emit('video', { ...snapshot(v), by: me.name, action: label });
  }

  socket.on('load', (id) => {
    if (!roomId || !validVideo(id)) return;
    update({ id, playing: true, time: 0 }, 'load');
    socket.emit('video', { ...snapshot(getRoom(roomId).video), by: me.name, action: 'load' });
    system(`${me.name} a lancé une nouvelle vidéo`);
  });
  socket.on('play', (t) => Number.isFinite(t) && update({ playing: true, time: Math.max(0, t) }, 'play'));
  socket.on('pause', (t) => Number.isFinite(t) && update({ playing: false, time: Math.max(0, t) }, 'pause'));
  socket.on('seek', (t) => {
    if (!roomId || !Number.isFinite(t)) return;
    update({ playing: getRoom(roomId).video.playing, time: Math.max(0, t) }, 'seek');
  });

  socket.on('chat', (payload, ack) => {
    if (!roomId) return;
    const p = typeof payload === 'string' ? { text: payload } : (payload || {});
    const t = clean(p.text, 500);
    if (!t) return;
    const msg = { uid: me.uid, name: me.name, text: t, ts: Date.now(), reactions: {} };
    if (typeof p.replyTo === 'string') {
      const orig = getRoom(roomId).chat.find((m) => m.mid === p.replyTo && !m.system);
      if (orig) msg.reply = { mid: orig.mid, name: orig.name, text: orig.text.slice(0, 120) };
    }
    pushChat(roomId, msg);
    if (typeof ack === 'function') ack(true);
  });

  // réaction : on ajoute ou on enlève la sienne
  socket.on('react', ({ mid, emoji } = {}) => {
    if (!roomId || !REACTIONS.includes(emoji)) return;
    const msg = getRoom(roomId).chat.find((m) => m.mid === mid && !m.system);
    if (!msg) return;
    msg.reactions = msg.reactions || {};
    const list = msg.reactions[emoji] || [];
    const i = list.indexOf(me.uid);
    if (i >= 0) list.splice(i, 1); else list.push(me.uid);
    if (list.length) msg.reactions[emoji] = list; else delete msg.reactions[emoji];
    io.to(roomId).emit('reaction', { mid, reactions: msg.reactions });
  });

  // emoji volant (limité à ~8 par seconde par personne)
  let floatWindow = 0, floatCount = 0;
  socket.on('float', (emoji) => {
    if (!roomId || !FLOATS.includes(emoji)) return;
    const now = Date.now();
    if (now - floatWindow > 1000) { floatWindow = now; floatCount = 0; }
    if (++floatCount > 8) return;
    socket.to(roomId).emit('float', emoji);
  });

  socket.on('typing', () => roomId && socket.to(roomId).emit('typing', me.name));

  socket.on('disconnect', () => {
    if (!roomId) return;
    const r = getRoom(roomId);
    r.users.delete(socket.id);
    const { uid, name } = me;
    if (r.users.size === 0) {
      // on garde le salon 30 min au cas où quelqu'un revient
      setTimeout(() => { if (rooms.get(roomId)?.users.size === 0) rooms.delete(roomId); }, 30 * 60 * 1000);
    } else {
      io.to(roomId).emit('users', userList(r));
    }
    if ([...r.users.values()].some((u) => u.uid === uid)) return; // encore là dans un autre onglet
    const key = roomId + '|' + uid;
    if (!pendingLeaves.has(key)) {
      pendingLeaves.set(key, setTimeout(() => {
        pendingLeaves.delete(key);
        const room = rooms.get(roomId);
        if (room && room.users.size > 0 && ![...room.users.values()].some((u) => u.uid === uid)) {
          pushChat(roomId, { system: true, text: `${name} est parti`, ts: Date.now() });
        }
      }, 60000));
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Canapé lancé sur http://localhost:${PORT}`));
