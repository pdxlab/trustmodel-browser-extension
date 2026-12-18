// popup.js
// Uses chrome.tabs.query with activeTab permission — tab.id is always available.
// Reads score from tab:<id> storage (written by background when badge is set)
// so no tabs permission needed to get tab.url.

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const tab = tabs && tabs[0];
  if (!tab) { showNoScore("Navigate to a website to see its TrustScore."); return; }

  // Read by tabId — always works with activeTab, no tabs permission needed
  chrome.storage.local.get(["tab:" + tab.id], (res) => {
    let entry = res["tab:" + tab.id];
    // TRUS-2620: never show another site's score. When the tab's URL is known
    // (activeTab, on a toolbar click), an entry for a different host is ignored.
    if (entry && tab.url && hostOf(entry.url) !== hostOf(tab.url)) entry = null;
    // entry.domain is the registrable domain the score was looked up for
    // (TRUS-2617); the request form and "Get Verified" name it too.
    if (entry && entry.data) {
      showScore(entry.data, entry.domain || "");
      return;
    }
    if (entry && entry.unavailable) {
      showNoScore("TrustScore is temporarily unavailable. Try again in a minute.", "");
      return;
    }
    if (entry && !entry.domain) {
      showNoScore("TrustScores cover websites on their own public domain. This page isn't looked up.", "");
      return;
    }
    if (entry) {
      showNoScore("No TrustScore yet for this site.", entry.domain);
      return;
    }
    // No cached score yet — the content script hasn't run on this tab.
    // This happens when the extension was just loaded/reloaded.
    // Tell the user to reload the page so the content script runs and
    // populates the score, then click again.
    showNoScore(
      "Reload this page once (⌘+R or F5) then click the icon again — " +
      "the score will appear instantly.",
      ""
    );
  });
});


function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function showNoScore(msg, host) {
  document.getElementById("content").innerHTML = `
    <div class="no-score" role="status">
      <div class="icon" aria-hidden="true">&#128269;</div>
      <p>${msg}</p>
    </div>${host ? verifySection(host, true) : ""}
  `;
  wireRateForm(host);
}

// A small in-popup request form (no mail client): the request is sent to the
// site's own support inbox AND to TrustModel, so the company hears the demand.
// The site's support team is asked only after the requester confirms by email,
// and never sees the requester's address (TRUS-2711/2712).
function rateFormHtml(host) {
  return `
    <label class="vhint vlabel" for="rate-email">Not your site? Ask the owner to get verified. We email you a link to confirm first, and never share your address with them.</label>
    <div class="ws-row" style="margin-top:0;">
      <input class="ws-input" id="rate-email" type="email" autocomplete="email" placeholder="name@example.com" aria-describedby="rate-msg" />
      <button class="ws-btn" id="rate-send">Send Request</button>
    </div>
    <div class="ws-err" id="rate-msg" role="status" aria-live="polite"></div>`;
}

function wireRateForm(host) {
  const btn = document.getElementById("rate-send");
  if (!btn || !host) return;
  btn.addEventListener("click", () => {
    const email = (document.getElementById("rate-email").value || "").trim();
    const msg = document.getElementById("rate-msg");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      msg.style.color = "#dc2626";
      msg.textContent = "Enter an email address like name@example.com.";
      return;
    }
    btn.textContent = "Sending…";
    btn.disabled = true;
    chrome.runtime.sendMessage({ action: "rateRequest", domain: host, email, kind: "rate" }, (resp) => {
      btn.textContent = "Send Request";
      btn.disabled = false;
      msg.style.color = resp && resp.ok ? "#15803d" : "#dc2626";
      msg.textContent = resp && resp.ok
        ? "Check your email to confirm the request."
        : "Couldn't send the request. Check your connection and try again.";
    });
  });
}

// Owner "Get Verified" claim + the end-user request form. Hidden once a site is
// verified (nothing to ask for).
function buildVerify(name, host, score, verified) {
  if (!host) return "";
  if (verified) {
    return `
      <div class="verify">
        <div class="vtitle">Verified</div>
        <div class="ws-connected">✓ <span class="tm-name"></span> has a verified TrustModel evaluation.</div>
      </div>`;
  }
  return verifySection(host, false);
}

// Collapsed under a score (TRUS-2623): most people opening the popup want the
// score, not the owner's claim. Open when there is no score to show.
function verifySection(host, open) {
  const verifyUrl = `https://trustmodel.ai/get-verified?domain=${encodeURIComponent(host)}&src=ext`;
  return `
    <details class="verify"${open ? " open" : ""}>
      <summary class="vtitle">Make this official</summary>
      <a class="vbtn vprimary" href="${verifyUrl}" target="_blank">This is my site &mdash; Get Verified</a>
      ${rateFormHtml(host)}
    </details>`;
}

