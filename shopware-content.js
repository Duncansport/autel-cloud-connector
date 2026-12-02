// Content script injected into Shop-Ware Work Order pages (https://<your-shop>.shop-ware.com/work_orders/*)

(function () {
  const BUTTON_CLASS = "autel-attach-qtr-btn";
  const BROWSE_BTN_CLASS = "autel-browse-qtr-btn";

  // Pre-warm Autel Cloud session automatically when a Work Order is opened
  chrome.runtime.sendMessage({ type: "ENSURE_AUTEL_READY" }).catch(() => {});

  // Extract the 17-character VIN from the Shop-Ware Work Order DOM
  function getWorkOrderVin() {
    // 1. Check .vehicle-vin-editable in the vehicle detail modal
    const editableVinEl = document.querySelector(".vehicle-vin-editable");
    if (editableVinEl) {
      const text = editableVinEl.textContent.replace(/\s+/g, "").trim().toUpperCase();
      if (/^[A-HJ-NPR-Z0-9]{11,17}$/.test(text)) {
        return text;
      }
    }

    // 2. Check #vin-container .vin-box (combines the .lighter, .middle-two, and last 6 spans)
    const vinBox = document.querySelector("#vin-container .vin-box");
    if (vinBox) {
      const clone = vinBox.cloneNode(true);
      clone.querySelectorAll("i, .vin-copied-notice").forEach((el) => el.remove());
      const text = clone.textContent.replace(/\s+/g, "").trim().toUpperCase();
      if (/^[A-HJ-NPR-Z0-9]{11,17}$/.test(text)) {
        return text;
      }
    }

    // 3. Fallback: regex search inside .job-header-vehicle
    const vehicleSection = document.querySelector(".job-header-vehicle");
    if (vehicleSection) {
      const match = vehicleSection.textContent.replace(/\s+/g, " ").match(/\b([A-HJ-NPR-Z0-9]{17})\b/i);
      if (match) return match[1].toUpperCase();
    }

    return "";
  }

  // Locate the Notes composer textarea ("Write a new note") inside the active .editing-note container
  function findNoteTextarea() {
    const selectors = [
      ".editing-note textarea.note-text-form",
      "#note-box- textarea.note-text-form",
      'textarea.note-text-form[placeholder*="Write a new note" i]',
      'textarea[placeholder*="Write a new note" i]',
      ".notes-container .editing-note textarea"
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  // Locate the .editing-note container around the "Write a new note" composer box
  function findNoteComposerContainer() {
    const textarea = findNoteTextarea();
    if (!textarea) return document.querySelector(".js-note-body.editing-note, #note-box-");
    return (
      textarea.closest(".js-note-body.editing-note") ||
      textarea.closest("#note-box-") ||
      textarea.closest(".notes-box") ||
      textarea.parentElement
    );
  }

  // Convert Base64 string back to Uint8Array
  function base64ToUint8Array(base64) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  // Format timestamp nicely if numeric
  function formatReportTime(raw) {
    if (!raw) return "";
    const num = Number(raw);
    if (!isNaN(num) && num > 1000000000000) {
      return new Date(num).toLocaleString();
    }
    return String(raw);
  }

  // Set value on textarea.note-text-form and fire events so Shop-Ware enables the Draft button
  function setNoteText(noteInput, textToInsert, append = true) {
    if (!noteInput) return;
    noteInput.focus();
    noteInput.click();

    const existing = append && noteInput.value.trim() ? noteInput.value.trim() + "\n\n" : "";
    const finalValue = existing + textToInsert;
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
    if (nativeSetter) {
      nativeSetter.call(noteInput, finalValue);
    } else {
      noteInput.value = finalValue;
    }

    noteInput.dispatchEvent(new Event("focus", { bubbles: true }));
    noteInput.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: " ", keyCode: 32, which: 32 }));
    noteInput.dispatchEvent(new Event("input", { bubbles: true }));
    noteInput.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: " ", keyCode: 32, which: 32 }));
    noteInput.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // Wait for Shop-Ware's fileupload form to finish uploading the PDF to services.shop-ware.com
  async function waitForAttachmentUpload(composerContainer, initialAttachmentCount, timeoutMs = 12000) {
    const start = Date.now();
    const spinner = composerContainer.querySelector(".attachments-file-upload-spinner");
    let sawSpinner = false;

    while (Date.now() - start < timeoutMs) {
      const currentCount = composerContainer.querySelectorAll(".js-attachments-container .attachment").length;
      const spinnerVisible = spinner && spinner.style.display !== "none" && spinner.offsetParent !== null;
      if (spinnerVisible) {
        sawSpinner = true;
      }
      if (currentCount > initialAttachmentCount && !spinnerVisible) {
        await new Promise((r) => setTimeout(r, 250));
        return true;
      }
      if (sawSpinner && !spinnerVisible && Date.now() - start > 600) {
        await new Promise((r) => setTimeout(r, 250));
        return true;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  // Attach the PDF File to Shop-Ware's <form class="fileupload"> <input type="file" id="file-upload">
  async function attachPdfToNoteComposer(composerContainer, base64Data, filename) {
    if (!base64Data || !composerContainer) return false;
    const bytes = base64ToUint8Array(base64Data);
    const pdfFile = new File([bytes], filename, {
      type: "application/pdf",
      lastModified: Date.now()
    });

    const dt = new DataTransfer();
    dt.items.add(pdfFile);

    const initialCount = composerContainer.querySelectorAll(".js-attachments-container .attachment").length;

    const fileInput =
      composerContainer.querySelector('form.fileupload input[type="file"]#file-upload') ||
      composerContainer.querySelector('form.fileupload input[type="file"]') ||
      composerContainer.querySelector('input[type="file"]');

    if (fileInput) {
      try {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await waitForAttachmentUpload(composerContainer, initialCount, 12000);
        return true;
      } catch (e) {
        console.warn("[Autel-ShopWare] File input assignment failed:", e);
      }
    }

    return false;
  }

  // Click the ".js-note-draft-btn" ("Draft") button in the .editing-note composer
  function clickDraftButton(composerContainer) {
    const scope = composerContainer || document.querySelector(".js-note-body.editing-note, #note-box-") || document;
    const draftBtn = scope.querySelector("button.js-note-draft-btn") || scope.querySelector(".note-draft-btn");

    if (draftBtn) {
      if (draftBtn.disabled) {
        draftBtn.disabled = false;
        draftBtn.removeAttribute("disabled");
      }
      if (draftBtn.style && draftBtn.style.pointerEvents === "none") {
        draftBtn.style.pointerEvents = "auto";
      }
      draftBtn.click();
      return true;
    }
    return false;
  }

  // Show a floating toast notification in Shop-Ware
  function showShopWareToast(message, type = "info") {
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

  // Insert a fetched report package into the Shop-Ware Note composer and save as Draft
  async function applyReportToNoteComposer(report) {
    const cfg = await chrome.storage.local.get({
      includeShareText: true,
      attachPdfFile: true,
      autoClickDraft: true
    });

    let noteTextarea = findNoteTextarea();
    if (!noteTextarea) {
      const notesTab = Array.from(document.querySelectorAll("a, button, div, span")).find(
        (el) => (el.innerText || "").trim() === "Notes" && el.children.length <= 2
      );
      if (notesTab) {
        notesTab.click();
        await new Promise((r) => setTimeout(r, 400));
        noteTextarea = findNoteTextarea();
      }
    }

    if (!noteTextarea) {
      throw new Error("Could not find the 'Write a new note' box on the page. Please open the Notes sidebar.");
    }

    const composerContainer = findNoteComposerContainer();

    // 1. Insert the Share Link / Report Details into the Note box
    if (cfg.includeShareText) {
      const lines = [];
      const timeStr = formatReportTime(report.reportTime);
      lines.push(`📋 Autel ${report.dtypeName || "Quick Test Report"}${timeStr ? ` (${timeStr})` : ""}`);
      if (report.vin && report.vin !== "NO_VIN") {
        lines.push(`VIN: ${report.vin}`);
      }
      if (report.shareContent) {
        lines.push(report.shareContent.trim());
      } else if (report.shareLink) {
        lines.push(`Report Link: ${report.shareLink}`);
      } else if (report.cloudPreviewUrl) {
        lines.push(`Autel Cloud Link: ${report.cloudPreviewUrl}`);
      }
      setNoteText(noteTextarea, lines.join("\n"), true);
    }

    // 2. Attach the PDF File if available and enabled
    let pdfAttached = false;
    if (cfg.attachPdfFile && report.pdfBase64) {
      pdfAttached = await attachPdfToNoteComposer(composerContainer, report.pdfBase64, report.pdfFilename);
    }

    // 3. Click the "Draft" button if enabled
    if (cfg.autoClickDraft) {
      await new Promise((r) => setTimeout(r, pdfAttached ? 900 : 300));
      clickDraftButton(composerContainer);
    }

    const vehicleDesc = [report.year, report.make, report.model].filter(Boolean).join(" ") || report.vin;
    showShopWareToast(
      `Attached Autel Quick Test Report (${vehicleDesc}) as a Draft!`,
      "success"
    );
  }

  // Render an interactive modal allowing the Service Advisor to pick from recent Autel Cloud reports
  function openReportPickerModal({ candidates = [], targetVin = "", reason = "no_vin_match" }) {
    const existing = document.getElementById("autel-sw-picker-overlay");
    if (existing) existing.remove();

    const overlay = document.createElement("div");
    overlay.id = "autel-sw-picker-overlay";
    overlay.className = "autel-sw-modal-overlay";

    let bannerHtml = "";
    if (reason === "no_vin_match") {
      bannerHtml = `
        <div class="autel-sw-modal-banner autel-sw-modal-banner--warn">
          <strong>⚠️ No exact VIN match found in Autel Cloud for RO VIN <code>${targetVin}</code></strong>
          <div>If the Autel scanner could not read the vehicle's VIN, select the matching report from the list below to attach it to this RO:</div>
        </div>
      `;
    } else if (reason === "missing_ro_vin") {
      bannerHtml = `
        <div class="autel-sw-modal-banner autel-sw-modal-banner--warn">
          <strong>⚠️ No VIN detected on this Shop-Ware Work Order</strong>
          <div>Select a recent report from Autel Cloud below to attach it as a Draft note:</div>
        </div>
      `;
    } else {
      bannerHtml = `
        <div class="autel-sw-modal-banner autel-sw-modal-banner--info">
          <strong>📋 Recent Reports in Autel Cloud</strong>
          <div>Work Order VIN: <code>${targetVin || "Not detected"}</code> — Select any report below to preview or attach as a Draft note.</div>
        </div>
      `;
    }

    overlay.innerHTML = `
      <div class="autel-sw-modal" role="dialog" aria-modal="true">
        <div class="autel-sw-modal-header">
          <div class="autel-sw-modal-title">⚡ Select Autel Quick Test Report</div>
          <button type="button" class="autel-sw-modal-close" title="Close">&times;</button>
        </div>
        ${bannerHtml}
        <div class="autel-sw-modal-toolbar">
          <input type="text" class="autel-sw-modal-search" placeholder="Filter by Year, Make, Model, VIN, or RO#..." />
        </div>
        <div class="autel-sw-modal-list"></div>
      </div>
    `;

    document.body.appendChild(overlay);

    const closeBtn = overlay.querySelector(".autel-sw-modal-close");
    const searchInput = overlay.querySelector(".autel-sw-modal-search");
    const listContainer = overlay.querySelector(".autel-sw-modal-list");

    const closeModal = () => overlay.remove();
    closeBtn.addEventListener("click", closeModal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) closeModal();
    });

    function renderRows(filterText = "") {
      const q = filterText.trim().toLowerCase();
      const filtered = candidates.filter((item) => {
        if (!q) return true;
        const haystack = [
          item.year,
          item.make,
          item.model,
          item.vin,
          item.dtypeName,
          item.roNumber,
          item.productType,
          item.serialNo
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(q);
      });

      if (filtered.length === 0) {
        listContainer.innerHTML = `
          <div class="autel-sw-modal-empty">
            No matching reports found in Autel Cloud. Make sure the scan has been uploaded from the tablet.
          </div>
        `;
        return;
      }

      listContainer.innerHTML = "";
      filtered.forEach((item) => {
        const row = document.createElement("div");
        row.className = `autel-sw-report-row ${item.vinMatches ? "autel-sw-report-row--match" : ""}`;

        const vehicleTitle =
          [item.year, item.make, item.model].filter(Boolean).join(" ") || "Vehicle Details Not Specified";
        const timeStr = formatReportTime(item.reportTime) || "Unknown Time";

        let vinBadgeHtml = "";
        if (item.vinMatches) {
          vinBadgeHtml = `<span class="autel-sw-badge autel-sw-badge--match">✅ Matches RO VIN (${item.vin})</span>`;
        } else if (!item.hasVin) {
          vinBadgeHtml = `<span class="autel-sw-badge autel-sw-badge--novin">⚠️ No VIN Captured by Autel</span>`;
        } else {
          vinBadgeHtml = `<span class="autel-sw-badge autel-sw-badge--other">VIN: ${item.vin}</span>`;
        }

        const metaParts = [`🕒 ${timeStr}`];
        if (item.productType) {
          metaParts.push(`🔧 ${item.productType}${item.serialNo ? ` (${item.serialNo})` : ""}`);
        }
        if (item.roNumber) {
          metaParts.push(`RO#: ${item.roNumber}`);
        }

        row.innerHTML = `
          <div class="autel-sw-report-info">
            <div class="autel-sw-report-top">
              <span class="autel-sw-report-vehicle">${vehicleTitle}</span>
              <span class="autel-sw-badge autel-sw-badge--type">${item.dtypeName || "Diagnostics Report"}</span>
              ${vinBadgeHtml}
            </div>
            <div class="autel-sw-report-meta">${metaParts.join(" &nbsp;•&nbsp; ")}</div>
          </div>
          <div class="autel-sw-report-actions">
            <button type="button" class="autel-sw-btn-preview" title="Open PDF preview in new tab">👁️ Preview</button>
            <button type="button" class="autel-sw-btn-select">⚡ Attach as Draft</button>
          </div>
        `;

        const previewBtn = row.querySelector(".autel-sw-btn-preview");
        const selectBtn = row.querySelector(".autel-sw-btn-select");

        previewBtn.addEventListener("click", async () => {
          previewBtn.disabled = true;
          previewBtn.textContent = "Opening...";
          try {
            const res = await chrome.runtime.sendMessage({
              type: "GET_AUTEL_REPORT_PREVIEW_URL",
              reportId: item.reportId
            });
            if (res && res.ok && (res.url || res.previewUrl)) {
              window.open(res.url || res.previewUrl, "_blank", "noopener");
            } else {
              showShopWareToast(res?.error || "Could not open report preview.", "error");
            }
          } catch (e) {
            showShopWareToast(e.message || "Error opening preview.", "error");
          } finally {
            previewBtn.disabled = false;
            previewBtn.textContent = "👁️ Preview";
          }
        });

        selectBtn.addEventListener("click", async () => {
          selectBtn.disabled = true;
          selectBtn.innerHTML = `<span class="autel-sw-spinner"></span> Attaching...`;
          try {
            const res = await chrome.runtime.sendMessage({
              type: "FETCH_AUTEL_REPORT_BY_ID",
              reportId: item.reportId,
              record: item,
              vin: targetVin
            });
            if (!res || !res.ok || !res.data) {
              throw new Error(res?.error || "Failed to download selected report.");
            }
            closeModal();
            await applyReportToNoteComposer(res.data);
          } catch (e) {
            showShopWareToast(e.message || "Error attaching report.", "error");
            selectBtn.disabled = false;
            selectBtn.textContent = "⚡ Attach as Draft";
          }
        });

        listContainer.appendChild(row);
      });
    }

    searchInput.addEventListener("input", () => renderRows(searchInput.value));
    renderRows("");
  }

  // Main click handler when Service Advisor clicks "⚡ Attach Quick Test Report"
  async function handleAttachReportClick() {
    const vin = getWorkOrderVin();

    const allBtns = document.querySelectorAll(`.${BUTTON_CLASS}`);
    allBtns.forEach((b) => {
      b.disabled = true;
      b.dataset.originalLabel = b.dataset.originalLabel || b.innerHTML;
      b.innerHTML = `<span class="autel-sw-spinner"></span> ${
        vin ? `Finding Report (${vin.slice(-6)})...` : "Loading Reports..."
      }`;
    });

    if (vin) {
      showShopWareToast(`Searching Autel Cloud for VIN ${vin}...`, "info");
    }

    try {
      const response = await chrome.runtime.sendMessage({
        type: "FETCH_AUTEL_REPORT_FOR_VIN",
        vin
      });

      if (!response || !response.ok) {
        throw new Error(response?.error || "Failed to fetch report from Autel Cloud.");
      }

      const result = response.data;

      // If no report matched the RO's VIN (e.g. Autel couldn't grab the VIN), show the interactive picker!
      if (result && result.needsSelection) {
        openReportPickerModal({
          candidates: result.candidates || [],
          targetVin: vin,
          reason: result.reason || "no_vin_match"
        });
        return;
      }

      await applyReportToNoteComposer(result);
    } catch (err) {
      console.error("[Autel-ShopWare] Error attaching report:", err);
      showShopWareToast(err.message || "Error attaching Autel report.", "error");
    } finally {
      allBtns.forEach((b) => {
        b.disabled = false;
        if (b.dataset.originalLabel) {
          b.innerHTML = b.dataset.originalLabel;
        }
      });
    }
  }

  // Click handler for the "📋 Browse" button to view/select from all recent Autel Cloud reports
  async function handleBrowseReportsClick(browseBtn) {
    const vin = getWorkOrderVin();
    const origHtml = browseBtn.innerHTML;
    browseBtn.disabled = true;
    browseBtn.innerHTML = `<span class="autel-sw-spinner"></span>`;

    try {
      const res = await chrome.runtime.sendMessage({
        type: "LIST_RECENT_AUTEL_REPORTS",
        vin
      });
      if (!res || !res.ok) {
        throw new Error(res?.error || "Failed to load recent reports from Autel Cloud.");
      }
      openReportPickerModal({
        candidates: res.candidates || [],
        targetVin: vin,
        reason: "manual_browse"
      });
    } catch (e) {
      showShopWareToast(e.message || "Could not load reports list.", "error");
    } finally {
      browseBtn.disabled = false;
      browseBtn.innerHTML = origHtml;
    }
  }

  function createAttachButton(compact = false) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `${BUTTON_CLASS} ${compact ? "autel-attach-qtr-btn--compact" : ""}`;
    btn.innerHTML = `<span>⚡ Attach Quick Test Report</span>`;
    btn.title = "Find matching VIN report on Autel Cloud (or pick from list if no VIN match) and post as Draft";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleAttachReportClick();
    });
    return btn;
  }

  function createBrowseButton(compact = false) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `${BROWSE_BTN_CLASS} ${compact ? "autel-browse-qtr-btn--compact" : ""}`;
    btn.innerHTML = `<span>📋 List</span>`;
    btn.title = "Browse and select from recent reports in Autel Cloud";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleBrowseReportsClick(btn);
    });
    return btn;
  }

  // Inject the buttons into the Notes section and next to the VIN
  function injectButtons() {
    // 1. Inject above the "Write a new note" composer in the Notes sidebar
    const noteTextarea = findNoteTextarea();
    if (noteTextarea && !document.querySelector(".autel-notes-btn-wrapper")) {
      const wrapper = document.createElement("div");
      wrapper.className = "autel-notes-btn-wrapper";
      wrapper.appendChild(createAttachButton(false));
      wrapper.appendChild(createBrowseButton(false));
      noteTextarea.parentElement.insertBefore(wrapper, noteTextarea);
    }

    // 2. Also inject compact buttons right next to the VIN in the Vehicle header box
    const vinContainer = document.querySelector("#vin-container");
    if (vinContainer && !vinContainer.querySelector(`.${BUTTON_CLASS}`)) {
      vinContainer.appendChild(createAttachButton(true));
      vinContainer.appendChild(createBrowseButton(true));
    }
  }

  // Observe DOM changes since Shop-Ware loads sections dynamically
  injectButtons();
  const observer = new MutationObserver(() => {
    injectButtons();
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();
