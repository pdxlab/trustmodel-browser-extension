/**
 * TrustModel — Workspace enrollment + reporting (v1.3, TRUS-2535)
 *
 * Turns the local-only Shadow-AI inventory into an org report when (and only
 * when) the extension is enrolled to a workspace. Two enrollment paths, one
 * connected behavior:
 *   • Managed (enterprise): IT pushes an ingest token via chrome.storage.managed
 *     — zero clicks.
 *   • Self-serve: the employee pastes the invite code from their email and we
 *     exchange it at /workforce/connect/ for an ingest token.
 *
 * Until enrolled, nothing is transmitted (the public listing stays local-only).
 * Loaded into the service worker via importScripts() AFTER ai-detect.js, whose
 * AI_SERVICES / SHADOW_KEY globals this reuses.
 */

const DEFAULT_API_BASE = "https://api.trustmodel.ai";
// detailedMonitoring: the organization turned on detailed monitoring (estimated
// tokens sent); the server says so on connect and in every report's reply.
const ENROLL_KEY = "tmEnroll"; // { ingestToken, apiBase, email, org, orgName, needsReconnect, detailedMonitoring }
// The watermark: { [serviceId]: { hits, activeSeconds, filesAttached,
// bytesAttached, largePastes, veryLargePastes, estimatedTokens, fileSeq, firstSeen } } — what has been
// reported so far for that inventory entry (fileSeq: the last file name sent).
// Older versions stored a bare number (hits only).
const SENT_KEY = "shadowAISent";

// Canonical destination host per AI service, chosen to match the backend
// catalog (shadow_ai.ai_catalog). Services the backend doesn't catalog are
// still sent and simply ignored server-side.
const REPORT_HOST = {
  openai: "chatgpt.com",
  "azure-openai": "openai.azure.com",
  anthropic: "claude.ai",
  "google-ai": "gemini.google.com",
  xai: "grok.com",
  mistral: "api.mistral.ai",
  cohere: "api.cohere.com",
  perplexity: "perplexity.ai",
  deepseek: "chat.deepseek.com",
  huggingface: "api-inference.huggingface.co",
  replicate: "api.replicate.com",
  together: "api.together.xyz",
  groq: "api.groq.com",
  copilot: "api.githubcopilot.com",
  "ms-copilot": "copilot.microsoft.com",
  elevenlabs: "api.elevenlabs.io",
  stability: "api.stability.ai",
  character: "character.ai",
  poe: "poe.com",
};

function getEnrollment(cb) {
  chrome.storage.local.get([ENROLL_KEY], (res) => cb(res[ENROLL_KEY] || null));
}

function saveEnrollment(enr, cb) {
  chrome.storage.local.set({ [ENROLL_KEY]: enr }, () => cb && cb(enr));
}

// Connected and reporting (TRUS-2698); file names also need detailed monitoring.
function isReporting(enr) {
  return !!(enr && enr.ingestToken && !enr.needsReconnect);
}

// cb(true) when connected and the organization turned detailed monitoring on.
function detailedMonitoringOn(cb) {
  getEnrollment((enr) => cb(isReporting(enr) && enr.detailedMonitoring === true));
}

// Record what the server said about detailed monitoring, on the enrollment it
// was said for: one disconnected (or replaced) meanwhile is left alone. Turned
// off: the file names not yet reported are dropped too.
function rememberDetailed(sentWith, on, cb) {
  getEnrollment((cur) => {
    if (!cur || cur.ingestToken !== sentWith.ingestToken || !!cur.detailedMonitoring === on) {
      cb && cb();
      return;
    }
    saveEnrollment({ ...cur, detailedMonitoring: on }, () => {
      if (on) return cb && cb();
      forgetPendingFileNames().catch(() => {}).then(() => cb && cb());
    });
  });
}

// Enterprise: adopt an ingest token pushed by IT via managed storage. Does not
// overwrite an existing self-serve enrollment.
function applyManagedConfig(cb) {
  if (!chrome.storage.managed) {
    cb && cb(false);
    return;
  }
  chrome.storage.managed.get(null, (mc) => {
    if (chrome.runtime.lastError || !mc || !mc.ingest_token) {
      cb && cb(false);
      return;
    }
    getEnrollment((existing) => {
      // Keep an existing enrollment, unless the server refused it (401) and IT
      // has since pushed a different token (TRUS-2622).
      const replaceRefused =
        existing && existing.needsReconnect && existing.ingestToken !== mc.ingest_token;
      if (existing && existing.ingestToken && !replaceRefused) {
        cb && cb(false);
        return;
      }
      saveEnrollment(
        {
          ingestToken: mc.ingest_token,
          apiBase: mc.api_base || DEFAULT_API_BASE,
          email: mc.email || "",
          org: mc.org_id || "",
          managed: true,
        },
        () => cb && cb(true),
      );
    });
  });
}