// Sites where users publish their own pages under the platform's domain.
const USER_CONTENT_PLATFORMS = new Set([
  "github.com", "gitlab.com", "bitbucket.org", "huggingface.co", "google.com",
  "notion.so", "notion.site", "medium.com", "substack.com", "wordpress.com",
  "dropbox.com", "box.com", "youtube.com", "reddit.com", "chatgpt.com", "poe.com",
  "replit.com", "codepen.io", "typeform.com", "linktr.ee", "canva.com",
]);

function showScore(data, hostname) {
  // Same bands and colours as the toolbar and floating badges, cut where the
  // backend grades (A 90+, B 80-89, C 65-79, D 50-64, F <50). B started at 75
  // here, so a 78 (C, "Needs Attention") showed Trustworthy's blue (TRUS-2623).
  const color = data.score >= 90 ? "#22c55e" : data.score >= 80 ? "#3b82f6" : data.score >= 65 ? "#a3e635" : data.score >= 50 ? "#f59e0b" : "#ef4444";
  const textColor = data.score >= 80 ? "#064e3b" : data.score >= 50 ? "#7c2d12" : "#7f1d1d";
  const tierBg = data.score >= 90 ? "#dcfce7" : data.score >= 80 ? "#dbeafe" : data.score >= 65 ? "#ecfccb" : data.score >= 50 ? "#fef3c7" : "#fee2e2";
  const tierText = data.score >= 90 ? "#15803d" : data.score >= 80 ? "#1e40af" : data.score >= 65 ? "#3f6212" : data.score >= 50 ? "#92400e" : "#991b1b";

  const typeUrls = {
    cots: "https://trustmodel.ai/benchmark",
    model: "https://trustmodel.ai/leaderboard",
    mcp: "https://trustmodel.ai/mcp-servers",
    chrome: "https://trustmodel.ai/chrome-extensions",
  };
  const detailUrl = typeUrls[data.type] || "https://trustmodel.ai/leaderboard";

  // Risk reasons come from the API, so they go in as text (escapeHtml), never as HTML.
  let risksHtml = "";
  if (data.riskFindings && data.riskFindings.length) {
    risksHtml = `<div class="findings"><h3>⚠ Risks</h3>${data.riskFindings.map(r => `<div class="finding risk">• ${escapeHtml(String(r))}</div>`).join("")}</div>`;
  }
  // On a platform where anyone can publish (a repo, a doc, a custom GPT), the
  // score is the platform's, not the page's (TRUS-2716).
  const platformNote = USER_CONTENT_PLATFORMS.has(hostname)
    ? `<div class="disclaimer"><strong>Platform score.</strong> This rates ${escapeHtml(hostname)} as a whole &mdash; not the content its users publish here. Judge this page on its own.</div>`
    : "";
  let posHtml = "";
  if (data.positiveFindings && data.positiveFindings.length) {
    posHtml = `<div class="findings"><h3>✓ Strengths</h3>${data.positiveFindings.map(p => `<div class="finding positive">• ${p}</div>`).join("")}</div>`;
  }

  let ctaHtml = "";
  if (data.score < 65) {
    ctaHtml = `
      <div class="cta-low">
        <p><strong class="tm-name"></strong> scored <strong>${data.score}/100</strong> &mdash; below the "Needs Attention" threshold (65). See the verification options below.</p>
      </div>
    `;
  }

  document.getElementById("content").innerHTML = `
    <div class="score-section">
      <div class="score-circle" role="img" aria-label="TrustScore ${data.score} out of 100" style="background: ${color}20; border: 3px solid ${color};">
        <div aria-hidden="true">
          <div class="num" style="color: ${textColor};">${data.score}</div>
          <div class="out-of" style="color: ${textColor};">/100</div>
        </div>
      </div>
      <div class="system-name tm-name"></div>
      <div class="site-meta">${escapeHtml(hostname)} · ${escapeHtml(String(data.type || "site").toUpperCase())}</div>
      ${data.verified
        ? `<span class="prelim-badge" style="background:#dcfce7;color:#15803d;margin-left:0;">✓ Verified</span>`
        : `<span class="tier-badge tm-tier" style="background: ${tierBg}; color: ${tierText};"></span><span class="prelim-badge">Preliminary</span>`}
    </div>
    ${data.verified ? "" : `<div class="disclaimer"><strong>Preliminary score.</strong> An outside-in estimate from public signals (privacy policy, trust center, security, public AI use) &mdash; not a verified TrustModel evaluation. It can change once <span class="tm-name"></span> completes verification. <a href="https://trustmodel.ai/agentcert" target="_blank">How we score 0–100 →</a></div>`}
    ${platformNote}
    ${risksHtml}
    ${posHtml}
    <div class="cta">
      ${ctaHtml}
      <div class="links">
        <a class="primary" href="${detailUrl}" target="_blank">Full Rankings</a>
        ${detailUrl === "https://trustmodel.ai/leaderboard" ? "" : `<a class="secondary" href="https://trustmodel.ai/leaderboard" target="_blank">All Categories</a>`}
      </div>
    </div>
    ${buildVerify(data.name, hostname, data.score, data.verified)}
  `;
  // The name and tier come from the API, so they go in as text, never as HTML:
  // a name with markup rendered links and fetched images in the popup (TRUS-2624).
  const content = document.getElementById("content");
  content.querySelectorAll(".tm-name").forEach((el) => { el.textContent = data.name || hostname; });
  content.querySelectorAll(".tm-tier").forEach((el) => { el.textContent = data.tier || ""; });
  wireRateForm(hostname);
}

