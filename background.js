/**
 * TrustModel Safety Check — Background Service Worker
 *
 * Looks up the live TrustScore for the current site (TRUS-2549) and updates
 * the extension badge with the trust score color.
 */

// ── Shadow AI traffic detection (watches outbound calls to known AI platforms) ──
importScripts("ai-detect.js");
// ── Workspace enrollment + reporting (only transmits when enrolled) ──
importScripts("enroll.js");
// ── Public Suffix List, to look up registrable domains only (TRUS-2617) ──
importScripts("vendor/tldts/index.umd.min.js");

// ── Badge color logic ──

// The same bands and colours as the popup and the floating badge, cut where
// the backend grades (supply_chain/grading.py: A 90+, B 80-89, C 65-79,
// D 50-64, F <50). B started at 75 here, so a 78 (grade C, "Needs
// Attention") showed the blue of "Trustworthy" (TRUS-2623).
function getBadgeColor(score) {
  if (score >= 90) return "#22c55e"; // green  — Exemplary
  if (score >= 80) return "#3b82f6"; // blue   — Trustworthy
  if (score >= 65) return "#a3e635"; // lime   — Needs Attention
  if (score >= 50) return "#f59e0b"; // amber  — Use With Caution
  return "#ef4444"; // red — High Risk
}

function getBadgeText(score) {
  if (score >= 80) return "✓";
  if (score >= 65) return "~";
  if (score >= 50) return "!";
  return "✗";
}

// ── Live preliminary TrustScore for ANY site (TRUS-2549) ──
// Calls the public scan-on-demand oracle and caches per host. There is no
// offline fallback: a stale bundled score contradicted the live one (TRUS-2620).
const TM_API_BASE = "https://api.trustmodel.ai";
const SCORE_TTL_MS = 6 * 60 * 60 * 1000;
// "No score yet" is cached for a short while, so one page load (the tab
// listener and the content script both ask) and the next pages on the same
// site send one lookup, and a site scanned since is still picked up soon.
const NO_SCORE_TTL_MS = 10 * 60 * 1000;

function scoreTtl(entry) {
  return entry && entry.data ? SCORE_TTL_MS : NO_SCORE_TTL_MS;
}

// A lookup sends only the registrable domain (TRUS-2617): on acme.slack.com it
// asks for slack.com, so tenant subdomains, paths and queries never leave the
// device. Sites on shared hosting platforms (the PSL's private suffixes:
// github.io, vercel.app, pages.dev…) are not looked up at all: reducing them to
// the platform's domain would show, say, Vercel's score on anyone's
// *.vercel.app page, including a phishing page. Neither are IP addresses,
// localhost and hosts without a public suffix (intranet.corp, printer.local).
function siteDomain(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const p = tldts.parse(u.hostname, { allowPrivateDomains: true });
  if (!p.domain || p.isIp || !p.isIcann || p.isPrivate) return null;
  if (p.domain === "trustmodel.ai") return null;
  return p.domain;
}

function gradeTier(grade, verified) {
  // Maps API letter grade to the canonical tier labels published on trustmodel.ai/agentcert
  if (verified)      return "Verified";
  if (grade === "A") return "Exemplary";        // 90-100
  if (grade === "B") return "Trustworthy";      // 80-89
  if (grade === "C") return "Needs Attention";  // 65-79
  if (grade === "D") return "Use With Caution"; // 50-64
  if (grade === "F") return "High Risk";        // <50
  return "Preliminary";
}

const scoreInflight = {}; // domain → callbacks waiting on the same lookup

