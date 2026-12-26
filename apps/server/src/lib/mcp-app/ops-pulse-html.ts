import type {
  OpsPulsePayload,
  OpsPulsePendingApprovalItem,
  OpsPulseSummary,
} from '@/lib/mcp/ops-helpers';

export const OPS_PULSE_APP_URI = 'ui://arcops/ops-pulse.html';
export const OPS_PULSE_MIME_TYPE = 'text/html;profile=mcp-app';

export type { OpsPulsePayload, OpsPulsePendingApprovalItem, OpsPulseSummary };

export const OPS_PULSE_TOOL_META = {
  ui: {
    resourceUri: OPS_PULSE_APP_URI,
    visibility: ['model', 'app'] as const,
  },
  'ui/resourceUri': OPS_PULSE_APP_URI,
  'com.google.antigravity/ui': {
    entrypoints: [
      {
        type: 'aux_pane' as const,
        title: 'Arcops Pulse',
        hideFloatingComposer: true,
      },
      {
        type: 'global' as const,
        title: 'Arcops Pulse',
      },
    ],
  },
};

export const OPS_PULSE_RESOURCE_META = {
  ui: {
    prefersBorder: true,
    csp: {
      connectDomains: [] as string[],
      resourceDomains: [] as string[],
      frameDomains: [] as string[],
      baseUriDomains: [] as string[],
    },
  },
  'com.google.antigravity/ui': {
    scrollable: false,
  },
};

export const OPS_PULSE_APP_ONLY_META = {
  ui: {
    visibility: ['app'] as const,
  },
};

