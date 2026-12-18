// WatchTogether web client (PC/browser).
// Speaks the exact same protocol as the Android app's SyncClient, so phones and
// browsers can share one room interchangeably:
//   -> join / action(play|pause|seek|load) / sync(host heartbeat) / chat
//   <- joined / members / state / chat / error

const DRIFT_TOLERANCE_MS = 1500;
const HEARTBEAT_MS = 5000;
const CHAT_LIMIT = 200;

const $ = (id) => document.getElementById(id);

const el = {
  serverUrl: $("server-url"),
  name: $("name"),
  room: $("room"),
  joinBtn: $("join-btn"),
  joinError: $("join-error"),
  joinSection: $("join"),
  roomSection: $("room"),
  connDot: $("conn-dot"),
  roleLabel: $("role-label"),
  membersLabel: $("members-label"),
  leaveBtn: $("leave-btn"),
  video: $("video"),
  urlInput: $("url-input"),
  loadBtn: $("load-btn"),
  roomError: $("room-error"),
  chatLog: $("chat-log"),
  chatInput: $("chat-input"),
  chatSend: $("chat-send"),
};

// Prefill the server field with this page's own origin when it's served over http(s) —
// the common case is opening the Render URL directly, so only name + room are needed.
if (location.protocol.startsWith("http")) {
  const scheme = location.protocol === "https:" ? "wss://" : "ws://";
  el.serverUrl.value = scheme + location.host;
}
el.name.value = localStorage.getItem("wt_name") || "";
el.room.value = localStorage.getItem("wt_room") || "";

let ws = null;
let selfId = null;
let hostId = null;
let members = [];
let currentUrl = "";
let hls = null; // active hls.js instance, if any
let applyingRemote = false; // suppress local-action messages while we apply a remote state
let heartbeatTimer = null;

function isHost() {
  return selfId !== null && selfId === hostId;
}

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

// ---- Join / connect --------------------------------------------------------------------------

el.joinBtn.addEventListener("click", join);
[el.serverUrl, el.name, el.room].forEach((input) =>
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") join(); }),
);

function join() {
  const server = el.serverUrl.value.trim();
  const room = el.room.value.trim().toUpperCase().slice(0, 12);
  const name = el.name.value.trim() || "İzleyici";
  el.joinError.textContent = "";

  if (!server) { el.joinError.textContent = "Sunucu adresi gerekli"; return; }
  if (!room) { el.joinError.textContent = "Oda kodu gerekli"; return; }

  localStorage.setItem("wt_name", name);
  localStorage.setItem("wt_room", room);

  const url = /^wss?:\/\//.test(server) ? server : "ws://" + server;

  el.joinBtn.disabled = true;
  el.joinBtn.textContent = "Bağlanıyor…";

  try {
    ws = new WebSocket(url);
  } catch (err) {
    el.joinError.textContent = "Geçersiz sunucu adresi";
    resetJoinButton();
    return;
  }

  ws.addEventListener("open", () => {
    send({ type: "join", room, name });
  });
  ws.addEventListener("message", (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleMessage(msg);
  });
  ws.addEventListener("close", () => {
    setConnected(false);
    resetJoinButton();
  });
  ws.addEventListener("error", () => {
    el.joinError.textContent = "Bağlantı hatası — adresi kontrol et";
  });
}

function resetJoinButton() {
  el.joinBtn.disabled = false;
  el.joinBtn.textContent = "Odaya katıl";
}

function setConnected(connected) {
  el.connDot.classList.toggle("on", connected);
}

el.leaveBtn.addEventListener("click", () => {
  if (ws) ws.close();
  stopHeartbeat();
  selfId = hostId = null;
  members = [];
  currentUrl = "";
  el.video.pause();
  el.video.removeAttribute("src");
  el.video.load();
  el.chatLog.innerHTML = "";
  el.roomSection.classList.add("hidden");
  el.joinSection.classList.remove("hidden");
  resetJoinButton();
});

// ---- Incoming protocol messages ---------------------------------------------------------------