function fetchSiteScore(url, cb) {
  // Single source of truth: the same /v1/public/site-score/ endpoint used by
  // the supply-chain console and the Chrome extension preliminary scanner.
  // All three surfaces (toolbar badge, bottom-right badge, popup) call this
  // function, so they always return the same number from the same source.
  //
  // Cache strategy: API-sourced entries are cached for SCORE_TTL_MS (6h) —
  // identical to what the supply-chain console shows for the same domain.
  //
  // cb(data, status): data is null when there's no score; status is
  // "unavailable" when the API couldn't be reached or refused (429, 5xx,
  // timeout), so callers can say so instead of showing a number (TRUS-2620),
  // and "not_checked" when the vendor is Attested but no rated public scan
  // backs its answers, so there is no score to show (TRUS-2953).

  const domain = siteDomain(url);
  if (!domain) { cb(null); return; }

  const key = "score:" + domain;
  chrome.storage.local.get([key], (res) => {
    const cached = res[key];
    // Only serve cache if it came from the live API (source === "api")
    // and hasn't expired. Static-DB entries are never cached, so they
    // never block a fresh API fetch.
    if (cached && (cached.source === "api" || !cached.source) && Date.now() - cached.at < scoreTtl(cached)) {
      cb(cached.data, cached.notChecked ? "not_checked" : undefined);
      return; // cache hit — popup.js reads score:<host> directly, no extra write needed
    }

    // One request per domain at a time. The tab listener and the content
    // script both ask on every page load, and each used to send its own
    // request (TRUS-2617).
    if (scoreInflight[domain]) { scoreInflight[domain].push(cb); return; }
    const waiting = (scoreInflight[domain] = [cb]);

    fetch(`${TM_API_BASE}/v1/public/site-score/${encodeURIComponent(domain)}/`, {
      credentials: "omit", // never the user's trustmodel.ai cookies (TRUS-2617)
      signal: AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((j) => {
        let data;
        if (j && j.assessed && j.trust_score != null) {
          const verified = j.score_tier === "verified" || j.score_tier === "monitored";
          data = {
            name:        j.name || domain,
            score:       Math.round(Number(j.trust_score)), // 0-100 — supply-chain canonical
            grade:       j.grade || "",
            tier:        gradeTier(j.grade, verified),
            type:        "site",
            verified,
            preliminary: !verified,
            // Why the score is capped (a brand-new domain, an invalid certificate,
            // a lookalike name, a threat-list hit), shown under "Risks" (TRUS-2716).
            riskFindings: Array.isArray(j.risk) ? j.risk.slice(0, 5).map(String) : [],
          };
        } else {
          // Site is reachable but unassessed — no score to show
          data = null;
        }
        // TRUS-2953: Attested, but no rated public scan backs its answers. Still no
        // score anywhere (badge, page badge, popup); the popup says why.
        const notChecked = !data && !!(j && j.not_independently_checked);
        // Cache API result — this is the shared truth across all three surfaces.
        // "No score" is cached too, for NO_SCORE_TTL_MS (TRUS-2617).
        chrome.storage.local.set({ [key]: { at: Date.now(), source: "api", data, notChecked } });
        return [data, notChecked ? "not_checked" : undefined];
      })
      .catch(() => {
        // API unreachable, rate-limited or erroring: no number at all. The
        // bundled table used to stand in here with a different, stale score
        // (openai.com 89 "Highly Trusted" against a live 52/D) (TRUS-2620).
        return [null, "unavailable"];
      })
      .then(([data, status]) => {
        // Always runs, so a failed lookup never leaves the domain stuck in flight.
        delete scoreInflight[domain];
        waiting.forEach((f) => f(data, status));
      });
  });
}

// ── What the popup shows for each tab (TRUS-2620) ──
// The popup reads tab:<id> (it has no tabs permission). The entry used to
// outlive the page it was written for, so after navigating, the popup showed
// the previous site's score. Now it is removed when a new page starts loading
// or the tab closes, every result is recorded (including "no score" and
// "unavailable"), and a lookup that finishes after the tab has moved on is
// not recorded.
const tabNav = {}; // tabId → page loads seen; in memory, so lost on SW restart

function rememberTab(tabId, nav, url, data, status) {
  if (!tabId || tabNav[tabId] !== nav) return;
  chrome.storage.local.set({
    // domain: what was looked up, and what the popup's request form names.
    ["tab:" + tabId]: {
      data: data || null,
      url,
      domain: siteDomain(url),
      unavailable: status === "unavailable",
      notChecked: status === "not_checked",
    },
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  delete tabNav[tabId];
  chrome.storage.local.remove("tab:" + tabId);
});

// ── Update badge when tab changes ──

function paintBadge(tabId, data, status) {
  if (!tabId) return;
  if (data) {
    chrome.action.setBadgeText({ tabId, text: String(data.score) });
    chrome.action.setBadgeBackgroundColor({ tabId, color: getBadgeColor(data.score) });
    chrome.action.setTitle({ tabId, title: `TrustScore: ${data.score}/100 — ${data.tier}` });
  } else {
    chrome.action.setBadgeText({ tabId, text: "" });
    chrome.action.setTitle({
      tabId,
      title:
        status === "not_checked"
          ? "TrustModel Safety Check — Not independently checked"
          : "TrustModel Safety Check — No score yet for this site",
    });
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "loading") {
    tabNav[tabId] = (tabNav[tabId] || 0) + 1;
    chrome.storage.local.remove("tab:" + tabId);
  }
  if (changeInfo.status === "complete" && tab.url) {
    const nav = tabNav[tabId];
    fetchSiteScore(tab.url, (data, status) => {
      rememberTab(tabId, nav, tab.url, data, status);
      paintBadge(tabId, data, status);
    });
  }
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (tab.url) {
      fetchSiteScore(tab.url, (data) => {
        if (data) {
          chrome.action.setBadgeText({ tabId: tab.id, text: String(data.score) });
          chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: getBadgeColor(data.score) });
        } else {
          chrome.action.setBadgeText({ tabId: tab.id, text: "" });
        }
      });
    }
  } catch {}
});