const OPS_PULSE_HTML = `<!doctype html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Arcops Pulse</title>
<style>
  :root {
    --bg-primary: var(--color-background-primary, #ffffff);
    --bg-secondary: var(--color-background-secondary, #f6f5f3);
    --bg-tertiary: var(--color-background-tertiary, #eceae6);
    --bg-info: var(--color-background-info, #eff6ff);
    --bg-success: var(--color-background-success, #ecfdf5);
    --bg-warning: var(--color-background-warning, #fffbeb);
    --bg-danger: var(--color-background-danger, #fef2f2);
    --bg-inverse: var(--color-background-inverse, #18181b);
    --text-primary: var(--color-text-primary, #18181b);
    --text-secondary: var(--color-text-secondary, #52525b);
    --text-tertiary: var(--color-text-tertiary, #71717a);
    --text-inverse: var(--color-text-inverse, #ffffff);
    --text-info: var(--color-text-info, #1d4ed8);
    --text-success: var(--color-text-success, #047857);
    --text-warning: var(--color-text-warning, #b45309);
    --text-danger: var(--color-text-danger, #b91c1c);
    --border-primary: var(--color-border-primary, rgba(24, 24, 27, 0.12));
    --border-secondary: var(--color-border-secondary, rgba(24, 24, 27, 0.08));
    --border-warning: var(--color-border-warning, rgba(180, 83, 9, 0.25));
    --border-danger: var(--color-border-danger, rgba(185, 28, 28, 0.25));
    --border-success: var(--color-border-success, rgba(4, 120, 87, 0.25));
    --ring-primary: var(--color-ring-primary, #2563eb);
    --font-ui: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --radius-sm: 6px;
    --radius-md: 10px;
    --radius-lg: 12px;
    --radius-pill: 999px;
  }

  html[data-theme="dark"] {
    --bg-primary: var(--color-background-primary, #111113);
    --bg-secondary: var(--color-background-secondary, #1a1a1f);
    --bg-tertiary: var(--color-background-tertiary, #25252c);
    --bg-info: var(--color-background-info, #172554);
    --bg-success: var(--color-background-success, #052e16);
    --bg-warning: var(--color-background-warning, #422006);
    --bg-danger: var(--color-background-danger, #450a0a);
    --bg-inverse: var(--color-background-inverse, #f4f4f5);
    --text-primary: var(--color-text-primary, #f4f4f5);
    --text-secondary: var(--color-text-secondary, #a1a1aa);
    --text-tertiary: var(--color-text-tertiary, #71717a);
    --text-inverse: var(--color-text-inverse, #18181b);
    --text-info: var(--color-text-info, #93c5fd);
    --text-success: var(--color-text-success, #6ee7b7);
    --text-warning: var(--color-text-warning, #fcd34d);
    --text-danger: var(--color-text-danger, #fca5a5);
    --border-primary: var(--color-border-primary, rgba(244, 244, 245, 0.16));
    --border-secondary: var(--color-border-secondary, rgba(244, 244, 245, 0.09));
    --border-warning: var(--color-border-warning, rgba(252, 211, 77, 0.3));
    --border-danger: var(--color-border-danger, rgba(252, 165, 165, 0.3));
    --border-success: var(--color-border-success, rgba(110, 231, 183, 0.3));
  }

  * {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg-primary);
    color: var(--text-primary);
    font-family: var(--font-ui);
    font-size: 13px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }

  #app {
    padding: 14px 16px 18px;
    max-width: 960px;
    margin: 0 auto;
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .brand-mark {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    background: var(--bg-inverse);
    color: var(--text-inverse);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .brand-title {
    font-size: 14px;
    font-weight: 600;
    letter-spacing: -0.01em;
    margin: 0;
  }

  .brand-meta {
    font-size: 11px;
    color: var(--text-tertiary);
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .btn {
    appearance: none;
    border: 1px solid var(--border-primary);
    background: var(--bg-primary);
    color: var(--text-primary);
    font-family: inherit;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
  }

  .btn:hover:not(:disabled) {
    background: var(--bg-secondary);
  }

  .btn:focus-visible {
    outline: 2px solid var(--ring-primary);
    outline-offset: 1px;
  }

  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .btn-primary {
    background: var(--bg-inverse);
    color: var(--text-inverse);
    border-color: transparent;
  }

  .btn-primary:hover:not(:disabled) {
    opacity: 0.9;
    background: var(--bg-inverse);
  }

  .btn-danger {
    color: var(--text-danger);
    border-color: var(--border-danger);
    background: var(--bg-danger);
  }

  .btn-danger:hover:not(:disabled) {
    opacity: 0.9;
  }

  .btn-ghost {
    border-color: transparent;
    background: transparent;
    color: var(--text-secondary);
  }

  .btn-ghost:hover:not(:disabled) {
    background: var(--bg-secondary);
    color: var(--text-primary);
  }

  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
    margin-bottom: 14px;
  }

  @media (max-width: 640px) {
    .kpi-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }

  .kpi-card {
    background: var(--bg-secondary);
    border: 1px solid var(--border-secondary);
    border-radius: var(--radius-md);
    padding: 10px 12px;
    min-width: 0;
  }

  .kpi-label {
    font-size: 11px;
    color: var(--text-secondary);
    margin-bottom: 4px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .kpi-value {
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
  }

  .kpi-sub {
    font-size: 11px;
    color: var(--text-tertiary);
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
  }

  .section {
    margin-top: 14px;
  }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }

  .section-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-primary);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 0;
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 500;
    padding: 2px 7px;
    border-radius: var(--radius-pill);
    background: var(--bg-tertiary);
    color: var(--text-secondary);
    white-space: nowrap;
  }

  .pill-info { background: var(--bg-info); color: var(--text-info); }
  .pill-success { background: var(--bg-success); color: var(--text-success); }
  .pill-warning { background: var(--bg-warning); color: var(--text-warning); }
  .pill-danger { background: var(--bg-danger); color: var(--text-danger); }

  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px;
    border-radius: var(--radius-md);
    font-size: 12px;
    margin-bottom: 12px;
    border: 1px solid var(--border-primary);
    background: var(--bg-secondary);
  }

  .banner-error {
    background: var(--bg-danger);
    color: var(--text-danger);
    border-color: var(--border-danger);
  }

  .banner-success {
    background: var(--bg-success);
    color: var(--text-success);
    border-color: var(--border-success);
  }

  .table-wrap {
    border: 1px solid var(--border-secondary);
    border-radius: var(--radius-md);
    overflow-x: auto;
    background: var(--bg-primary);
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
  }

  th {
    text-align: left;
    font-weight: 500;
    font-size: 11px;
    color: var(--text-tertiary);
    padding: 8px 10px;
    background: var(--bg-secondary);
    border-bottom: 1px solid var(--border-secondary);
    white-space: nowrap;
  }

  td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border-secondary);
    vertical-align: middle;
  }

  tr:last-child td {
    border-bottom: none;
  }

  tr.product-row {
    cursor: pointer;
    transition: background 100ms ease;
  }

  tr.product-row:hover {
    background: var(--bg-secondary);
  }

  tr.product-row.selected {
    background: var(--bg-info);
  }

  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .prod-name {
    font-weight: 600;
    color: var(--text-primary);
  }

  .prod-domain {
    font-size: 11px;
    color: var(--text-tertiary);
  }

  .dots {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }

  .dot-item {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: 10px;
    color: var(--text-secondary);
    padding: 1px 5px;
    border-radius: var(--radius-pill);
    background: var(--bg-secondary);
    border: 1px solid var(--border-secondary);
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }

  .dot-ok { background: #10b981; }
  .dot-error { background: #ef4444; }
  .dot-warn { background: #f59e0b; }
  .dot-off { background: #9ca3af; }

  .draft-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .draft-card {
    border: 1px solid var(--border-primary);
    border-radius: var(--radius-lg);
    background: var(--bg-primary);
    padding: 12px;
  }

  .draft-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
    flex-wrap: wrap;
  }

  .draft-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .draft-subject {
    font-weight: 600;
    font-size: 13px;
    margin: 0 0 2px;
    color: var(--text-primary);
  }

  .draft-customer {
    font-size: 11px;
    color: var(--text-secondary);
  }

  .inbound-box {
    background: var(--bg-secondary);
    border: 1px solid var(--border-secondary);
    border-radius: var(--radius-sm);
    padding: 7px 9px;
    font-size: 12px;
    color: var(--text-secondary);
    margin: 8px 0;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 92px;
    overflow-y: auto;
  }

  .draft-body {
    border-left: 2px solid var(--border-primary);
    padding: 4px 0 4px 10px;
    font-size: 12px;
    color: var(--text-primary);
    white-space: pre-wrap;
    word-break: break-word;
    margin: 8px 0;
  }

  .draft-textarea {
    width: 100%;
    min-height: 110px;
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-primary);
    background: var(--bg-primary);
    color: var(--text-primary);
    font-family: inherit;
    font-size: 12px;
    line-height: 1.45;
    resize: vertical;
    margin: 8px 0;
  }

  .draft-textarea:focus {
    outline: 2px solid var(--ring-primary);
    outline-offset: 1px;
  }

  .reason-input {
    width: 100%;
    padding: 6px 9px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-primary);
    background: var(--bg-primary);
    color: var(--text-primary);
    font-family: inherit;
    font-size: 12px;
    margin-top: 6px;
  }

  .flags-row {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    margin: 6px 0;
  }

  .draft-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    flex-wrap: wrap;
  }

  .draft-note {
    font-size: 11px;
    color: var(--text-tertiary);
  }

  .draft-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .empty {
    text-align: center;
    padding: 20px 12px;
    color: var(--text-secondary);
    background: var(--bg-secondary);
    border: 1px dashed var(--border-primary);
    border-radius: var(--radius-md);
    font-size: 12px;
  }

  .footer-hint {
    margin-top: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--text-tertiary);
    gap: 8px;
    flex-wrap: wrap;
  }
</style>
</head>
<body>
<div id="app">
  <div class="header">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
          <path d="M8 1.5L13.5 13H10.9L8 6.8L5.1 13H2.5L8 1.5Z" fill="currentColor" />
          <circle cx="8" cy="11.2" r="1.4" fill="currentColor" />
        </svg>
      </span>
      <div>
        <h1 class="brand-title">Arcops Pulse</h1>
        <div class="brand-meta" id="updated-label">Connecting to host...</div>
      </div>
    </div>
    <div class="header-actions">
      <span class="pill" id="filter-pill" hidden></span>
      <button type="button" class="btn btn-ghost" id="clear-filter-btn" hidden>All products</button>
      <button type="button" class="btn" id="ask-btn" hidden>Ask</button>
      <button type="button" class="btn" id="refresh-btn">Refresh</button>
    </div>
  </div>

  <div id="banner-slot"></div>
  <div id="content">
    <div class="empty">Loading portfolio metrics and pending support drafts...</div>
  </div>
</div>

<script>
(function () {
  "use strict";

  var nextId = 1;
  var pending = new Map();
  var hostCaps = {};
  var state = {
    payload: null,
    selectedSiteId: null,
    editingDraftId: null,
    editBuffer: "",
    editBaseSha256: null,
    rejectingDraftId: null,
    rejectReason: "",
    rejectBaseSha256: null,
    busyDraftId: null,
    refreshing: false,
    loadingArgs: null,
    banner: null
  };

  function postRpc(msg) {
    window.parent.postMessage(msg, "*");
  }

  function sendNotification(method, params) {
    postRpc({ jsonrpc: "2.0", method: method, params: params || {} });
  }

  function sendRequest(method, params) {
    return new Promise(function (resolve, reject) {
      var id = nextId++;
      pending.set(id, { resolve: resolve, reject: reject });
      postRpc({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    });
  }

  function applyTheme(ctx) {
    if (!ctx) return;
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.setAttribute("data-theme", ctx.theme);
    }
    if (ctx.styles && ctx.styles.variables) {
      var vars = ctx.styles.variables;
      Object.keys(vars).forEach(function (key) {
        if (key.indexOf("--") === 0 && vars[key] != null) {
          document.documentElement.style.setProperty(key, String(vars[key]));
        }
      });
    }
  }

  function reportSize() {
    var root = document.getElementById("app");
    if (!root) return;
    var rect = root.getBoundingClientRect();
    var h = Math.ceil(Math.max(rect.height, root.scrollHeight, 120));
    var w = Math.ceil(Math.max(rect.width, 320));
    sendNotification("ui/notifications/size-changed", { width: w, height: h });
  }

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtUsd(cents) {
    var dollars = Number(cents || 0) / 100;
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: dollars >= 1000 ? 0 : 2
      }).format(dollars);
    } catch (_err) {
      return "$" + dollars.toFixed(0);
    }
  }

  function fmtInt(n) {
    var num = Number(n || 0);
    try {
      return new Intl.NumberFormat().format(num);
    } catch (_err) {
      return String(Math.round(num));
    }
  }

  function fmtTime(iso) {
    if (!iso) return "Updated just now";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "Updated just now";
    return "Updated " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function dotClass(status) {
    if (status === "ok" || status === "online") return "dot-ok";
    if (status === "error" || status === "offline") return "dot-error";
    if (status === "stale" || status === "paused") return "dot-warn";
    return "dot-off";
  }

  function extractPayload(result) {
    if (!result) return null;
    if (result.structuredContent && typeof result.structuredContent === "object") {
      if (result.structuredContent.summary && Array.isArray(result.structuredContent.products)) {
        return result.structuredContent;
      }
    }
    if (Array.isArray(result.content)) {
      for (var i = 0; i < result.content.length; i++) {
        var block = result.content[i];
        if (block && block.type === "text" && typeof block.text === "string") {
          try {
            var parsed = JSON.parse(block.text);
            if (parsed && parsed.summary && Array.isArray(parsed.products)) {
              return parsed;
            }
          } catch (_err) {
            // Text fallback may be human-readable markdown; ignore parse errors.
          }
        }
      }
    }
    return null;
  }

  function setBanner(kind, text) {
    state.banner = text ? { kind: kind, text: text } : null;
    render();
  }

  function renderBanner() {
    var slot = document.getElementById("banner-slot");
    if (!slot) return;
    if (!state.banner) {
      slot.innerHTML = "";
      return;
    }
    var cls = state.banner.kind === "error"
      ? "banner banner-error"
      : state.banner.kind === "success"
        ? "banner banner-success"
        : "banner";
    slot.innerHTML =
      '<div class="' + cls + '" role="status">' +
      '<span>' + esc(state.banner.text) + '</span>' +
      '<button type="button" class="btn btn-ghost" data-action="dismiss-banner">Dismiss</button>' +
      '</div>';
  }

  function render() {
    renderBanner();
    var updated = document.getElementById("updated-label");
    var refreshBtn = document.getElementById("refresh-btn");
    var filterPill = document.getElementById("filter-pill");
    var clearBtn = document.getElementById("clear-filter-btn");
    var askBtn = document.getElementById("ask-btn");
    var content = document.getElementById("content");

    if (refreshBtn) {
      refreshBtn.disabled = state.refreshing;
      refreshBtn.textContent = state.refreshing ? "Refreshing..." : "Refresh";
    }

    if (askBtn) {
      askBtn.hidden = !(hostCaps && hostCaps.message && state.payload);
    }

    var payload = state.payload;
    if (!payload) {
      if (updated) {
        updated.textContent = state.loadingArgs && state.loadingArgs.siteId
          ? "Loading site #" + state.loadingArgs.siteId + "..."
          : "Waiting for portfolio snapshot...";
      }
      if (filterPill) filterPill.hidden = true;
      if (clearBtn) clearBtn.hidden = true;
      if (content) {
        content.innerHTML = '<div class="empty">Loading portfolio metrics and pending support drafts...</div>';
      }
      reportSize();
      return;
    }

    var allProducts = Array.isArray(payload.products) ? payload.products : [];
    var allApprovals = Array.isArray(payload.pending_approvals) ? payload.pending_approvals : [];
    var selectedProduct = state.selectedSiteId != null
      ? allProducts.find(function (p) { return p.id === state.selectedSiteId; }) || null
      : null;

    if (state.selectedSiteId != null && !selectedProduct) {
      state.selectedSiteId = null;
    }

    if (filterPill && clearBtn) {
      if (selectedProduct) {
        filterPill.hidden = false;
        filterPill.textContent = selectedProduct.domain;
        clearBtn.hidden = false;
      } else {
        filterPill.hidden = true;
        clearBtn.hidden = true;
      }
    }

    if (updated) {
      updated.textContent = fmtTime(payload.generated_at) + " · " + fmtInt(allProducts.length) + " product" + (allProducts.length === 1 ? "" : "s");
    }

    var scopedProducts = selectedProduct ? [selectedProduct] : allProducts;
    var scopedApprovals = selectedProduct
      ? allApprovals.filter(function (a) { return a.site_id === selectedProduct.id; })
      : allApprovals;

    var sumNetRev = 0;
    var sumMrr = 0;
    var sumVisitors = 0;
    var sumPageviews = 0;
    var sumClicks = 0;
    var sumImpressions = 0;
    var sumUnread = 0;
    var sumOpenIssues = 0;
    var sumCritical = 0;
    scopedProducts.forEach(function (p) {
      sumNetRev += Number(p.net_revenue_30d_cents || 0);
      sumMrr += Number(p.mrr_cents || 0);
      sumVisitors += Number(p.visitors_7d || 0);
      sumPageviews += Number(p.pageviews_7d || 0);
      sumClicks += Number(p.gsc_clicks_30d || 0);
      sumImpressions += Number(p.gsc_impressions_30d || 0);
      sumUnread += Number(p.unread_threads || 0);
      sumOpenIssues += Number(p.open_issues_count || 0);
      sumCritical += Number(p.critical_issues_count || 0);
    });

    if (!selectedProduct && payload.summary) {
      sumNetRev = Number(payload.summary.net_revenue_30d_cents || sumNetRev);
      sumMrr = Number(payload.summary.mrr_cents || sumMrr);
      sumUnread = Number(payload.summary.unread_threads || sumUnread);
      sumOpenIssues = Number(payload.summary.open_issues_count || sumOpenIssues);
      sumCritical = Number(payload.summary.critical_issues_count || sumCritical);
    }

    var html = "";
    html += '<div class="kpi-grid">';
    html += '<div class="kpi-card"><div class="kpi-label">Net Revenue (30d)</div><div class="kpi-value">' + esc(fmtUsd(sumNetRev)) + '</div><div class="kpi-sub">MRR ' + esc(fmtUsd(sumMrr)) + '</div></div>';
    html += '<div class="kpi-card"><div class="kpi-label">Visitors (7d)</div><div class="kpi-value">' + esc(fmtInt(sumVisitors)) + '</div><div class="kpi-sub">' + esc(fmtInt(sumPageviews)) + ' pageviews</div></div>';
    html += '<div class="kpi-card"><div class="kpi-label">Search Clicks (30d)</div><div class="kpi-value">' + esc(fmtInt(sumClicks)) + '</div><div class="kpi-sub">' + esc(fmtInt(sumImpressions)) + ' impressions</div></div>';
    html += '<div class="kpi-card"><div class="kpi-label">Pending Approvals</div><div class="kpi-value">' + esc(fmtInt(scopedApprovals.length)) + '</div><div class="kpi-sub">' + esc(fmtInt(sumUnread)) + ' unread · ' + esc(fmtInt(sumOpenIssues)) + ' issue' + (sumOpenIssues === 1 ? "" : "s") + (sumCritical > 0 ? " (" + sumCritical + " critical)" : "") + '</div></div>';
    html += '</div>';

    // Products section
    html += '<div class="section">';
    html += '<div class="section-head"><h2 class="section-title">Products <span class="pill">' + esc(fmtInt(allProducts.length)) + '</span></h2><span class="brand-meta">Select a product row to filter drafts</span></div>';
    if (allProducts.length === 0) {
      html += '<div class="empty">No active products in this workspace yet.</div>';
    } else {
      html += '<div class="table-wrap"><table><thead><tr>';
      html += '<th>Product</th><th class="num">Visitors 7d</th><th class="num">Search 30d</th><th class="num">Net Rev 30d</th><th class="num">Inbox</th><th>Health</th>';
      html += '</tr></thead><tbody>';
      allProducts.forEach(function (p) {
        var selCls = state.selectedSiteId === p.id ? " selected" : "";
        html += '<tr class="product-row' + selCls + '" data-action="select-site" data-site-id="' + esc(p.id) + '">';
        html += '<td><div class="prod-name">' + esc(p.name) + '</div><div class="prod-domain">' + esc(p.domain) + '</div></td>';
        html += '<td class="num">' + esc(fmtInt(p.visitors_7d)) + '</td>';
        html += '<td class="num">' + esc(fmtInt(p.gsc_clicks_30d)) + '</td>';
        html += '<td class="num">' + esc(fmtUsd(p.net_revenue_30d_cents)) + '</td>';
        html += '<td class="num">' + (p.pending_approvals > 0 ? '<span class="pill pill-warning">' + esc(p.pending_approvals) + ' draft' + (p.pending_approvals === 1 ? "" : "s") + '</span> ' : '') + esc(fmtInt(p.unread_threads)) + ' unread</td>';
        html += '<td><span class="dots">';
        html += '<span class="dot-item" title="Tracker"><span class="dot ' + (p.has_tracker ? "dot-ok" : "dot-off") + '"></span>t.js</span>';
        html += '<span class="dot-item" title="Search Console OAuth: ' + esc(p.oauth_health) + '"><span class="dot ' + dotClass(p.oauth_health) + '"></span>GSC</span>';
        html += '<span class="dot-item" title="Email: ' + esc(p.email_health) + '"><span class="dot ' + dotClass(p.email_health) + '"></span>Mail</span>';
        html += '<span class="dot-item" title="Telegram: ' + esc(p.telegram_health) + '"><span class="dot ' + dotClass(p.telegram_health) + '"></span>TG</span>';
        html += '<span class="dot-item" title="Facts: ' + esc(p.fact_sheet_health) + '"><span class="dot ' + dotClass(p.fact_sheet_health) + '"></span>Facts</span>';
        html += '</span></td>';
        html += '</tr>';
      });
      html += '</tbody></table></div>';
    }
    html += '</div>';

    // Pending Support Drafts section
    html += '<div class="section">';
    html += '<div class="section-head"><h2 class="section-title">Pending Support Drafts <span class="pill ' + (scopedApprovals.length > 0 ? "pill-warning" : "pill-success") + '">' + esc(fmtInt(scopedApprovals.length)) + '</span></h2></div>';
    if (scopedApprovals.length === 0) {
      html += '<div class="empty">No pending support drafts waiting for review.</div>';
    } else {
      html += '<div class="draft-list">';
      scopedApprovals.forEach(function (item) {
        var isEditing = state.editingDraftId === item.draft_id;
        var isRejecting = state.rejectingDraftId === item.draft_id;
        var isBusy = state.busyDraftId === item.draft_id;
        var flags = Array.isArray(item.safety_flags) ? item.safety_flags : [];
        html += '<div class="draft-card" data-draft-id="' + esc(item.draft_id) + '">';
        html += '<div class="draft-top">';
        html += '<div><div class="draft-subject">' + esc(item.subject || "Support thread #" + item.thread_id) + '</div>';
        html += '<div class="draft-customer">' + esc(item.customer_label) + (item.customer_email && item.customer_email !== item.customer_label ? " · " + esc(item.customer_email) : "") + '</div></div>';
        html += '<div class="draft-meta">';
        html += '<span class="pill">' + esc(item.site_domain) + '</span>';
        html += '<span class="pill pill-info">' + esc(item.channel === "telegram" ? "Telegram" : "Email") + '</span>';
        if (item.visibility === "public_group") {
          html += '<span class="pill pill-danger">Public group</span>';
        }
        html += '</div></div>';

        if (item.latest_inbound_text) {
          html += '<div class="inbound-box">' + esc(item.latest_inbound_text) + '</div>';
        }

        if (item.investigation_summary) {
          html += '<div class="brand-meta">Notes: ' + esc(item.investigation_summary) + '</div>';
        }

        if (flags.length > 0) {
          html += '<div class="flags-row">';
          flags.forEach(function (flag) {
            html += '<span class="pill pill-danger">Safety: ' + esc(flag) + '</span>';
          });
          html += '</div>';
        }

        if (isEditing) {
          html += '<textarea class="draft-textarea" id="edit-box-' + esc(item.draft_id) + '" data-draft-edit="' + esc(item.draft_id) + '">' + esc(state.editBuffer) + '</textarea>';
        } else {
          html += '<div class="draft-body">' + esc(item.draft_body || item.draft_preview || "(empty draft)") + '</div>';
        }

        if (isRejecting) {
          html += '<input type="text" class="reason-input" placeholder="Optional rejection note..." data-draft-reason="' + esc(item.draft_id) + '" value="' + esc(state.rejectReason) + '" />';
        }

        html += '<div class="draft-footer">';
        html += '<span class="draft-note">Edit or reject here. Final approval and outbound send happen in Arcops Inbox.</span>';
        html += '<div class="draft-actions">';
        if (isEditing) {
          html += '<button type="button" class="btn" data-action="cancel-edit" ' + (isBusy ? "disabled" : "") + '>Cancel</button>';
          html += '<button type="button" class="btn btn-primary" data-action="save-edit" data-site-id="' + esc(item.site_id) + '" data-thread-id="' + esc(item.thread_id) + '" data-draft-id="' + esc(item.draft_id) + '" ' + (isBusy ? "disabled" : "") + '>' + (isBusy ? "Saving..." : "Save Edit") + '</button>';
        } else if (isRejecting) {
          html += '<button type="button" class="btn" data-action="cancel-reject" ' + (isBusy ? "disabled" : "") + '>Cancel</button>';
          html += '<button type="button" class="btn btn-danger" data-action="confirm-reject" data-site-id="' + esc(item.site_id) + '" data-thread-id="' + esc(item.thread_id) + '" data-draft-id="' + esc(item.draft_id) + '" ' + (isBusy ? "disabled" : "") + '>' + (isBusy ? "Rejecting..." : "Confirm Reject") + '</button>';
        } else {
          html += '<button type="button" class="btn" data-action="start-edit" data-draft-id="' + esc(item.draft_id) + '" ' + (isBusy ? "disabled" : "") + '>Edit</button>';
          html += '<button type="button" class="btn btn-danger" data-action="start-reject" data-draft-id="' + esc(item.draft_id) + '" ' + (isBusy ? "disabled" : "") + '>Reject</button>';
        }
        html += '</div></div></div>';
      });
      html += '</div>';
    }
    html += '</div>';

    if (payload.summary) {
      html += '<div class="footer-hint">';
      if (payload.summary.online_runtimes != null && payload.summary.total_runtimes != null) {
        html += '<span>Daemons online: ' + esc(fmtInt(payload.summary.online_runtimes)) + '/' + esc(fmtInt(payload.summary.total_runtimes)) + '</span>';
      }
      html += '<span>In progress: ' + esc(fmtInt(payload.summary.in_progress_issues_count)) + ' · Verifying: ' + esc(fmtInt(payload.summary.verifying_issues_count)) + '</span>';
      html += '</div>';
    }

    if (content) content.innerHTML = html;
    reportSize();
  }

  function refreshPulse() {
    if (state.refreshing) return;
    state.refreshing = true;
    render();
    var args = state.selectedSiteId != null ? { siteId: state.selectedSiteId } : {};
    sendRequest("tools/call", { name: "get_ops_pulse", arguments: args })
      .then(function (res) {
        var next = extractPayload(res);
        if (res && res.isError) {
          setBanner("error", "Could not refresh portfolio pulse.");
        } else if (next) {
          var activeDraftId = state.editingDraftId != null ? state.editingDraftId : state.rejectingDraftId;
          var activeBaseSha = state.editingDraftId != null ? state.editBaseSha256 : state.rejectBaseSha256;
          var conflictDetected = false;
          if (activeDraftId != null && activeBaseSha) {
            var refreshedList = Array.isArray(next.pending_approvals) ? next.pending_approvals : [];
            var refreshedDraft = refreshedList.find(function (d) { return d.draft_id === activeDraftId; });
            if (!refreshedDraft || (refreshedDraft.draft_body_sha256 && refreshedDraft.draft_body_sha256 !== activeBaseSha)) {
              conflictDetected = true;
            }
          }
          state.payload = next;
          if (conflictDetected) {
            setBanner("error", "This draft changed remotely. Cancel and reload before applying changes.");
          } else {
            state.banner = null;
          }
        }
      })
      .catch(function (err) {
        setBanner("error", "Refresh failed: " + (err && err.message ? err.message : "host error"));
      })
      .finally(function () {
        state.refreshing = false;
        render();
      });
  }

  function callDraftAction(params, successMsg) {
    state.busyDraftId = params.draftId;
    render();
    sendRequest("tools/call", { name: "app_manage_pending_draft", arguments: params })
      .then(function (res) {
        if (res && res.isError) {
          var errText = "Draft update blocked.";
          if (Array.isArray(res.content) && res.content[0] && res.content[0].text) {
            errText = String(res.content[0].text).slice(0, 240);
          }
          setBanner("error", errText);
          return;
        }
        var next = extractPayload(res);
        if (next) {
          state.payload = next;
        }
        state.editingDraftId = null;
        state.editBuffer = "";
        state.editBaseSha256 = null;
        state.rejectingDraftId = null;
        state.rejectReason = "";
        state.rejectBaseSha256 = null;
        setBanner("success", successMsg);
      })
      .catch(function (err) {
        setBanner("error", "Action failed: " + (err && err.message ? err.message : "host error"));
      })
      .finally(function () {
        state.busyDraftId = null;
        render();
      });
  }

  document.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("[data-action]") : null;
    if (!target) return;
    var action = target.getAttribute("data-action");
    if (action === "dismiss-banner") {
      setBanner(null, "");
      return;
    }
    if (action === "select-site") {
      var sid = Number(target.getAttribute("data-site-id"));
      state.selectedSiteId = state.selectedSiteId === sid ? null : sid;
      render();
      return;
    }
    if (action === "start-edit") {
      var edId = Number(target.getAttribute("data-draft-id"));
      var found = state.payload && Array.isArray(state.payload.pending_approvals)
        ? state.payload.pending_approvals.find(function (d) { return d.draft_id === edId; })
        : null;
      if (!found) return;
      if (found.draft_body_truncated) {
        state.busyDraftId = edId;
        render();
        sendRequest("tools/call", {
          name: "get_support_thread",
          arguments: { siteId: found.site_id, threadId: found.thread_id, includeCustomerDossier: false }
        })
          .then(function (res) {
            if (res && res.isError) {
              setBanner("error", "Could not load full draft text; editing blocked to avoid truncation.");
              return;
            }
            var parsed = null;
            if (Array.isArray(res && res.content) && res.content[0] && res.content[0].text) {
              try { parsed = JSON.parse(res.content[0].text); } catch (_e) { parsed = null; }
            }
            var drafts = parsed && Array.isArray(parsed.drafts) ? parsed.drafts : [];
            var fullDraft = drafts.find(function (dr) { return Number(dr.id) === edId; });
            if (!fullDraft || typeof fullDraft.body_text !== "string") {
              setBanner("error", "Full draft text unavailable; refresh before editing.");
              return;
            }
            state.editingDraftId = edId;
            state.rejectingDraftId = null;
            state.rejectBaseSha256 = null;
            state.editBuffer = fullDraft.body_text;
            state.editBaseSha256 = found.draft_body_sha256 || null;
          })
          .catch(function () {
            setBanner("error", "Could not load full draft text; editing blocked to avoid truncation.");
          })
          .finally(function () {
            state.busyDraftId = null;
            render();
          });
        return;
      }
      state.editingDraftId = edId;
      state.rejectingDraftId = null;
      state.rejectBaseSha256 = null;
      state.editBuffer = String(found.draft_body || "");
      state.editBaseSha256 = found.draft_body_sha256 || null;
      render();
      return;
    }
    if (action === "cancel-edit") {
      state.editingDraftId = null;
      state.editBuffer = "";
      state.editBaseSha256 = null;
      render();
      return;
    }
    if (action === "save-edit") {
      var saveId = Number(target.getAttribute("data-draft-id"));
      var box = document.getElementById("edit-box-" + saveId);
      var bodyText = box ? box.value.trim() : state.editBuffer.trim();
      if (!bodyText) {
        setBanner("error", "Draft text cannot be empty.");
        return;
      }
      var editArgs = {
        siteId: Number(target.getAttribute("data-site-id")),
        threadId: Number(target.getAttribute("data-thread-id")),
        draftId: saveId,
        action: "edit",
        bodyText: bodyText
      };
      if (state.editBaseSha256) {
        editArgs.expectedBodySha256 = state.editBaseSha256;
      }
      callDraftAction(editArgs, "Draft updated and re-checked for safety.");
      return;
    }
    if (action === "start-reject") {
      var startRejId = Number(target.getAttribute("data-draft-id"));
      var startRejItem = state.payload && Array.isArray(state.payload.pending_approvals)
        ? state.payload.pending_approvals.find(function (d) { return d.draft_id === startRejId; })
        : null;
      state.rejectingDraftId = startRejId;
      state.editingDraftId = null;
      state.editBaseSha256 = null;
      state.rejectReason = "";
      state.rejectBaseSha256 = startRejItem && startRejItem.draft_body_sha256 ? startRejItem.draft_body_sha256 : null;
      render();
      return;
    }
    if (action === "cancel-reject") {
      state.rejectingDraftId = null;
      state.rejectReason = "";
      state.rejectBaseSha256 = null;
      render();
      return;
    }
    if (action === "confirm-reject") {
      var rejId = Number(target.getAttribute("data-draft-id"));
      var rejArgs = {
        siteId: Number(target.getAttribute("data-site-id")),
        threadId: Number(target.getAttribute("data-thread-id")),
        draftId: rejId,
        action: "reject",
        reason: state.rejectReason.trim() || undefined
      };
      if (state.rejectBaseSha256) {
        rejArgs.expectedBodySha256 = state.rejectBaseSha256;
      }
      callDraftAction(rejArgs, "Draft rejected.");
      return;
    }
  });

  document.addEventListener("input", function (ev) {
    var t = ev.target;
    if (!t) return;
    if (t.hasAttribute && t.hasAttribute("data-draft-edit")) {
      state.editBuffer = t.value;
    } else if (t.hasAttribute && t.hasAttribute("data-draft-reason")) {
      state.rejectReason = t.value;
    }
  });

  var refreshBtnEl = document.getElementById("refresh-btn");
  if (refreshBtnEl) refreshBtnEl.addEventListener("click", refreshPulse);

  var clearFilterBtnEl = document.getElementById("clear-filter-btn");
  if (clearFilterBtnEl) {
    clearFilterBtnEl.addEventListener("click", function () {
      state.selectedSiteId = null;
      render();
    });
  }

  var askBtnEl = document.getElementById("ask-btn");
  if (askBtnEl) {
    askBtnEl.addEventListener("click", function () {
      if (!hostCaps || !hostCaps.message || !state.payload) return;
      var prompt = state.selectedSiteId != null
        ? "Summarize the traffic, search health, revenue, and pending drafts for site #" + state.selectedSiteId + " using Arcops."
        : "Summarize which products need attention first across traffic, search, revenue, and pending support drafts.";
      sendRequest("ui/message", { role: "user", content: [{ type: "text", text: prompt }] }).catch(function () {});
    });
  }

  // Register listener BEFORE sending ui/initialize so no notification is missed.
  window.addEventListener("message", function (event) {
    var data = event.data;
    if (!data || data.jsonrpc !== "2.0") return;

    // Response to one of our requests
    if (data.id != null && !data.method && pending.has(data.id)) {
      var entry = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) entry.reject(new Error(data.error.message || "RPC error"));
      else entry.resolve(data.result);
      return;
    }

    // Host requests (e.g. ping)
    if (data.id != null && data.method === "ping") {
      postRpc({ jsonrpc: "2.0", id: data.id, result: {} });
      return;
    }

    // Host notifications
    if (data.method === "ui/notifications/host-context-changed") {
      applyTheme(data.params);
      reportSize();
      return;
    }
    if (data.method === "ui/notifications/tool-input") {
      state.loadingArgs = data.params && data.params.arguments ? data.params.arguments : null;
      if (state.loadingArgs && typeof state.loadingArgs.siteId === "number") {
        state.selectedSiteId = state.loadingArgs.siteId;
      }
      render();
      return;
    }
    if (data.method === "ui/notifications/tool-result") {
      var parsed = extractPayload(data.params);
      if (parsed) {
        state.payload = parsed;
        state.banner = null;
      } else if (data.params && data.params.isError) {
        setBanner("error", "Could not load portfolio pulse.");
      }
      render();
      return;
    }
    if (data.method === "ui/notifications/tool-cancelled") {
      setBanner("error", "Tool call was cancelled.");
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    var ro = new ResizeObserver(function () { reportSize(); });
    var appEl = document.getElementById("app");
    if (appEl) ro.observe(appEl);
  }

  sendRequest("ui/initialize", {
    protocolVersion: "2026-01-26",
    appInfo: { name: "Arcops Pulse", version: "1.0.0" },
    appCapabilities: {}
  })
    .then(function (result) {
      if (result && result.hostCapabilities) {
        hostCaps = result.hostCapabilities;
      }
      if (result && result.hostContext) {
        applyTheme(result.hostContext);
      }
      sendNotification("ui/notifications/initialized", {});
      render();
    })
    .catch(function () {
      var updated = document.getElementById("updated-label");
      if (updated) updated.textContent = "Standalone preview";
      render();
    });
})();
</script>
</body>
</html>
`;

export function renderOpsPulseAppHtml(): string {
  return OPS_PULSE_HTML;
}
