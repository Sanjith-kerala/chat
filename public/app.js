const state = {
  sessionId: null,
  lastEventId: 0,
  status: "idle",
  pollStopped: false,
  typingTimer: null,
  typingClearTimer: null
};

const els = {
  topic: document.querySelector("#topic"),
  startBtn: document.querySelector("#startBtn"),
  nextBtn: document.querySelector("#nextBtn"),
  leaveBtn: document.querySelector("#leaveBtn"),
  statusDot: document.querySelector("#statusDot"),
  statusText: document.querySelector("#statusText"),
  topicBadge: document.querySelector("#topicBadge"),
  messages: document.querySelector("#messages"),
  typing: document.querySelector("#typing"),
  composer: document.querySelector("#composer"),
  messageInput: document.querySelector("#messageInput"),
  sendBtn: document.querySelector("#sendBtn"),
  guardrail: document.querySelector("#guardrail")
};

const personalInfoPattern = new RegExp(
  [
    "\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b",
    "\\b(?:\\+?\\d[\\s().-]*){8,}\\b",
    "\\b(?:https?:\\/\\/|www\\.)\\S+",
    "(?:^|\\s)@[a-z0-9_.]{3,}",
    "\\b(?:instagram|insta|snapchat|snap|telegram|whatsapp|discord)\\b"
  ].join("|"),
  "i"
);

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

async function init() {
  const data = await api("/api/session", { method: "POST", body: "{}" });
  state.sessionId = data.sessionId;
  setStatus("idle");
  poll();
}

async function poll() {
  if (state.pollStopped || !state.sessionId) return;
  try {
    const data = await api(`/api/events?sessionId=${encodeURIComponent(state.sessionId)}&after=${state.lastEventId}`);
    for (const event of data.events) handleEvent(event);
  } catch (error) {
    addSystem(`Connection hiccup: ${error.message}`);
    await wait(1600);
  }
  poll();
}

function handleEvent(event) {
  state.lastEventId = Math.max(state.lastEventId, event.id);

  if (event.type === "waiting") {
    setStatus("waiting", event.topic);
    clearMessages();
    addSystem(`Looking for someone who wants to talk about ${labelForTopic(event.topic)}.`);
  }

  if (event.type === "matched") {
    setStatus("connected", event.topic);
    clearMessages();
    addSystem("You are connected with a stranger. Keep it kind and anonymous.");
    els.messageInput.focus();
  }

  if (event.type === "message") {
    addMessage(event.from, event.text);
    clearTyping();
  }

  if (event.type === "typing") {
    showTyping();
  }

  if (event.type === "blocked") {
    addMessage("blocked", event.reason);
  }

  if (event.type === "peer-left") {
    setStatus("idle");
    addSystem("The stranger left. You can find someone new.");
  }

  if (event.type === "idle") {
    setStatus("idle");
  }
}

function setStatus(status, topic = els.topic.value) {
  state.status = status;
  els.statusDot.className = `status-dot ${status === "waiting" ? "waiting" : status === "connected" ? "connected" : ""}`;
  els.topicBadge.textContent = labelForTopic(topic);

  const connected = status === "connected";
  const waiting = status === "waiting";
  els.statusText.textContent = connected ? "Connected" : waiting ? "Searching" : "Offline";
  els.startBtn.disabled = waiting || connected;
  els.nextBtn.disabled = !connected && !waiting;
  els.leaveBtn.disabled = !connected && !waiting;
  els.messageInput.disabled = !connected;
  els.sendBtn.disabled = !connected || !els.messageInput.value.trim();
}

function clearMessages() {
  els.messages.innerHTML = "";
}

function addSystem(text) {
  addMessage("system", text);
}

function addMessage(type, text) {
  const empty = els.messages.querySelector(".empty-state");
  if (empty) empty.remove();

  const bubble = document.createElement("div");
  bubble.className = `bubble ${type}`;
  bubble.textContent = text;
  els.messages.appendChild(bubble);
  els.messages.scrollTop = els.messages.scrollHeight;
}

function showTyping() {
  els.typing.textContent = "Stranger is typing...";
  window.clearTimeout(state.typingClearTimer);
  state.typingClearTimer = window.setTimeout(clearTyping, 1300);
}

function clearTyping() {
  els.typing.textContent = "";
}

function labelForTopic(topic) {
  return String(topic || "anything").charAt(0).toUpperCase() + String(topic || "anything").slice(1);
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function startChat() {
  setStatus("waiting", els.topic.value);
  await api("/api/start", {
    method: "POST",
    body: JSON.stringify({ sessionId: state.sessionId, topic: els.topic.value })
  });
}

async function leaveChat() {
  await api("/api/leave", {
    method: "POST",
    body: JSON.stringify({ sessionId: state.sessionId })
  });
  setStatus("idle");
  addSystem("You left the chat.");
}

els.startBtn.addEventListener("click", () => {
  startChat().catch((error) => addSystem(error.message));
});

els.nextBtn.addEventListener("click", () => {
  startChat().catch((error) => addSystem(error.message));
});

els.leaveBtn.addEventListener("click", () => {
  leaveChat().catch((error) => addSystem(error.message));
});

els.messageInput.addEventListener("input", () => {
  const text = els.messageInput.value;
  els.sendBtn.disabled = state.status !== "connected" || !text.trim();

  if (personalInfoPattern.test(text)) {
    els.guardrail.textContent = "That looks like personal contact information. It will be blocked.";
  } else {
    els.guardrail.textContent = "Emails, phone numbers, links, social handles, and chat app names are blocked before sending.";
  }

  window.clearTimeout(state.typingTimer);
  state.typingTimer = window.setTimeout(() => {
    if (state.status === "connected") {
      api("/api/typing", {
        method: "POST",
        body: JSON.stringify({ sessionId: state.sessionId })
      }).catch(() => {});
    }
  }, 180);
});

els.composer.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = els.messageInput.value.trim();
  if (!text) return;

  if (personalInfoPattern.test(text)) {
    addMessage("blocked", "Personal contact information is blocked before it leaves your browser.");
    return;
  }

  els.messageInput.value = "";
  els.sendBtn.disabled = true;

  try {
    await api("/api/send", {
      method: "POST",
      body: JSON.stringify({ sessionId: state.sessionId, text })
    });
  } catch (error) {
    addMessage("blocked", error.message);
  }
});

window.addEventListener("beforeunload", () => {
  state.pollStopped = true;
  navigator.sendBeacon(
    "/api/leave",
    new Blob([JSON.stringify({ sessionId: state.sessionId })], { type: "application/json" })
  );
});

init().catch((error) => {
  setStatus("idle");
  addSystem(`Could not start: ${error.message}`);
});