// ── Shadow AI: observe outbound traffic to the curated AI endpoints only ──
// (No request bodies are read; detection is metadata only — see ai-detect.js.)
// One hit is one AI API call (TRUS-2621): fetch and XHR, which in Chrome also
// covers EventSource and fetches from workers, plus WebSockets. Page loads,
// images (the favicon), scripts, stylesheets and beacons are not counted, so
// opening chatgpt.com no longer counts as 2–3 hits on its own.
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    recordDetection(details.url, details.initiator, details.documentUrl);
  },
  { urls: AI_MATCH_PATTERNS, types: ["xmlhttprequest", "websocket"] },
  []
);

// ── Message handler for popup ──

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  // Files attached, pastes and messages sent on AI chat apps (TRUS-2698). The
  // page is classified from the sending tab's URL, so a page can't claim to be
  // an AI app.
  if (["isAIApp", "filesAttached", "largePaste", "promptSent"].includes(request.action)) {
    const svc = sender && sender.tab ? classifyAIApp(sender.url || sender.tab.url || "") : null;
    if (request.action === "isAIApp" && svc) {
      // detailed: whether to measure the messages sent (detailed monitoring).
      detailedMonitoringOn((on) => sendResponse({ aiApp: true, detailed: on }));
      return true;
    }
    if (request.action === "filesAttached" && svc) {
      // File names only while connected and with detailed monitoring on (an
      // organization setting): they're kept to be reported, never to an
      // organization this browser wasn't connected to yet, and not at all
      // unless the organization turned it on (a name can carry personal data).
      getEnrollment((enr) => {
        const names = isReporting(enr) && enr.detailedMonitoring === true ? request.files : null;
        recordFilesAttached(svc, request.count, request.bytes, names).then(() => sendResponse({ ok: true }));
      });
      return true;
    }
    if (request.action === "largePaste" && svc) {
      recordLargePaste(svc, request.veryLarge === true).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (request.action === "promptSent" && svc) {
      // Checked here too: the page may have loaded before detailed monitoring
      // was turned off.
      detailedMonitoringOn((on) => {
        if (!on) return sendResponse({ ok: false });
        recordPromptSent(svc, request.chars).then(() => sendResponse({ ok: true }));
      });
      return true;
    }
    sendResponse({ aiApp: !!svc, ok: false });
    return false;
  }
  if (request.action === "getScore") {
    const tabId = sender && sender.tab && sender.tab.id;
    const nav = tabNav[tabId];
    fetchSiteScore(request.url, (data, status) => {
      // Write by tabId so popup can read it without needing tab.url.
      rememberTab(tabId, nav, request.url, data, status);
      // The toolbar badge too: tabs.onUpdated only sees tab.url on the AI
      // hosts we have permission for, so on every other site the toolbar
      // stayed blank (TRUS-2623). Skipped if the tab has moved on.
      if (tabId && tabNav[tabId] === nav) paintBadge(tabId, data, status);
      sendResponse(data);
    });
    return true;
  }
  // End-user "rate/verify this site" request → backend emails us + the site's
  // own support inbox (TRUS-2549). Replaces the mailto flow.
  if (request.action === "rateRequest") {
    fetch(`${TM_API_BASE}/v1/public/rate-request/`, {
      credentials: "omit", // no trustmodel.ai cookies (TRUS-2617)
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        domain: request.domain,
        requester_email: request.email,
        kind: request.kind || "rate",
        message: request.message || "",
      }),
    })
      .then((r) => sendResponse({ ok: r.ok }))
      .catch(() => sendResponse({ ok: false }));
    return true; // async
  }
  if (request.action === "getShadowAI") {
    getShadowAI(sendResponse);
    return true; // async response
  }
  if (request.action === "clearShadowAI") {
    clearShadowAI(sendResponse);
    return true; // async response
  }
  // Reliable per-page Shadow-AI detection from the content script (SW-lifecycle
  // independent). recordDetection ignores non-AI hosts.
  // Open the action popup programmatically (MV3, Chrome 127+).
  // Called when the user clicks the bottom-right badge — same result as
  // clicking the toolbar icon.
  if (request.action === "openPopup") {
    if (chrome.action.openPopup) {
      chrome.action.openPopup()
        .then(() => sendResponse({ ok: true }))
        .catch(() => sendResponse({ ok: false }));
    } else {
      sendResponse({ ok: false }); // Chrome <127 fallback handled in content.js
    }
    return true;
  }
  // Keep-alive ping from the popup so the service worker stays alive.
  if (request.action === "ping") {
    sendResponse({ ok: true });
    return true;
  }
  // ── Workspace enrollment (TRUS-2535) ──
  if (request.action === "getEnrollment") {
    getEnrollment((enr) => sendResponse(enr));
    return true;
  }
  if (request.action === "connectWorkspace") {
    connectWithInvite(request.code, request.apiBase, sendResponse);
    return true;
  }
  return true;
});