function handleMessage(msg) {
  switch (msg.type) {
    case "joined":
      selfId = msg.userId;
      hostId = msg.hostId;
      members = msg.members || [];
      enterRoom();
      applyState(msg.state, true);
      break;

    case "members":
      hostId = msg.hostId;
      members = msg.members || [];
      updateTopbar();
      break;

    case "state":
      if (msg.hostId) hostId = msg.hostId;
      if (msg.origin !== selfId) applyState(msg.state, msg.explicit !== false);
      updateTopbar();
      break;

    case "chat":
      addChatLine(msg.name, msg.text, msg.from === selfId);
      break;

    case "error":
      el.roomError.textContent = msg.message || "Hata";
      break;
  }
}

function enterRoom() {
  setConnected(true);
  el.joinSection.classList.add("hidden");
  el.roomSection.classList.remove("hidden");
  updateTopbar();
  startHeartbeat();
}

function updateTopbar() {
  el.roleLabel.textContent = isHost() ? "Host" : "Misafir";
  el.membersLabel.textContent = members.map((m) => m.name).join(", ");
}

// ---- Video control (local actions) -------------------------------------------------------------

el.video.addEventListener("play", () => { if (!applyingRemote) send({ type: "action", action: "play", position: el.video.currentTime }); });
el.video.addEventListener("pause", () => { if (!applyingRemote) send({ type: "action", action: "pause", position: el.video.currentTime }); });
el.video.addEventListener("seeked", () => { if (!applyingRemote) send({ type: "action", action: "seek", position: el.video.currentTime }); });

el.loadBtn.addEventListener("click", () => loadUrl(el.urlInput.value));
el.urlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") loadUrl(el.urlInput.value); });

function loadUrl(rawUrl) {
  const url = rawUrl.trim();
  if (!url) return;
  el.roomError.textContent = "";
  setVideoSource(url);
  currentUrl = url;
  send({ type: "action", action: "load", url });
}

function setVideoSource(url) {
  if (hls) { hls.destroy(); hls = null; }

  if (url.endsWith(".m3u8") && window.Hls && window.Hls.isSupported()) {
    hls = new window.Hls();
    hls.loadSource(url);
    hls.attachMedia(el.video);
  } else {
    el.video.src = url;
  }
  el.video.load();
}

// ---- Remote state reconciliation ---------------------------------------------------------------
//
// explicit=true (user action): apply position exactly.
// explicit=false (host heartbeat): only correct if drift exceeds the tolerance, so playback
// doesn't stutter from constant micro-seeks.

function applyState(remote, explicit) {
  if (!remote) return;
  const url = remote.url || "";
  const targetMs = (remote.position || 0) * 1000;
  const shouldPlay = !!remote.isPlaying;

  applyingRemote = true;
  try {
    if (!url) {
      el.video.pause();
      el.video.removeAttribute("src");
      el.video.load();
      currentUrl = "";
      el.urlInput.value = "";
      return;
    }
    if (url !== currentUrl) {
      setVideoSource(url);
      currentUrl = url;
      el.urlInput.value = url;
    }

    const driftMs = Math.abs(el.video.currentTime * 1000 - targetMs);
    if (explicit || driftMs > DRIFT_TOLERANCE_MS) {
      el.video.currentTime = targetMs / 1000;
    }
    if (shouldPlay && el.video.paused) el.video.play().catch(() => {});
    if (!shouldPlay && !el.video.paused) el.video.pause();
  } finally {
    // Let the browser's own play/pause/seeked events (fired synchronously above) settle first.
    setTimeout(() => { applyingRemote = false; }, 0);
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (isHost() && !el.video.paused && currentUrl) {
      send({ type: "sync", position: el.video.currentTime, isPlaying: !el.video.paused });
    }
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// ---- Chat ----------------------------------------------------------------------------------------

el.chatSend.addEventListener("click", sendChat);
el.chatInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });

function sendChat() {
  const text = el.chatInput.value.trim();
  if (!text) return;
  send({ type: "chat", text });
  el.chatInput.value = "";
}

function addChatLine(name, text, mine) {
  const div = document.createElement("div");
  div.className = "chat-msg" + (mine ? " mine" : "");
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = name;
  div.appendChild(who);
  div.appendChild(document.createTextNode(text));
  el.chatLog.appendChild(div);

  const trimmed = el.chatLog.children.length - CHAT_LIMIT;
  for (let i = 0; i < trimmed; i++) el.chatLog.removeChild(el.chatLog.firstChild);

  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}