// Self-serve: exchange the one-time invite code for a long-lived ingest token.
function connectWithInvite(inviteCode, apiBase, cb) {
  const base = apiBase || DEFAULT_API_BASE;
  const code = (inviteCode || "").trim();
  if (!code) {
    cb && cb({ ok: false, error: "Enter your invite code." });
    return;
  }
  fetch(`${base}/api/v1/shadow-ai/workforce/connect/`, {
    credentials: "omit", // no trustmodel.ai cookies (TRUS-2617)
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invite_token: code }),
  })
    .then(async (r) => {
      if (!r.ok) throw new Error(r.status === 401 ? "Invalid or expired invite code." : `Connect failed (${r.status}).`);
      const d = await r.json();
      const enr = {
        ingestToken: d.ingest_token,
        apiBase: base,
        email: d.email,
        org: d.organization_id,
        orgName: d.organization_name || "", // shown instead of the UUID (TRUS-2622)
        detailedMonitoring: d.detailed_monitoring === true, // TRUS-2698
      };
      saveEnrollment(enr, () => {
        cb && cb({ ok: true, enr });
        transmitNow(() => {}); // report whatever is already in the inventory
      });
    })
    .catch((e) => cb && cb({ ok: false, error: String(e.message || e) }));
}

// The hits already reported for this inventory entry (TRUS-2622). "Clear"
// starts new entries (new firstSeen), whose hits are reported from 0: the old
// total used to stay as the watermark, so nothing was reported after a clear.
function reportedSoFar(prev, e) {
  if (typeof prev === "number") return prev <= (e.hits || 0) ? prev : 0; // older versions
  return prev && prev.firstSeen === e.firstSeen ? prev.hits : 0;
}

// How much of a counter (activeSeconds, filesAttached, bytesAttached,
// largePastes, veryLargePastes, estimatedTokens, fileSeq; TRUS-2698) was already reported. Watermarks
// from before a counter existed hold none of it, so all of it is new.
function counterReportedSoFar(prev, e, key) {
  return prev && typeof prev === "object" && prev.firstSeen === e.firstSeen ? prev[key] || 0 : 0;
}

// After a 401 the token estimates are dropped (forgetDetailedUsage), so their
// watermark goes back to 0 too: otherwise new tokens stay under the old
// organization's total and are never reported. Calls, active time and file
// counts keep theirs, so only use after the 401 goes to the next organization.
// Runs inside transmitOnce, so no other report writes the watermark meanwhile.
function forgetTokenWatermark(cb) {
  chrome.storage.local.get([SENT_KEY], (res) => {
    const sent = res[SENT_KEY] || {};
    for (const mark of Object.values(sent)) {
      if (mark && typeof mark === "object") mark.estimatedTokens = 0;
    }
    chrome.storage.local.set({ [SENT_KEY]: sent }, () => cb && cb());
  });
}

// File names per observation (the server's cap too); the rest go next time.
const MAX_FILE_NAMES_PER_REPORT = 100;
// A report that hasn't answered by then is given up (and retried next time),
// so it can't hold up the ones queued behind it.
const REPORT_TIMEOUT_MS = 60000;

// One report at a time (TRUS-2698): two overlapping ones (the alarm and "Report
// now") both read the same watermark and sent the same delta twice. Each now
// starts after the previous one has stored its watermark.
let transmitQueue = Promise.resolve();

function transmitNow(cb) {
  transmitQueue = transmitQueue.then(() => new Promise((done) => {
    transmitOnce((result) => {
      done();
      cb && cb(result);
    });
  }));
}