// ── Enrollment lifecycle: adopt managed config, then report on a schedule ──
function tmBootstrapReporting() {
  applyManagedConfig(() => {});
  chrome.alarms.create("tm-report", { periodInMinutes: 15 });
  // Active time on AI apps (TRUS-2698): sampled once a minute, kept locally,
  // and only reported with the 15-minute report when connected.
  chrome.alarms.create("tm-active", { periodInMinutes: 1 });
}
chrome.runtime.onInstalled.addListener((details) => {
  // On update: flush the score cache so any stale 0-10 entries from prior
  // versions are replaced by fresh 0-100 scores from the live API.
  if (details.reason === "update") {
    chrome.storage.local.get(null, (all) => {
      // tab:<id> entries were never cleared before TRUS-2620, so drop those too.
      // cs:<host> was written on every scored page and never read (TRUS-2624).
      const toRemove = Object.keys(all).filter(
        (k) => k.startsWith("score:") || k.startsWith("tab:") || k.startsWith("cs:"),
      );
      if (toRemove.length) chrome.storage.local.remove(toRemove);
    });
  }
  tmBootstrapReporting();
});
chrome.runtime.onStartup.addListener(tmBootstrapReporting);

// score:<host> entries past their TTL are never served again, but they were
// never removed either, so local storage grew into a list of every site
// visited (TRUS-2624). Pruned on startup and with the 15-minute alarm.
function pruneScoreCache() {
  chrome.storage.local.get(null, (all) => {
    const now = Date.now();
    const stale = Object.keys(all).filter(
      (k) => k.startsWith("score:") && !(all[k] && now - all[k].at < scoreTtl(all[k])),
    );
    if (stale.length) chrome.storage.local.remove(stale);
  });
}
chrome.runtime.onStartup.addListener(pruneScoreCache);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "tm-report") {
    transmitNow(() => {});
    pruneScoreCache();
  }
  if (alarm.name === "tm-active") tickActiveTime();
});
