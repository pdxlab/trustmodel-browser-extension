/**
 * TrustModel — Shadow AI traffic detection (v1.1)
 *
 * Observes outbound requests to a CURATED list of external AI platforms/services
 * only — never all browsing traffic. Builds a local Shadow-AI inventory of which
 * AI services the browser talks to and from which pages, so IT can see unsanctioned
 * AI use. Loaded into the service worker via importScripts().
 *
 * Privacy: request bodies are never read. We record the AI service, the page origin
 * that initiated the call, a hit count, and timestamps. Nothing leaves the browser
 * unless enterprise reporting is explicitly configured (see REPORTING).
 */

// ── Curated AI endpoints. Keep in sync with AI_HTTP_PATTERNS below ──
// Each entry: { id, service, category, host, app? } where host is tested against
// the request hostname. Match patterns (for the webRequest filter) are derived
// below. `app` is the chat web app's own hostname (TRUS-2698): time with that
// tab in front of the user counts as active time on the service. Services with
// no `app` (APIs) never get active time, and the company's other sites (blog,
// docs, API console) don't count.
const AI_SERVICES = [
  { id: "openai",      service: "OpenAI / ChatGPT",   category: "LLM API / chat", host: /(^|\.)openai\.com$|^chatgpt\.com$/, app: /^chatgpt\.com$|^chat\.openai\.com$/ },
  { id: "azure-openai",service: "Azure OpenAI",        category: "LLM API",        host: /\.openai\.azure\.com$/ },
  { id: "anthropic",   service: "Anthropic / Claude",  category: "LLM API / chat", host: /(^|\.)anthropic\.com$|^claude\.ai$/, app: /^claude\.ai$/ },
  { id: "google-ai",   service: "Google Gemini / Vertex", category: "LLM API / chat", host: /^generativelanguage\.googleapis\.com$|^aiplatform\.googleapis\.com$|^gemini\.google\.com$|^aistudio\.google\.com$/, app: /^gemini\.google\.com$|^aistudio\.google\.com$/ },
  { id: "xai",         service: "xAI / Grok",          category: "LLM API / chat", host: /(^|\.)x\.ai$|^grok\.com$/, app: /^grok\.com$/ },
  { id: "mistral",     service: "Mistral",             category: "LLM API",        host: /^api\.mistral\.ai$/ },
  { id: "cohere",      service: "Cohere",              category: "LLM API",        host: /^api\.cohere\.(ai|com)$/ },
  { id: "perplexity",  service: "Perplexity",          category: "AI search",      host: /(^|\.)perplexity\.ai$/, app: /^perplexity\.ai$/ },
  { id: "deepseek",    service: "DeepSeek",            category: "LLM API / chat", host: /(^|\.)deepseek\.com$/, app: /^chat\.deepseek\.com$/ },
  { id: "huggingface", service: "Hugging Face",        category: "Model host",     host: /(^|\.)huggingface\.co$/ },
  { id: "replicate",   service: "Replicate",           category: "Model host",     host: /^api\.replicate\.com$/ },
  { id: "together",    service: "Together AI",         category: "LLM API",        host: /^api\.together\.(xyz|ai)$/ },
  { id: "groq",        service: "Groq",                category: "LLM API",        host: /^api\.groq\.com$/ },
  { id: "copilot",     service: "GitHub Copilot",      category: "Coding AI",      host: /\.githubcopilot\.com$/ },
  { id: "ms-copilot",  service: "Microsoft Copilot",   category: "Assistant",      host: /^copilot\.microsoft\.com$/, app: /^copilot\.microsoft\.com$/ },
  { id: "elevenlabs",  service: "ElevenLabs",          category: "Voice AI",       host: /^api\.elevenlabs\.io$/ },
  { id: "stability",   service: "Stability AI",        category: "Image AI",       host: /^api\.stability\.ai$/ },
  { id: "character",   service: "Character.AI",        category: "Companion AI",   host: /(^|\.)character\.ai$/, app: /^character\.ai$/ },
  { id: "poe",         service: "Poe",                 category: "Chat aggregator",host: /(^|\.)poe\.com$/, app: /^poe\.com$/ },
];

// The webRequest filter: the only requests the extension observes. The manifest
// grants host access to all sites (TRUS-2621) because Chrome only reports a
// request when the extension has access to the page that made it too, so with
// access to the AI hosts alone, AI calls from any other site went unseen.
// "*://" matches http and https only, so WebSockets need their own wss:// patterns.
const AI_HTTP_PATTERNS = [
  "*://*.openai.com/*", "*://chatgpt.com/*", "*://*.openai.azure.com/*",
  "*://*.anthropic.com/*", "*://claude.ai/*",
  "*://generativelanguage.googleapis.com/*", "*://aiplatform.googleapis.com/*", "*://gemini.google.com/*", "*://aistudio.google.com/*",
  "*://*.x.ai/*", "*://grok.com/*", "*://api.mistral.ai/*", "*://api.cohere.ai/*", "*://api.cohere.com/*",
  "*://*.perplexity.ai/*", "*://*.deepseek.com/*", "*://*.huggingface.co/*",
  "*://api.replicate.com/*", "*://api.together.xyz/*", "*://api.together.ai/*", "*://api.groq.com/*",
  "*://*.githubcopilot.com/*", "*://copilot.microsoft.com/*", "*://api.elevenlabs.io/*",
  "*://api.stability.ai/*", "*://*.character.ai/*", "*://*.poe.com/*",
];
const AI_MATCH_PATTERNS = [...AI_HTTP_PATTERNS, ...AI_HTTP_PATTERNS.map((p) => p.replace("*://", "wss://"))];

