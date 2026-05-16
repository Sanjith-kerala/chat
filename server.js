const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, "public");

const sessions = new Map();
const queue = [];
const rooms = new Map();

const PERSONAL_PATTERNS = [
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,
  /\b(?:\+?\d[\s().-]*){8,}\b/,
  /\b(?:https?:\/\/|www\.)\S+/i,
  /(?:^|\s)@[a-z0-9_.]{3,}/i,
  /\b(?:instagram|insta|snapchat|snap|telegram|whatsapp|discord)\b/i
];

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8"
};

function createSession() {
  const session = {
    id: crypto.randomUUID(),
    roomId: null,
    queueing: false,
    events: [],
    waiters: [],
    createdAt: Date.now(),
    lastSeen: Date.now()
  };
  sessions.set(session.id, session);
  return session;
}

function getSession(id) {
  if (!id || !sessions.has(id)) return null;
  const session = sessions.get(id);
  session.lastSeen = Date.now();
  return session;
}

function pushEvent(session, event) {
  const next = {
    id: session.events.length + 1,
    at: Date.now(),
    ...event
  };
  session.events.push(next);
  session.events = session.events.slice(-100);

  const waiters = session.waiters.splice(0);
  for (const waiter of waiters) {
    clearTimeout(waiter.timeout);
    sendJson(waiter.res, { events: [next] });
  }
}

function removeFromQueue(sessionId) {
  const index = queue.findIndex((item) => item.sessionId === sessionId);
  if (index !== -1) queue.splice(index, 1);
}

function canMatch(a, b) {
  return a.sessionId !== b.sessionId && (a.topic === "anything" || b.topic === "anything" || a.topic === b.topic);
}

function startMatching(session, topic) {
  leaveRoom(session, false);
  removeFromQueue(session.id);
  session.queueing = true;

  const normalizedTopic = normalizeTopic(topic);
  const matchIndex = queue.findIndex((candidate) => canMatch(candidate, { sessionId: session.id, topic: normalizedTopic }));

  if (matchIndex === -1) {
    queue.push({ sessionId: session.id, topic: normalizedTopic, since: Date.now() });
    pushEvent(session, { type: "waiting", topic: normalizedTopic });
    return;
  }

  const peerItem = queue.splice(matchIndex, 1)[0];
  const peer = getSession(peerItem.sessionId);
  if (!peer) {
    startMatching(session, normalizedTopic);
    return;
  }

  const room = {
    id: crypto.randomUUID(),
    members: [session.id, peer.id],
    topic: normalizedTopic === "anything" ? peerItem.topic : normalizedTopic,
    createdAt: Date.now()
  };
  rooms.set(room.id, room);

  session.roomId = room.id;
  peer.roomId = room.id;
  session.queueing = false;
  peer.queueing = false;

  pushEvent(session, { type: "matched", roomId: room.id, topic: room.topic });
  pushEvent(peer, { type: "matched", roomId: room.id, topic: room.topic });
}

function leaveRoom(session, notifyPeer = true) {
  removeFromQueue(session.id);
  session.queueing = false;

  if (!session.roomId) return;
  const room = rooms.get(session.roomId);
  session.roomId = null;

  if (!room) return;
  rooms.delete(room.id);

  if (!notifyPeer) return;
  for (const memberId of room.members) {
    if (memberId === session.id) continue;
    const peer = sessions.get(memberId);
    if (peer) {
      peer.roomId = null;
      pushEvent(peer, { type: "peer-left" });
    }
  }
}

function sendMessage(session, text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return { ok: false, error: "Message is empty." };
  if (clean.length > 500) return { ok: false, error: "Keep messages under 500 characters." };
  if (PERSONAL_PATTERNS.some((pattern) => pattern.test(clean))) {
    pushEvent(session, {
      type: "blocked",
      reason: "That looks like personal contact information, so it was not sent."
    });
    return { ok: false, error: "Personal contact information is blocked." };
  }
  if (!session.roomId || !rooms.has(session.roomId)) return { ok: false, error: "You are not connected yet." };

  const room = rooms.get(session.roomId);
  for (const memberId of room.members) {
    const member = sessions.get(memberId);
    if (!member) continue;
    pushEvent(member, {
      type: "message",
      from: memberId === session.id ? "me" : "stranger",
      text: clean
    });
  }
  return { ok: true };
}

function sendTyping(session) {
  if (!session.roomId || !rooms.has(session.roomId)) return;
  const room = rooms.get(session.roomId);
  for (const memberId of room.members) {
    if (memberId === session.id) continue;
    const peer = sessions.get(memberId);
    if (peer) pushEvent(peer, { type: "typing" });
  }
}

function normalizeTopic(topic) {
  const safe = String(topic || "anything").toLowerCase().replace(/[^a-z0-9 -]/g, "").trim();
  return ["anything", "music", "movies", "study", "games", "life"].includes(safe) ? safe : "anything";
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 16_384) {
        reject(new Error("Request body too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
  });
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = path.normalize(path.join(PUBLIC_DIR, requestedPath));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store"
    });
    res.end(data);
  });
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "POST" && url.pathname === "/api/session") {
      const session = createSession();
      sendJson(res, { sessionId: session.id });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/start") {
      const body = await parseBody(req);
      const session = getSession(body.sessionId);
      if (!session) return sendJson(res, { error: "Invalid session." }, 401);
      startMatching(session, body.topic);
      sendJson(res, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/send") {
      const body = await parseBody(req);
      const session = getSession(body.sessionId);
      if (!session) return sendJson(res, { error: "Invalid session." }, 401);
      const result = sendMessage(session, body.text);
      sendJson(res, result, result.ok ? 200 : 400);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/typing") {
      const body = await parseBody(req);
      const session = getSession(body.sessionId);
      if (!session) return sendJson(res, { error: "Invalid session." }, 401);
      sendTyping(session);
      sendJson(res, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/leave") {
      const body = await parseBody(req);
      const session = getSession(body.sessionId);
      if (!session) return sendJson(res, { error: "Invalid session." }, 401);
      leaveRoom(session);
      pushEvent(session, { type: "idle" });
      sendJson(res, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      const session = getSession(url.searchParams.get("sessionId"));
      if (!session) return sendJson(res, { error: "Invalid session." }, 401);
      const after = Number(url.searchParams.get("after") || 0);
      const events = session.events.filter((event) => event.id > after);
      if (events.length) return sendJson(res, { events });

      const timeout = setTimeout(() => {
        session.waiters = session.waiters.filter((waiter) => waiter.res !== res);
        sendJson(res, { events: [] });
      }, 25_000);

      session.waiters.push({ res, timeout });
      req.on("close", () => {
        clearTimeout(timeout);
        session.waiters = session.waiters.filter((waiter) => waiter.res !== res);
      });
      return;
    }

    sendJson(res, { error: "Not found." }, 404);
  } catch (error) {
    sendJson(res, { error: error.message || "Something went wrong." }, 500);
  }
}

function sweepInactiveSessions() {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const session of sessions.values()) {
    if (session.lastSeen >= cutoff) continue;
    leaveRoom(session);
    removeFromQueue(session.id);
    sessions.delete(session.id);
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    handleApi(req, res);
    return;
  }
  serveStatic(req, res);
});

setInterval(sweepInactiveSessions, 60_000).unref();

server.listen(PORT, () => {
  console.log(`Anonymous chat running at http://localhost:${PORT}`);
});
