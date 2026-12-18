// WatchTogether sync server.
// Holds one room state per room code and rebroadcasts every change to its members.
// Protocol (JSON messages, see README):
//   client -> server : join, action (play/pause/seek/load), sync (host heartbeat), chat
//   server -> client : joined, members, state, chat

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;

/** @type {Map<string, {hostId: string, members: Map<string, {ws: WebSocket, name: string}>, state: RoomState}>} */
const rooms = new Map();

const initialState = () => ({ url: null, position: 0, isPlaying: false, ts: Date.now() });

// Plain HTTP responder so hosting platforms (Render etc.) can health-check this service;
// actual traffic arrives as WebSocket upgrades, handled below.
const httpServer = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('WatchTogether sync server is running\n');
});

const wss = new WebSocketServer({ server: httpServer });

let nextId = 1;

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, exceptId = null) {
  for (const [id, m] of room.members) {
    if (id !== exceptId) send(m.ws, obj);
  }
}

function publicMembers(room) {
  return [...room.members.entries()].map(([id, m]) => ({ id, name: m.name }));
}

function electHostIfNeeded(room) {
  if (!room.members.has(room.hostId)) {
    room.hostId = room.members.keys().next().value ?? null;
  }
}

// explicit=true marks user actions (play/pause/seek/load) that followers must apply exactly;
// heartbeat updates (explicit=false) are only applied when a follower has drifted.
function stateMessage(room, origin, explicit = true) {
  return { type: 'state', state: room.state, hostId: room.hostId, origin, explicit };
}

function handleAction(room, msg, origin) {
  const s = room.state;
  switch (msg.action) {
    case 'play':
      s.isPlaying = true;
      if (typeof msg.position === 'number') s.position = msg.position;
      break;
    case 'pause':
      s.isPlaying = false;
      if (typeof msg.position === 'number') s.position = msg.position;
      break;
    case 'seek':
      if (typeof msg.position === 'number') s.position = Math.max(0, msg.position);
      break;
    case 'load':
      s.url = String(msg.url || '');
      s.position = 0;
      s.isPlaying = false;
      break;
    default:
      return;
  }
  s.ts = Date.now();
  broadcast(room, stateMessage(room, origin));
}

function join(ws, id, msg) {
  const code = String(msg.room || '').trim().toUpperCase().slice(0, 12);
  const name = String(msg.name || 'İzleyici').slice(0, 24);
  if (!code) return send(ws, { type: 'error', message: 'Oda kodu gerekli' });

  let room = rooms.get(code);
  if (!room) {
    room = { hostId: null, members: new Map(), state: initialState() };
    rooms.set(code, room);
  }

  // Same socket reconnecting: drop previous membership first
  for (const r of rooms.values()) {
    if (r.members.has(id)) {
      r.members.delete(id);
      electHostIfNeeded(r);
      broadcast(r, { type: 'members', members: publicMembers(r), hostId: r.hostId });
    }
  }

  room.members.set(id, { ws, name });
  electHostIfNeeded(room);

  ws.roomCode = code;
  ws.userId = id;

  send(ws, {
    type: 'joined',
    userId: id,
    room: code,
    hostId: room.hostId,
    state: room.state,
    members: publicMembers(room),
  });
  broadcast(room, { type: 'members', members: publicMembers(room), hostId: room.hostId }, id);
  // So the newcomer immediately matches everyone else's playback
  if (room.members.size > 1) send(ws, stateMessage(room, room.hostId));
}

function leave(ws) {
  const code = ws.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  if (!room) return;

  room.members.delete(ws.userId);
  ws.roomCode = null;

  if (room.members.size === 0) {
    rooms.delete(code);
    return;
  }
  electHostIfNeeded(room);
  broadcast(room, { type: 'members', members: publicMembers(room), hostId: room.hostId });
  broadcast(room, stateMessage(room, room.hostId));
}

wss.on('connection', (ws) => {
  const id = `u${nextId++}`;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'join') return join(ws, id, msg);

    const room = rooms.get(ws.roomCode);
    if (!room || !room.members.has(id)) {
      return send(ws, { type: 'error', message: 'Önce bir odaya katıl' });
    }

    switch (msg.type) {
      case 'action':
        return handleAction(room, msg, id);

      // Host heartbeat: fine-grained position so followers can correct drift
      case 'sync':
        if (id !== room.hostId) return;
        if (typeof msg.position === 'number') room.state.position = Math.max(0, msg.position);
        room.state.isPlaying = !!msg.isPlaying;
        room.state.ts = Date.now();
        return broadcast(room, stateMessage(room, id, false), id);

      case 'chat':
        if (typeof msg.text !== 'string' || !msg.text.trim()) return;
        return broadcast(room, {
          type: 'chat',
          from: id,
          name: room.members.get(id).name,
          text: msg.text.slice(0, 500),
          ts: Date.now(),
        });

      default:
        return undefined;
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

// Drop dead connections
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

httpServer.listen(PORT, () => {
  console.log(`WatchTogether sync server listening on :${PORT}`);
});