function classifyAIRequest(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    for (const s of AI_SERVICES) if (s.host.test(host)) return s;
  } catch {}
  return null;
}

function pageOriginOf(initiator, documentUrl) {
  const raw = initiator || documentUrl || "";
  try { return new URL(raw).origin; } catch { return raw || "unknown"; }
}

// ── Local Shadow-AI inventory in chrome.storage.local ──
// Shape: { [serviceId]: { id, service, category, hits, activeSeconds, filesAttached, bytesAttached,
//                         largePastes, veryLargePastes, estimatedTokens, files: [{seq, name, size}],
//                         fileSeq, firstSeen, lastSeen, pages: {origin: count} } }
const SHADOW_KEY = "shadowAI";

// Every read-modify-write of the inventory runs one at a time (TRUS-2621).
// Each detection used to do its own get-then-set, so concurrent requests
// overwrote each other: 42 requests in a burst recorded 3 hits, and the org
// console is sent these hit counts.
let shadowQueue = Promise.resolve();

function updateShadow(change) {
  shadowQueue = shadowQueue.then(() => new Promise((done) => {
    chrome.storage.local.get([SHADOW_KEY], (res) => {
      chrome.storage.local.set({ [SHADOW_KEY]: change(res[SHADOW_KEY] || {}) }, done);
    });
  }));
  return shadowQueue;
}

function recordDetection(url, initiator, documentUrl) {
  const svc = classifyAIRequest(url);
  if (!svc) return;
  const origin = pageOriginOf(initiator, documentUrl);
  const now = Date.now();
  updateShadow((inv) => {
    const e = inv[svc.id] || { id: svc.id, service: svc.service, category: svc.category, hits: 0, firstSeen: now, pages: {} };
    e.hits += 1;
    e.lastSeen = now;
    if (origin && origin !== "unknown") e.pages[origin] = (e.pages[origin] || 0) + 1;
    inv[svc.id] = e;
    return inv;
  });
}

// ── Active time (TRUS-2698) ──
// A request count says how chatty an app's page is, not how much it was used: a
// Gemini tab left open makes hundreds of background calls. Once a minute, if
// the user wasn't idle and the focused window's active tab is an AI app, that
// minute counts towards the app. Only the service and the seconds are kept.
const ACTIVE_TICK_SECONDS = 60;

function classifyAIApp(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    for (const s of AI_SERVICES) if (s.app && s.app.test(host)) return s;
  } catch {}
  return null;
}

function recordActiveTime(svc, seconds) {
  const now = Date.now();
  return updateShadow((inv) => {
    const e = inv[svc.id] || { id: svc.id, service: svc.service, category: svc.category, hits: 0, firstSeen: now, pages: {} };
    e.activeSeconds = (e.activeSeconds || 0) + seconds;
    e.lastSeen = now;
    inv[svc.id] = e;
    return inv;
  });
}

// ── Files attached (TRUS-2698) ──
// content.js reports how many files the user picked, dragged in or pasted on an
// AI chat app, their total size, and each file's name and size; never types or
// contents. The page is classified here from the sender, never from what the
// page claims. Names are kept only while connected and with detailed
// monitoring on (the caller passes none otherwise), in a short per-app queue
// until a report carries them.
const MAX_FILES_PER_ATTACH = 100;
const MAX_BYTES_PER_ATTACH = 2 ** 33; // 8 GiB
const MAX_FILE_NAME = 255;
const MAX_PENDING_FILE_NAMES = 200; // per app; the oldest go first

const clampBytes = (value) => Math.min(Math.max(0, Math.floor(Number(value) || 0)), MAX_BYTES_PER_ATTACH);

// The base name only: never a path (a page can build a File with any name).
function cleanFileName(name) {
  return String(name || "").split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, MAX_FILE_NAME);
}