// Send the DELTA per AI host since the last successful report (calls, active
// time, files attached and their bytes, pastes, estimated tokens) and the file
// names not yet sent, so the backend (which sums) never double-counts. A
// report may carry no new calls (count 0). The watermark only advances on a
// 2xx, so a failed/queued send is retried whole next time.
function transmitOnce(cb) {
  getEnrollment((enr) => {
    if (!enr || !enr.ingestToken) {
      cb && cb({ skipped: "not_enrolled" });
      return;
    }
    if (enr.needsReconnect) {
      // The server refused this token; don't retry it every 15 min (TRUS-2622).
      cb && cb({ skipped: "reconnect_needed" });
      return;
    }
    chrome.storage.local.get([SHADOW_KEY, SENT_KEY], (res) => {
      const inv = res[SHADOW_KEY] || {};
      const sent = res[SENT_KEY] || {};
      const now = new Date().toISOString();
      const observations = [];
      const nextSent = { ...sent };
      for (const e of Object.values(inv)) {
        const host = REPORT_HOST[e.id];
        if (!host) continue;
        const prev = sent[e.id];
        const delta = Math.max(0, (e.hits || 0) - reportedSoFar(prev, e));
        const more = (key) => Math.max(0, (e[key] || 0) - counterReportedSoFar(prev, e, key));
        const activeDelta = more("activeSeconds");
        const filesDelta = more("filesAttached");
        const bytesDelta = more("bytesAttached");
        const pastesDelta = more("largePastes");
        const hugeDelta = more("veryLargePastes");
        const tokensDelta = more("estimatedTokens");
        const namesFrom = counterReportedSoFar(prev, e, "fileSeq");
        const names = (e.files || []).filter((f) => f.seq > namesFrom).slice(0, MAX_FILE_NAMES_PER_REPORT);
        if (delta > 0 || activeDelta > 0 || filesDelta > 0 || pastesDelta > 0 || tokensDelta > 0 || names.length) {
          const obs = {
            host, observed_at: now, count: delta, active_seconds: activeDelta,
            files_attached: filesDelta, bytes_out: bytesDelta,
            large_pastes: pastesDelta, very_large_pastes: hugeDelta,
          };
          if (names.length) obs.files = names.map((f) => ({ name: f.name, size: f.size }));
          if (tokensDelta > 0) obs.estimated_tokens = tokensDelta;
          observations.push(obs);
          nextSent[e.id] = {
            hits: e.hits || 0, activeSeconds: e.activeSeconds || 0,
            filesAttached: e.filesAttached || 0, bytesAttached: e.bytesAttached || 0,
            largePastes: e.largePastes || 0, veryLargePastes: e.veryLargePastes || 0,
            estimatedTokens: e.estimatedTokens || 0,
            fileSeq: names.length ? names[names.length - 1].seq : namesFrom,
            firstSeen: e.firstSeen,
          };
        }
      }
      if (observations.length === 0) {
        cb && cb({ sent: 0 });
        return;
      }
      fetch(`${enr.apiBase}/api/v1/shadow-ai/endpoint/observations/`, {
        credentials: "omit", // the Bearer token is the only credential (TRUS-2617)
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${enr.ingestToken}`,
        },
        body: JSON.stringify({ observations }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(REPORT_TIMEOUT_MS) : undefined,
      })
        .then(async (r) => {
          if (r.status === 401) {
            // Token revoked or rotated (member removed, re-invited): stop and
            // say so in the popup instead of "Reporting to …" (TRUS-2622).
            // This is now the only way a connection ends, so the file names
            // and token estimates not yet reported to this organization are
            // dropped here: none of them go to the next one (TRUS-2698).
            saveEnrollment({ ...enr, needsReconnect: true }, () =>
              forgetDetailedUsage().catch(() => {}).then(() =>
                forgetTokenWatermark(() => cb && cb({ error: "ingest 401", reconnectNeeded: true })),
              ),
            );
            return;
          }
          if (!r.ok) throw new Error(`ingest ${r.status}`);
          let reply = null;
          try { reply = await r.json(); } catch {}
          // This runs in a storage callback, outside the fetch chain: a failure
          // to forget the sent names must still answer cb, or every report
          // queued behind this one waits until the service worker restarts.
          chrome.storage.local.set({ [SENT_KEY]: nextSent }, () =>
            forgetReportedFiles(nextSent).catch(() => {}).then(() =>
              rememberDetailed(enr, !!(reply && reply.detailed_monitoring === true), () =>
                cb && cb({ sent: observations.length }),
              ),
            ),
          );
        })
        .catch((e) => cb && cb({ error: String(e.message || e) }));
    });
  });
}
