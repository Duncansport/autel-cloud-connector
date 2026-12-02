// Tekmetric content script (UNTESTED: written without access to a Tekmetric account).
//
// Tekmetric's page layout isn't public, so this script doesn't try to type into
// Tekmetric's own note fields or press its buttons. Instead it:
//   1. shows two floating buttons (bottom right) on Tekmetric pages,
//   2. reads the VIN from whatever is on screen (or lets you pick a report),
//   3. finds the matching Autel Cloud report (same lookup as the Shop-Ware version),
//   4. shows a panel with the note text (copy, or insert into the note box you last clicked),
//      the PDF to download, and the report link to open.
// You then paste the text / drop the PDF wherever your shop keeps it on the RO.

(function () {
  if (window.__autelTekmetricLoaded) return;
  window.__autelTekmetricLoaded = true;

  // Skip Tekmetric's sign-in pages
  if (/login|signin|sign-in|auth/i.test(location.pathname)) return;

  const BUTTON_CLASS = "autel-attach-qtr-btn";
  const BROWSE_BTN_CLASS = "autel-browse-qtr-btn";

  // Remember the last text box the user clicked, so "Insert into note box" can fill it
  let lastEditable = null;
  document.addEventListener(
    "focusin",
    (e) => {
      const el = e.target;
      if (!el || el.closest?.(".autel-sw-modal-overlay, .autel-tm-widget")) return;
      if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|search)?$/i.test(el.type || "")) || el.isContentEditable) {
        lastEditable = el;
      }
    },
    true
  );

  function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // ---------------------------------------------------------------------------
  // VIN detection
  // ---------------------------------------------------------------------------
  const VIN_RE = /\b([A-HJ-NPR-Z0-9]{17})\b/g;
  const TRANSLIT = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
  const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

  function looksLikeVin(v) {
    return /[0-9]/.test(v) && /[A-Z]/.test(v);
  }

  // North American check digit (position 9). Many non-US-market VINs fail it, so it's only a tiebreaker.
  function hasValidCheckDigit(v) {
    let sum = 0;
    for (let i = 0; i < 17; i++) {
      const ch = v[i];
      const val = /[0-9]/.test(ch) ? Number(ch) : TRANSLIT[ch];
      if (val === undefined) return false;
      sum += val * WEIGHTS[i];
    }
    const rem = sum % 11;
    return v[8] === (rem === 10 ? "X" : String(rem));
  }

  function getWorkOrderVin() {
    // 1. Elements labelled "VIN" (label text followed by the value nearby)
    const labelled = [];
    document.querySelectorAll("label, span, div, dt, th, p").forEach((el) => {
      if (el.children.length > 3) return;
      const own = (el.textContent || "").trim();
      if (!/^VIN\b/i.test(own) || own.length > 40) return;
      const scope = el.parentElement || el;
      const text = (scope.textContent || "").toUpperCase().replace(/\s+/g, " ");
      for (const m of text.matchAll(VIN_RE)) {
        if (looksLikeVin(m[1])) labelled.push(m[1]);
      }
    });

    // 2. Any VIN-shaped text on the page, ignoring our own panels
    const bodyClone = document.body.cloneNode(true);
    bodyClone.querySelectorAll(".autel-sw-modal-overlay, .autel-tm-widget, script, style").forEach((n) => n.remove());
    const pageText = (bodyClone.innerText || bodyClone.textContent || "").toUpperCase();
    const anywhere = [];
    for (const m of pageText.matchAll(VIN_RE)) {
      if (looksLikeVin(m[1])) anywhere.push(m[1]);
    }

    const candidates = [...new Set([...labelled, ...anywhere])];
    if (candidates.length === 0) return "";
    return candidates.find(hasValidCheckDigit) || candidates[0];
  }

  // ---------------------------------------------------------------------------
  // UI helpers
  // ---------------------------------------------------------------------------
  function formatReportTime(raw) {
    if (!raw) return "";
    const num = Number(raw);
    if (!isNaN(num) && num > 1000000000000) return new Date(num).toLocaleString();
    return String(raw);
  }

  function showToast(message, type = "info") {
    let toast = document.getElementById("autel-shopware-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "autel-shopware-toast";
      document.body.appendChild(toast);
    }
    toast.className = `autel-sw-toast autel-sw-toast--${type}`;
    toast.textContent = message;
    toast.style.opacity = "1";
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => {
      toast.style.opacity = "0";
    }, 5500);
  }

  function base64ToBlob(base64, type) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  function downloadPdf(report) {
    const blob = base64ToBlob(report.pdfBase64, "application/pdf");
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = report.pdfFilename || "Autel_Report.pdf";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function insertIntoEditable(el, text) {
    if (!el || !document.contains(el)) return false;
    el.focus();
    if (el.isContentEditable) {
      document.execCommand("insertText", false, text);
      return true;
    }
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    const existing = el.value ? el.value.replace(/\s+$/, "") + "\n\n" : "";
    if (setter) setter.call(el, existing + text);
    else el.value = existing + text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  function buildNoteText(report) {
    const lines = [];
    const timeStr = formatReportTime(report.reportTime);
    lines.push(`Autel ${report.dtypeName || "Quick Test Report"}${timeStr ? ` (${timeStr})` : ""}`);
    if (report.vin && report.vin !== "NO_VIN") lines.push(`VIN: ${report.vin}`);
    if (report.shareContent) lines.push(report.shareContent.trim());
    else if (report.shareLink) lines.push(`Report Link: ${report.shareLink}`);
    else if (report.cloudPreviewUrl) lines.push(`Autel Cloud Link: ${report.cloudPreviewUrl}`);
    return lines.join("\n");
  }

  function makeOverlay(title) {
    document.getElementById("autel-sw-picker-overlay")?.remove();
    const overlay = document.createElement("div");
    overlay.id = "autel-sw-picker-overlay";
    overlay.className = "autel-sw-modal-overlay";
    overlay.innerHTML = `
      <div class="autel-sw-modal" role="dialog" aria-modal="true">
        <div class="autel-sw-modal-header">
          <div class="autel-sw-modal-title">${escapeHtml(title)}</div>
          <button type="button" class="autel-sw-modal-close" title="Close">&times;</button>
        </div>
        <div class="autel-sw-modal-content"></div>
      </div>`;
    document.body.appendChild(overlay);
    const close = () => overlay.remove();
    overlay.querySelector(".autel-sw-modal-close").addEventListener("click", close);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    return { overlay, content: overlay.querySelector(".autel-sw-modal-content"), close };
  }

  // ---------------------------------------------------------------------------
  // Result panel: copy / insert text, download PDF, open link
  // ---------------------------------------------------------------------------
  async function showReportPanel(report) {
    const cfg = await chrome.storage.local.get({ includeShareText: true, attachPdfFile: true });
    const vehicle = [report.year, report.make, report.model].filter(Boolean).join(" ") || report.vin || "Vehicle";
    const noteText = buildNoteText(report);
    const link = report.shareLink || report.cloudPreviewUrl || "";
    const { content, close } = makeOverlay(`Autel report: ${vehicle}`);

    content.innerHTML = `
      <div class="autel-tm-result-body">
        <div class="autel-tm-result-hint">
          Copy the text into the RO's notes (or click a note box in Tekmetric first, then use "Insert into note box"),
          and attach the downloaded PDF wherever your shop keeps files on the RO.
        </div>
        <textarea class="autel-tm-result-text" readonly></textarea>
        <div class="autel-tm-result-actions">
          <button type="button" class="${BUTTON_CLASS} autel-attach-qtr-btn--compact" data-act="copy">Copy note text</button>
          <button type="button" class="${BROWSE_BTN_CLASS}" data-act="insert">Insert into note box</button>
          <button type="button" class="${BROWSE_BTN_CLASS}" data-act="pdf">Download PDF</button>
          <button type="button" class="${BROWSE_BTN_CLASS}" data-act="open">Open report</button>
        </div>
      </div>`;

    content.querySelector(".autel-tm-result-text").value = noteText;
    const btn = (act) => content.querySelector(`[data-act="${act}"]`);

    if (!report.pdfBase64) btn("pdf").style.display = "none";
    if (!link) btn("open").style.display = "none";
    if (!lastEditable || !document.contains(lastEditable)) btn("insert").style.display = "none";

    btn("copy").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(noteText);
        showToast("Note text copied. Paste it into the RO.", "success");
      } catch (_) {
        const ta = content.querySelector(".autel-tm-result-text");
        ta.focus();
        ta.select();
        showToast("Press Ctrl+C to copy the selected text.", "info");
      }
    });
    btn("insert").addEventListener("click", () => {
      const target = lastEditable;
      close();
      if (insertIntoEditable(target, noteText)) showToast("Report text added to the note box. Save it in Tekmetric.", "success");
      else showToast("That note box is gone. Click it again, then reopen the report.", "error");
    });
    btn("pdf").addEventListener("click", () => downloadPdf(report));
    btn("open").addEventListener("click", () => window.open(link, "_blank", "noopener"));

    // Honour the popup options: auto-copy the text and auto-download the PDF
    if (cfg.includeShareText) {
      navigator.clipboard.writeText(noteText).catch(() => {});
    }
    if (cfg.attachPdfFile && report.pdfBase64) {
      downloadPdf(report);
    }
    showToast(`Found the Autel report for ${vehicle}.`, "success");
  }

  // ---------------------------------------------------------------------------
  // Report picker (when no report matches the VIN, or "List" is clicked)
  // ---------------------------------------------------------------------------
  function openReportPicker({ candidates = [], targetVin = "", reason = "no_vin_match" }) {
    const { content, close } = makeOverlay("Select Autel Quick Test Report");
    const vinTxt = escapeHtml(targetVin || "Not detected");

    let banner;
    if (reason === "no_vin_match") {
      banner = `<div class="autel-sw-modal-banner autel-sw-modal-banner--warn"><strong>No Autel report matches VIN <code>${vinTxt}</code></strong><div>If the scan tool couldn't read the VIN, pick the right report below.</div></div>`;
    } else if (reason === "missing_ro_vin") {
      banner = `<div class="autel-sw-modal-banner autel-sw-modal-banner--warn"><strong>No VIN found on this page</strong><div>Pick a recent report from Autel Cloud below.</div></div>`;
    } else {
      banner = `<div class="autel-sw-modal-banner autel-sw-modal-banner--info"><strong>Recent reports in Autel Cloud</strong><div>VIN on this page: <code>${vinTxt}</code></div></div>`;
    }

    content.innerHTML = `
      ${banner}
      <div class="autel-sw-modal-toolbar">
        <input type="text" class="autel-sw-modal-search" placeholder="Filter by year, make, model, VIN or RO#..." />
      </div>
      <div class="autel-sw-modal-list"></div>`;

    const search = content.querySelector(".autel-sw-modal-search");
    const list = content.querySelector(".autel-sw-modal-list");

    function render(filter = "") {
      const q = filter.trim().toLowerCase();
      const rows = candidates.filter((c) =>
        !q ||
        [c.year, c.make, c.model, c.vin, c.dtypeName, c.roNumber, c.productType, c.serialNo].join(" ").toLowerCase().includes(q)
      );
      if (rows.length === 0) {
        list.innerHTML = `<div class="autel-sw-modal-empty">No matching reports in Autel Cloud. Make sure the scan was uploaded from the tablet.</div>`;
        return;
      }
      list.innerHTML = "";
      rows.forEach((item) => {
        const row = document.createElement("div");
        row.className = `autel-sw-report-row ${item.vinMatches ? "autel-sw-report-row--match" : ""}`;
        const title = [item.year, item.make, item.model].filter(Boolean).join(" ") || "Vehicle not specified";
        let vinBadge;
        if (item.vinMatches) vinBadge = `<span class="autel-sw-badge autel-sw-badge--match">Matches VIN (${escapeHtml(item.vin)})</span>`;
        else if (!item.hasVin) vinBadge = `<span class="autel-sw-badge autel-sw-badge--novin">No VIN captured by Autel</span>`;
        else vinBadge = `<span class="autel-sw-badge autel-sw-badge--other">VIN: ${escapeHtml(item.vin)}</span>`;
        const meta = [formatReportTime(item.reportTime) || "Unknown time"];
        if (item.productType) meta.push(`${item.productType}${item.serialNo ? ` (${item.serialNo})` : ""}`);
        if (item.roNumber) meta.push(`RO#: ${item.roNumber}`);

        row.innerHTML = `
          <div class="autel-sw-report-info">
            <div class="autel-sw-report-top">
              <span class="autel-sw-report-vehicle">${escapeHtml(title)}</span>
              <span class="autel-sw-badge autel-sw-badge--type">${escapeHtml(item.dtypeName || "Diagnostics Report")}</span>
              ${vinBadge}
            </div>
            <div class="autel-sw-report-meta">${meta.map(escapeHtml).join(" &nbsp;•&nbsp; ")}</div>
          </div>
          <div class="autel-sw-report-actions">
            <button type="button" class="autel-sw-btn-preview">Preview</button>
            <button type="button" class="autel-sw-btn-select">Use this report</button>
          </div>`;

        const previewBtn = row.querySelector(".autel-sw-btn-preview");
        const selectBtn = row.querySelector(".autel-sw-btn-select");

        previewBtn.addEventListener("click", async () => {
          previewBtn.disabled = true;
          try {
            const res = await chrome.runtime.sendMessage({ type: "GET_AUTEL_REPORT_PREVIEW_URL", reportId: item.reportId });
            if (res?.ok && (res.url || res.previewUrl)) window.open(res.url || res.previewUrl, "_blank", "noopener");
            else showToast(res?.error || "Could not open report preview.", "error");
          } catch (e) {
            showToast(e.message || "Error opening preview.", "error");
          } finally {
            previewBtn.disabled = false;
          }
        });

        selectBtn.addEventListener("click", async () => {
          selectBtn.disabled = true;
          selectBtn.innerHTML = `<span class="autel-sw-spinner"></span> Loading...`;
          try {
            const res = await chrome.runtime.sendMessage({ type: "FETCH_AUTEL_REPORT_BY_ID", reportId: item.reportId, record: item, vin: targetVin });
            if (!res?.ok || !res.data) throw new Error(res?.error || "Failed to download the selected report.");
            close();
            await showReportPanel(res.data);
          } catch (e) {
            showToast(e.message || "Error loading report.", "error");
            selectBtn.disabled = false;
            selectBtn.textContent = "Use this report";
          }
        });

        list.appendChild(row);
      });
    }

    search.addEventListener("input", () => render(search.value));
    render("");
  }

  // ---------------------------------------------------------------------------
  // Button handlers
  // ---------------------------------------------------------------------------
  async function handleFind(btn) {
    const vin = getWorkOrderVin();
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="autel-sw-spinner"></span> ${vin ? `Finding (${vin.slice(-6)})...` : "Loading..."}`;
    if (vin) showToast(`Searching Autel Cloud for VIN ${vin}...`, "info");
    try {
      const res = await chrome.runtime.sendMessage({ type: "FETCH_AUTEL_REPORT_FOR_VIN", vin });
      if (!res?.ok) throw new Error(res?.error || "Failed to fetch report from Autel Cloud.");
      if (res.data?.needsSelection) {
        openReportPicker({ candidates: res.data.candidates || [], targetVin: vin, reason: res.data.reason || "no_vin_match" });
      } else {
        await showReportPanel(res.data);
      }
    } catch (e) {
      showToast(e.message || "Error finding the Autel report.", "error");
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }

  async function handleList(btn) {
    const vin = getWorkOrderVin();
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="autel-sw-spinner"></span>`;
    try {
      const res = await chrome.runtime.sendMessage({ type: "LIST_RECENT_AUTEL_REPORTS", vin });
      if (!res?.ok) throw new Error(res?.error || "Failed to load recent reports.");
      openReportPicker({ candidates: res.candidates || [], targetVin: vin, reason: "manual_browse" });
    } catch (e) {
      showToast(e.message || "Could not load the reports list.", "error");
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
    }
  }

  function injectWidget() {
    if (document.querySelector(".autel-tm-widget")) return;
    const widget = document.createElement("div");
    widget.className = "autel-tm-widget";

    const find = document.createElement("button");
    find.type = "button";
    find.className = BUTTON_CLASS;
    find.innerHTML = "<span>⚡ Autel Report</span>";
    find.title = "Find the Autel Cloud report for the VIN on this page";
    find.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the note box
    find.addEventListener("click", () => handleFind(find));

    const browse = document.createElement("button");
    browse.type = "button";
    browse.className = BROWSE_BTN_CLASS;
    browse.innerHTML = "<span>📋 List</span>";
    browse.title = "Pick from recent Autel Cloud reports";
    browse.addEventListener("mousedown", (e) => e.preventDefault());
    browse.addEventListener("click", () => handleList(browse));

    widget.append(find, browse);
    document.body.appendChild(widget);
  }

  // Tekmetric is a single-page app; keep the widget present as pages change
  chrome.runtime.sendMessage({ type: "ENSURE_AUTEL_READY" }).catch(() => {});
  injectWidget();
  new MutationObserver(() => injectWidget()).observe(document.body, { childList: true });
})();