function recordFilesAttached(svc, count, bytes, files) {
  const n = Math.min(Math.max(0, Math.floor(Number(count) || 0)), MAX_FILES_PER_ATTACH);
  if (!n) return Promise.resolve();
  const size = clampBytes(bytes);
  const named = (Array.isArray(files) ? files.slice(0, n) : [])
    .map((f) => ({ name: cleanFileName(f && f.name), size: clampBytes(f && f.size) }))
    .filter((f) => f.name);
  const now = Date.now();
  return updateShadow((inv) => {
    const e = inv[svc.id] || { id: svc.id, service: svc.service, category: svc.category, hits: 0, firstSeen: now, pages: {} };
    e.filesAttached = (e.filesAttached || 0) + n;
    e.bytesAttached = (e.bytesAttached || 0) + size;
    if (named.length) {
      let seq = e.fileSeq || 0;
      const queue = (e.files || []).concat(named.map((f) => ({ seq: ++seq, name: f.name, size: f.size })));
      e.fileSeq = seq;
      e.files = queue.slice(-MAX_PENDING_FILE_NAMES);
    }
    e.lastSeen = now;
    inv[svc.id] = e;
    return inv;
  });
}

// After a report: drop the names it carried. `reported` is the new watermark
// ({ [serviceId]: { fileSeq, firstSeen } }); an entry cleared and started again
// meanwhile (new firstSeen) keeps its names.
function forgetReportedFiles(reported) {
  return updateShadow((inv) => {
    for (const [id, mark] of Object.entries(reported || {})) {
      const e = inv[id];
      if (e && e.files && mark && mark.firstSeen === e.firstSeen) {
        e.files = e.files.filter((f) => f.seq > (mark.fileSeq || 0));
      }
    }
    return inv;
  });
}

// ── Estimated tokens sent (TRUS-2698, detailed monitoring) ──
// Only when the organization turned detailed monitoring on (the caller checks):
// content.js measures the length of the message in the app's message box when
// the user sends it, and passes only that number. ~4 characters per token.
const MAX_PROMPT_CHARS = 2000000;

function recordPromptSent(svc, chars) {
  const n = Math.min(Math.max(0, Math.floor(Number(chars) || 0)), MAX_PROMPT_CHARS);
  if (!n) return Promise.resolve();
  const now = Date.now();
  return updateShadow((inv) => {
    const e = inv[svc.id] || { id: svc.id, service: svc.service, category: svc.category, hits: 0, firstSeen: now, pages: {} };
    e.estimatedTokens = (e.estimatedTokens || 0) + Math.ceil(n / 4);
    e.lastSeen = now;
    inv[svc.id] = e;
    return inv;
  });
}

// When the organization ends the connection (a 401): names and token estimates
// are for the organization this browser was connected to; none of them go to
// the next one.
function forgetDetailedUsage() {
  return updateShadow((inv) => {
    for (const e of Object.values(inv)) {
      delete e.files;
      delete e.estimatedTokens;
    }
    return inv;
  });
}

// When the organization turns detailed monitoring off: the file names not yet
// reported are dropped (the count and size stay; fileSeq stays, so the next
// names, if it's turned on again, are still new to the watermark).
function forgetPendingFileNames() {
  return updateShadow((inv) => {
    for (const e of Object.values(inv)) delete e.files;
    return inv;
  });
}

// ── Large text pastes (TRUS-2698) ──
// content.js reports a text paste of 1,000+ characters on an AI chat app as a
// size band only (veryLarge = 10,000+). The text and its exact length never
// reach here.
function recordLargePaste(svc, veryLarge) {
  const now = Date.now();
  return updateShadow((inv) => {
    const e = inv[svc.id] || { id: svc.id, service: svc.service, category: svc.category, hits: 0, firstSeen: now, pages: {} };
    e.largePastes = (e.largePastes || 0) + 1;
    if (veryLarge) e.veryLargePastes = (e.veryLargePastes || 0) + 1;
    e.lastSeen = now;
    inv[svc.id] = e;
    return inv;
  });
}

// Called by the "tm-active" alarm. Calls back with the service it counted the
// minute for, or null.
function tickActiveTime(cb) {
  const done = (svc) => cb && cb(svc ? svc.id : null);
  chrome.idle.queryState(ACTIVE_TICK_SECONDS, (state) => {
    if (state !== "active") return done(null); // idle or screen locked
    chrome.windows.getLastFocused({}, (win) => {
      // Chrome isn't the app the user is in: nothing in it is in front of them.
      if (chrome.runtime.lastError || !win || !win.focused) return done(null);
      chrome.tabs.query({ active: true, windowId: win.id }, (tabs) => {
        const svc = classifyAIApp((tabs && tabs[0] && tabs[0].url) || "");
        if (!svc) return done(null);
        recordActiveTime(svc, ACTIVE_TICK_SECONDS).then(() => done(svc));
      });
    });
  });
}

function getShadowAI(cb) {
  chrome.storage.local.get([SHADOW_KEY], (res) => {
    const inv = res[SHADOW_KEY] || {};
    const list = Object.values(inv).sort((a, b) => b.lastSeen - a.lastSeen);
    cb({
      services: list,
      serviceCount: list.length,
      totalHits: list.reduce((n, e) => n + e.hits, 0),
    });
  });
}

function clearShadowAI(cb) {
  // Queued too, so a detection already in flight can't write the old
  // inventory back over the cleared one.
  updateShadow(() => ({})).then(() => cb && cb({ ok: true }));
}