// ── Shadow AI activity panel: external AI platforms this browser has talked to ──

function timeAgo(ts) {
  if (!ts) return "";
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

function renderShadow(inv) {
  const el = document.getElementById("shadow");
  if (!el) return;
  if (!inv || !inv.serviceCount) {
    el.innerHTML =
      `<h3>Shadow AI activity</h3>` +
      `<div class="sa-empty">No AI services seen yet. ChatGPT, Claude, Gemini, Copilot and other ` +
      `AI tools appear here when this browser uses them.</div>`;
    return;
  }
  const items = inv.services.slice(0, 8).map((s) => {
    const pages = Object.keys(s.pages || {}).length;
    const mins = Math.round((s.activeSeconds || 0) / 60);
    const active = mins > 0 ? ` · ${mins} min active` : "";
    const nFiles = s.filesAttached || 0;
    const files = nFiles > 0 ? ` · ${nFiles} file${nFiles === 1 ? "" : "s"} attached` : "";
    const nPastes = s.largePastes || 0;
    const pastes = nPastes > 0 ? ` · ${nPastes} large paste${nPastes === 1 ? "" : "s"}` : "";
    const nTokens = s.estimatedTokens || 0;
    const tokens = nTokens > 0 ? ` · ~${nTokens.toLocaleString("en-US")} tokens sent` : "";
    return (
      `<div class="sa-item">` +
        `<div><div class="sa-name">${escapeHtml(s.service)}</div>` +
        `<div class="sa-cat">${escapeHtml(s.category)} · ${pages} page${pages === 1 ? "" : "s"}${active}${files}${pastes}${tokens} · ${timeAgo(s.lastSeen)}</div></div>` +
        // An entry can come from active time or files alone (TRUS-2698): no "0".
        `<div class="sa-hits">${s.hits ? `${s.hits.toLocaleString("en-US")} request${s.hits === 1 ? "" : "s"}` : ""}</div>` +
      `</div>`
    );
  }).join("");
  el.innerHTML =
    `<h3>Shadow AI activity <span class="count">${inv.serviceCount} service${inv.serviceCount === 1 ? "" : "s"}</span></h3>` +
    items +
    `<div style="margin-top:8px;text-align:right"><button class="sa-clear" id="sa-clear">Clear History</button></div>`;
  const btn = document.getElementById("sa-clear");
  if (btn) btn.addEventListener("click", () => chrome.runtime.sendMessage({ action: "clearShadowAI" }, loadShadow));
}

function loadShadow() {
  chrome.runtime.sendMessage({ action: "getShadowAI" }, renderShadow);
}

loadShadow();

// ── Workspace: connect this extension to your org so IT sees your AI usage ──

function renderWorkspace(enr) {
  const el = document.getElementById("workspace");
  if (!el) return;

  // TRUS-2622: the server refused this connection (401), so nothing is being
  // reported. Say so rather than "Reporting to …".
  if (enr && enr.ingestToken && enr.needsReconnect) {
    el.innerHTML =
      `<h3>Workspace</h3>` +
      `<div class="ws-err">Reporting stopped: your organization no longer accepts this connection.</div>` +
      (enr.managed
        ? `<div class="ws-note">Ask your IT team to reconnect this browser.</div>`
        : connectFormHtml("Reconnect with the code from a new invite email."));
    if (!enr.managed) wireConnectForm();
    return;
  }

  if (enr && enr.ingestToken) {
    // The org's name rather than its UUID (TRUS-2622). Both come from the
    // server and go into innerHTML, so they are escaped.
    const org = escapeHtml(enr.orgName || enr.org || "your organization");
    const who = enr.email ? ` as ${escapeHtml(enr.email)}` : "";
    el.innerHTML =
      `<h3>Workspace</h3>` +
      `<div class="ws-connected">✓ Reporting to <span class="org">${org}</span>${who}</div>` +
      `<div class="ws-sub">Your AI usage is shared with your organization's TrustModel console.</div>` +
      // TRUS-2698: say so whenever the organization has detailed monitoring on.
      (enr.detailedMonitoring
        ? `<div class="ws-detailed" id="ws-detailed">Your organization has turned on detailed monitoring: the names of files you attach ` +
          `to AI apps and the estimated size (in tokens) of what you send to them are reported. Your prompts are never stored or sent; only their length is measured, on this device.</div>`
        : "") +
      `<div class="ws-row">` +
        `<button class="ws-btn" id="ws-report">Report Now</button>` +
        (enr.managed ? "" : `<button class="ws-btn secondary" id="ws-disc">Disconnect…</button>`) +
      `</div>`;
    const rep = document.getElementById("ws-report");
    if (rep)
      rep.addEventListener("click", () => {
        rep.textContent = "Reporting…";
        rep.disabled = true;
        chrome.runtime.sendMessage({ action: "reportNow" }, () => {
          rep.textContent = "Report Now";
          rep.disabled = false;
        });
      });
    const disc = document.getElementById("ws-disc");
    if (disc) disc.addEventListener("click", () => confirmDisconnect(disc.parentElement, org));
    return;
  }

  el.innerHTML =
    `<h3>Workspace</h3>` +
    connectFormHtml(
      "Invited by your employer? Paste the code from your invite email to connect &mdash; " +
      "your AI usage is then shared with your organization (with detailed monitoring, which your " +
      "organization can turn on, also the names of files you attach to AI apps). Nothing is sent until you connect.",
    );
  wireConnectForm();
}

// Invite codes work once, so reconnecting needs a new invite: ask first.
function confirmDisconnect(row, org) {
  row.outerHTML =
    `<div class="ws-confirm" id="ws-confirm">` +
      `<div class="ws-note" style="color:#475569">Stop reporting to ${org}? Reconnecting needs a new invite from your organization.</div>` +
      `<div class="ws-row">` +
        `<button class="ws-btn secondary" id="ws-cancel">Cancel</button>` +
        `<button class="ws-btn danger" id="ws-disc-yes">Disconnect</button>` +
      `</div>` +
    `</div>`;
  document.getElementById("ws-cancel").addEventListener("click", loadWorkspace);
  document.getElementById("ws-disc-yes").addEventListener("click", () =>
    chrome.runtime.sendMessage({ action: "disconnectWorkspace" }, loadWorkspace),
  );
  document.getElementById("ws-cancel").focus();
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

function connectFormHtml(note) {
  return (
    `<div class="ws-note">${note}</div>` +
    `<label class="field-label" for="ws-code">Invite code</label>` +
    `<div class="ws-row" style="margin-top:4px;">` +
      `<input class="ws-input" id="ws-code" autocomplete="off" spellcheck="false" aria-describedby="ws-err" />` +
      `<button class="ws-btn" id="ws-connect">Connect</button>` +
    `</div>` +
    `<div class="ws-err" id="ws-err" role="status" aria-live="polite"></div>`
  );
}

function wireConnectForm() {
  const btn = document.getElementById("ws-connect");
  btn.addEventListener("click", () => {
    const code = document.getElementById("ws-code").value;
    document.getElementById("ws-err").textContent = "";
    btn.textContent = "Connecting…";
    btn.disabled = true;
    chrome.runtime.sendMessage({ action: "connectWorkspace", code }, (resp) => {
      btn.textContent = "Connect";
      btn.disabled = false;
      if (resp && resp.ok) loadWorkspace();
      else document.getElementById("ws-err").textContent = (resp && resp.error) || "Couldn't connect. Check the code and try again.";
    });
  });
}

function loadWorkspace() {
  chrome.runtime.sendMessage({ action: "getEnrollment" }, renderWorkspace);
}

loadWorkspace();
