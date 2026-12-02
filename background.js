// Background Service Worker for Autel Cloud <-> Shop-Ware Integration

const AUTEL_GATEWAY = "https://cloud-us.autel.com";
const AUTEL_CLOUD_URL = "https://cloud-us.autel.com/fileManagement/reportManagement";

// ----------------------------------------------------------------------------
// Autel password storage: AES-GCM encrypted in chrome.storage.local (this PC only).
// The key is a non-extractable WebCrypto key in this extension's IndexedDB.
// ----------------------------------------------------------------------------
let cryptoKeyPromise = null;
function openKeyDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("autel-connector-keys", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("keys");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function getCryptoKey() {
  if (cryptoKeyPromise) return cryptoKeyPromise;
  cryptoKeyPromise = (async () => {
    const db = await openKeyDb();
    const existing = await new Promise((resolve, reject) => {
      const q = db.transaction("keys", "readonly").objectStore("keys").get("main");
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => reject(q.error);
    });
    if (existing) return existing;
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    await new Promise((resolve, reject) => {
      const tx = db.transaction("keys", "readwrite");
      tx.objectStore("keys").put(key, "main");
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    return key;
  })().catch((e) => { cryptoKeyPromise = null; throw e; });
  return cryptoKeyPromise;
}
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function encryptText(text) {
  const key = await getCryptoKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(text));
  return { iv: toB64(iv), data: toB64(data) };
}
async function decryptText(blob) {
  if (!blob?.iv || !blob?.data) return "";
  try {
    const key = await getCryptoKey();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(blob.iv) }, key, fromB64(blob.data));
    return new TextDecoder().decode(plain);
  } catch (_) {
    return "";
  }
}

// Ensure default settings exist on install / startup; returns the login (password decrypted)
async function ensureDefaultSettings() {
  const current = await chrome.storage.local.get([
    "autelEmail",
    "autelPassword",
    "autelPasswordEnc",
    "autoLoginEnabled",
    "includeShareText",
    "attachPdfFile",
    "autoClickDraft"
  ]);

  const updates = {};
  if (typeof current.autoLoginEnabled !== "boolean") updates.autoLoginEnabled = true;
  if (typeof current.includeShareText !== "boolean") updates.includeShareText = true;
  if (typeof current.attachPdfFile !== "boolean") updates.attachPdfFile = true;
  if (typeof current.autoClickDraft !== "boolean") updates.autoClickDraft = true;

  let password = await decryptText(current.autelPasswordEnc);
  // One-time migration from older versions that saved the password unencrypted
  if (current.autelPassword) {
    if (!password) password = current.autelPassword;
    updates.autelPasswordEnc = await encryptText(password);
    await chrome.storage.local.remove("autelPassword");
  }

  if (Object.keys(updates).length > 0) {
    await chrome.storage.local.set(updates);
  }

  // Login pushed by the shop's Google Admin console (Chrome managed policy) takes priority,
  // so no one has to type it on each computer.
  let managed = {};
  try {
    managed = (await chrome.storage.managed.get(["autelEmail", "autelPassword"])) || {};
  } catch (_) {}
  if (managed.autelEmail && managed.autelPassword) {
    return {
      autelEmail: managed.autelEmail,
      autelPassword: managed.autelPassword,
      autoLoginEnabled: current.autoLoginEnabled !== false,
      managed: true
    };
  }

  return {
    autelEmail: current.autelEmail || "",
    autelPassword: password,
    autoLoginEnabled: current.autoLoginEnabled !== false,
    managed: false
  };
}

// Only the extension's own popup may read/change the saved login
const isOwnExtensionPage = (sender) => sender?.id === chrome.runtime.id && !sender.tab;

chrome.runtime.onInstalled.addListener(() => {
  ensureDefaultSettings();
});
ensureDefaultSettings();

// Build standard headers expected by cloud-us.autel.com/api
function buildAutelHeaders(token) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "America/New_York";
  return {
    "Content-Type": "application/json;charset=utf-8",
    "autel-token": token,
    "version": "0.1.0",
    "language": "en-US",
    "accept-language": "en-US",
    "X-Region": "US",
    "appId": "UserCenter",
    "appCode": "dataManagementCenter",
    "time-zone": tz
  };
}

// Execute auto-login directly in the MAIN world of Autel's Vue 2 SSO page (autel-cloud-pc-web-base-prod.autel.com)
async function executeAutoLoginInTab(tabId) {
  const cfg = await ensureDefaultSettings();
  if (!cfg.autoLoginEnabled || !cfg.autelEmail || !cfg.autelPassword) return;

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      args: [cfg.autelEmail, cfg.autelPassword],
      func: (email, password) => {
        try {
          if (window.__autelAutoLoginRunning) return;

          // Helper to set native input value and trigger Vue v-model listeners
          const setInputVal = (el, val) => {
            if (!el) return;
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
            if (setter) {
              setter.call(el, val);
            } else {
              el.value = val;
            }
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            el.dispatchEvent(new Event("blur", { bubbles: true }));
          };

          // 1. Try Vue 2 component instance on .form-card or .accountLogin
          const formCard = document.querySelector(".form-card") || document.querySelector(".accountLogin")?.closest("div");
          const vm = formCard?.__vue__ || document.querySelector(".accountLogin")?.__vue__;

          if (vm && vm.loginForm && typeof vm.handleLogin === "function") {
            if (vm.isPending) return;
            window.__autelAutoLoginRunning = true;
            setTimeout(() => {
              window.__autelAutoLoginRunning = false;
            }, 6000);

            const triggerVueLogin = () => {
              vm.isAccountLogin = true;
              if (typeof vm.$set === "function") {
                vm.$set(vm.loginForm, "account", email);
                vm.$set(vm.loginForm, "password", password);
              } else {
                vm.loginForm.account = email;
                vm.loginForm.password = password;
              }
              const inputs = document.querySelectorAll('.accountLogin input:not([type="hidden"])');
              if (inputs.length >= 2) {
                setInputVal(inputs[0], email);
                setInputVal(inputs[1], password);
              }
              setTimeout(() => {
                if (!vm.isPending) {
                  vm.handleLogin();
                }
              }, 250);
            };

            // Wait briefly if policyId is still being fetched by created() hook
            if (vm.policyId) {
              triggerVueLogin();
            } else {
              setTimeout(triggerVueLogin, 700);
            }
            return;
          }

          // 2. Fallback: standard DOM input fill + button click
          const passInput = document.querySelector('input[type="password"]');
          if (!passInput) return;

          const allInputs = Array.from(
            document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])')
          );
          const passIdx = allInputs.indexOf(passInput);
          const userInput = passIdx > 0 ? allInputs[passIdx - 1] : allInputs[0];
          if (!userInput) return;

          window.__autelAutoLoginRunning = true;
          setTimeout(() => {
            window.__autelAutoLoginRunning = false;
          }, 6000);

          setInputVal(userInput, email);
          setInputVal(passInput, password);

          setTimeout(() => {
            const loginBtn =
              document.querySelector(".loginBtn .el-button") ||
              Array.from(document.querySelectorAll("button, .el-button")).find((b) =>
                /^(log\s*in|sign\s*in)$/i.test((b.innerText || "").trim())
              );
            if (loginBtn) {
              loginBtn.click();
            }
          }, 350);
        } catch (err) {
          console.warn("[Autel Auto-Login] Error in MAIN world login:", err);
        }
      }
    });
  } catch (_) {}
}

// Monitor tab updates to auto-login on Autel SSO and immediately capture tokens on cloud-us.autel.com
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab?.url || "";
  if (!url) return;

  // If tab is on Autel's SSO login page, run auto-login
  if (
    url.includes("autel-cloud-pc-web-base-prod.autel.com") ||
    url.includes("pro.autel.com") ||
    url.includes("/home/accountLogin")
  ) {
    setTimeout(() => executeAutoLoginInTab(tabId), 500);
    setTimeout(() => executeAutoLoginInTab(tabId), 1500);
    setTimeout(() => executeAutoLoginInTab(tabId), 3000);
  }

  // If tab is on cloud-us.autel.com, extract token right away
  if (url.includes("cloud-us.autel.com") && (changeInfo.status === "complete" || url.includes("token=Bearer"))) {
    chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          try {
            const params = new URLSearchParams(window.location.search);
            const urlTok = params.get("token");
            if (urlTok && urlTok.startsWith("Bearer")) {
              localStorage.setItem("autel-token", urlTok);
              return urlTok;
            }
            return localStorage.getItem("autel-token") || "";
          } catch (_) {
            return "";
          }
        }
      })
      .then((results) => {
        const tok = results?.[0]?.result;
        if (tok && tok.startsWith("Bearer")) {
          chrome.storage.local.set({ autelToken: tok, autelTokenUpdatedAt: Date.now() });
          chrome.runtime.sendMessage({ type: "AUTEL_TOKEN_CAPTURED", token: tok }).catch(() => {});
        }
      })
      .catch(() => {});
  }
});

// Retrieve existing token from open Autel tabs (via scripting or messaging), cookies, or local storage
async function getStoredAutelToken() {
  // 1. Check open cloud-us.autel.com tabs first
  try {
    const tabs = await chrome.tabs.query({ url: "https://cloud-us.autel.com/*" });
    for (const tab of tabs) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            try {
              const urlParams = new URLSearchParams(window.location.search);
              const urlToken = urlParams.get("token");
              if (urlToken && urlToken.startsWith("Bearer")) {
                localStorage.setItem("autel-token", urlToken);
                return urlToken;
              }
              return localStorage.getItem("autel-token") || "";
            } catch (_) {
              return "";
            }
          }
        });
        const tok = results && results[0] && results[0].result;
        if (tok && tok.startsWith("Bearer")) {
          await chrome.storage.local.set({ autelToken: tok, autelTokenUpdatedAt: Date.now() });
          return tok;
        }
      } catch (_) {}

      try {
        const res = await chrome.tabs.sendMessage(tab.id, { type: "GET_LOCAL_AUTEL_TOKEN" });
        if (res && res.token && res.token.startsWith("Bearer")) {
          await chrome.storage.local.set({ autelToken: res.token, autelTokenUpdatedAt: Date.now() });
          return res.token;
        }
      } catch (_) {}
    }
  } catch (_) {}

  // 2. Check Admin-Token cookie on cloud-us.autel.com
  try {
    const cookie = await chrome.cookies.get({ url: "https://cloud-us.autel.com", name: "Admin-Token" });
    if (cookie && cookie.value) {
      const val = decodeURIComponent(cookie.value);
      if (val.startsWith("Bearer")) {
        await chrome.storage.local.set({ autelToken: val, autelTokenUpdatedAt: Date.now() });
        return val;
      }
    }
  } catch (_) {}

  // 3. Check chrome.storage.local
  const data = await chrome.storage.local.get(["autelToken"]);
  if (data.autelToken && data.autelToken.startsWith("Bearer")) {
    return data.autelToken;
  }

  return "";
}

let activeTokenRefreshPromise = null;

// Automatically open a tab to cloud-us.autel.com, auto-login with saved credentials, and capture a fresh token
async function refreshAutelTokenViaBackgroundTab(options = {}) {
  const { active = false, keepTabOpen = false } = options;

  if (activeTokenRefreshPromise && !active) {
    return activeTokenRefreshPromise;
  }

  const promise = new Promise(async (resolve, reject) => {
    let createdTabId = null;
    let settled = false;
    let pollInterval = null;

    const cleanup = () => {
      if (pollInterval) clearInterval(pollInterval);
      chrome.runtime.onMessage.removeListener(onTokenMsg);
      if (createdTabId !== null && !keepTabOpen && !active) {
        chrome.tabs.remove(createdTabId).catch(() => {});
      }
    };

    const finishWithToken = (tok) => {
      if (!settled && tok && tok.startsWith("Bearer")) {
        settled = true;
        clearTimeout(timeoutId);
        chrome.storage.local.set({ autelToken: tok, autelTokenUpdatedAt: Date.now() });
        cleanup();
        resolve(tok);
      }
    };

    const timeoutId = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(
          new Error(
            "Timed out waiting for Autel Cloud auto-login. Click the extension icon and click 'Open & Login Autel Cloud'."
          )
        );
      }
    }, 35000);

    function onTokenMsg(msg) {
      if (msg && msg.type === "AUTEL_TOKEN_CAPTURED" && msg.token) {
        finishWithToken(msg.token);
      }
    }

    chrome.runtime.onMessage.addListener(onTokenMsg);

    try {
      // Check if an Autel tab is already open that we can reuse if active=true
      const existingTabs = await chrome.tabs.query({
        url: ["https://cloud-us.autel.com/*", "https://autel-cloud-pc-web-base-prod.autel.com/*"]
      });

      if (existingTabs.length > 0 && active) {
        createdTabId = existingTabs[0].id;
        await chrome.tabs.update(createdTabId, { url: AUTEL_CLOUD_URL, active: true });
      } else {
        const tab = await chrome.tabs.create({ url: AUTEL_CLOUD_URL, active });
        createdTabId = tab.id;
      }

      // Poll the tab every 1.2s to trigger auto-login on SSO or grab the token once redirected back
      pollInterval = setInterval(async () => {
        if (settled || createdTabId === null) return;
        try {
          const tab = await chrome.tabs.get(createdTabId);
          const tabUrl = tab?.url || "";
          if (tabUrl.includes("autel-cloud-pc-web-base-prod.autel.com") || tabUrl.includes("accountLogin")) {
            await executeAutoLoginInTab(createdTabId);
          } else if (tabUrl.includes("cloud-us.autel.com")) {
            const results = await chrome.scripting.executeScript({
              target: { tabId: createdTabId },
              func: () => {
                try {
                  const params = new URLSearchParams(window.location.search);
                  const urlTok = params.get("token");
                  if (urlTok && urlTok.startsWith("Bearer")) {
                    localStorage.setItem("autel-token", urlTok);
                    return urlTok;
                  }
                  return localStorage.getItem("autel-token") || "";
                } catch (_) {
                  return "";
                }
              }
            });
            const tok = results?.[0]?.result;
            if (tok && tok.startsWith("Bearer")) {
              finishWithToken(tok);
            }
          }
        } catch (_) {}
      }, 1200);
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timeoutId);
        cleanup();
        reject(err);
      }
    }
  });

  if (!active) {
    activeTokenRefreshPromise = promise.finally(() => {
      activeTokenRefreshPromise = null;
    });
  }

  return promise;
}

function isTokenExpiredResponse(json) {
  if (!json) return false;
  const code = Number(json.code);
  return (
    code === 401 ||
    code === 10005001 ||
    code === 10005002 ||
    code === 10005003 ||
    code === 10001244 ||
    code === 10001245
  );
}

// Perform an authenticated request to Autel Cloud Gateway, automatically refreshing token on 401/expired
async function autelApiFetch(path, options = {}, retryOnAuth = true) {
  let token = await getStoredAutelToken();
  if (!token) {
    token = await refreshAutelTokenViaBackgroundTab();
  }

  const url = path.startsWith("http") ? path : `${AUTEL_GATEWAY}${path}`;
  const headers = {
    ...buildAutelHeaders(token),
    ...(options.headers || {})
  };

  const response = await fetch(url, {
    ...options,
    headers
  });

  if (response.status === 401 && retryOnAuth) {
    await chrome.storage.local.remove("autelToken");
    const newToken = await refreshAutelTokenViaBackgroundTab();
    return autelApiFetch(
      path,
      {
        ...options,
        headers: { ...(options.headers || {}), "autel-token": newToken }
      },
      false
    );
  }

  if (options.responseType === "blob" || options.responseType === "arrayBuffer") {
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const errJson = await response.json();
      if (isTokenExpiredResponse(errJson) && retryOnAuth) {
        await chrome.storage.local.remove("autelToken");
        await refreshAutelTokenViaBackgroundTab();
        return autelApiFetch(path, options, false);
      }
      throw new Error(errJson.message || "Failed to download report PDF.");
    }
    const buffer = await response.arrayBuffer();
    const disposition = response.headers.get("content-disposition") || "";
    let filename = "";
    if (disposition.includes("filename=")) {
      filename = decodeURIComponent(
        disposition.split("filename=")[1].split(";")[0].replace(/["']/g, "").trim()
      );
    }
    return { buffer, filename, contentType };
  }

  const json = await response.json();
  if (isTokenExpiredResponse(json) && retryOnAuth) {
    await chrome.storage.local.remove("autelToken");
    await refreshAutelTokenViaBackgroundTab();
    return autelApiFetch(path, options, false);
  }

  return json;
}

function arrayBufferToBase64(buffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Extract any URL from email share content string
function extractUrlFromText(text) {
  if (!text) return "";
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match ? match[0] : "";
}

// Normalize a report record from /api/data-management-app/report/page for UI display
function summarizeRecord(r, targetVin = "") {
  const cleanRecordVin = (r.vin || "").replace(/^--$/, "").trim().toUpperCase();
  const cleanTargetVin = (targetVin || "").trim().toUpperCase();
  const vinMatches = Boolean(cleanRecordVin && cleanTargetVin && cleanRecordVin === cleanTargetVin);
  return {
    reportId: r.reportId,
    vin: cleanRecordVin,
    hasVin: Boolean(cleanRecordVin),
    vinMatches,
    make: (r.make || "").replace(/^--$/, "").trim(),
    model: (r.model || "").replace(/^--$/, "").trim(),
    year: (r.year || "").replace(/^--$/, "").trim(),
    dtypeName: r.dtypeName || "Diagnostics Report",
    productType: r.productType || "",
    serialNo: r.serialNo || "",
    roNumber: (r.roNumber || "").replace(/^--$/, "").trim(),
    reportTime: r.reportTime || r.generationTime || ""
  };
}

// Download Share content + S3 URL + PDF binary for a specific report record
async function fetchFullReportPackage(matchedRecord, fallbackVin = "") {
  const reportId = matchedRecord.reportId;
  const effectiveVin =
    (matchedRecord.vin || "").replace(/^--$/, "").trim() || fallbackVin || "NO_VIN";

  // Fetch 1: Share Email/Message Content (from the "Share" button endpoint)
  let shareSubject = "";
  let shareContent = "";
  let shareLink = "";
  try {
    const shareRes = await autelApiFetch(
      `/api/data-management-app/report/email/content?reportId=${encodeURIComponent(reportId)}`,
      { method: "GET" }
    );
    if (shareRes && shareRes.code === 200 && shareRes.data) {
      shareSubject = shareRes.data.subject || "";
      shareContent = shareRes.data.content || "";
      shareLink = extractUrlFromText(shareContent);
    }
  } catch (e) {
    console.warn("[Autel-ShopWare] Could not fetch email share content:", e);
  }

  // Fetch 2: Direct S3 / Preview Report URL
  let s3FilePath = "";
  let cloudPreviewUrl = "";
  try {
    const urlRes = await autelApiFetch(
      `/api/data-management-app/report/getReportUrl?reportId=${encodeURIComponent(reportId)}`,
      { method: "GET" }
    );
    if (urlRes && urlRes.code === 200 && urlRes.data && urlRes.data.s3FilePath) {
      s3FilePath = urlRes.data.s3FilePath.replace(/^http:\/\//i, "https://");
      cloudPreviewUrl = `https://cloud-us.autel.com/pdfPreview?reportId=${encodeURIComponent(reportId)}&path=${encodeURIComponent(s3FilePath)}`;
    }
  } catch (e) {
    console.warn("[Autel-ShopWare] Could not fetch getReportUrl:", e);
  }

  // Fetch 3: Download the PDF file binary so it can be attached to the Shop-Ware draft note
  let pdfBase64 = "";
  let pdfFilename = `Autel_QuickTest_${effectiveVin}_${String(reportId).slice(0, 8)}.pdf`;
  try {
    const pdfData =
      matchedRecord._prefetchedPdf ||
      (await autelApiFetch(
        `/api/data-management-app/report/download?reportId=${encodeURIComponent(reportId)}`,
        {
          method: "GET",
          responseType: "arrayBuffer"
        }
      ));
    if (pdfData && pdfData.buffer) {
      pdfBase64 = arrayBufferToBase64(pdfData.buffer);
      if (pdfData.filename) {
        pdfFilename = pdfData.filename.endsWith(".pdf") ? pdfData.filename : `${pdfData.filename}.pdf`;
      }
    }
  } catch (e) {
    console.warn("[Autel-ShopWare] PDF download failed; the note will include the report link instead:", e);
  }

  return {
    reportId,
    vin: effectiveVin,
    make: (matchedRecord.make || "").replace(/^--$/, "").trim(),
    model: (matchedRecord.model || "").replace(/^--$/, "").trim(),
    year: (matchedRecord.year || "").replace(/^--$/, "").trim(),
    dtypeName: matchedRecord.dtypeName || "Diagnostics Report",
    deviceModel: matchedRecord.productType || "",
    serialNo: matchedRecord.serialNo || "",
    reportTime: matchedRecord.reportTime || matchedRecord.generationTime || "",
    shareSubject,
    shareContent,
    shareLink: shareLink || s3FilePath || cloudPreviewUrl,
    s3FilePath,
    cloudPreviewUrl,
    pdfBase64,
    pdfFilename
  };
}

// Fetch recent reports list from Autel Cloud (merging any VIN-filtered matches to the top)
async function listRecentAutelReports(rawVin = "") {
  const targetVin = (rawVin || "").trim().toUpperCase();
  const byId = new Map();

  if (targetVin && targetVin.length >= 8) {
    try {
      const vinRes = await autelApiFetch("/api/data-management-app/report/page", {
        method: "POST",
        body: JSON.stringify({ page: 1, pageSize: 20, vin: targetVin })
      });
      const vinRecords = (vinRes && vinRes.code === 200 && vinRes.data && vinRes.data.records) || [];
      for (const r of vinRecords) {
        if (r && r.reportId) byId.set(r.reportId, r);
      }
    } catch (_) {}
  }

  const recentRes = await autelApiFetch("/api/data-management-app/report/page", {
    method: "POST",
    body: JSON.stringify({ page: 1, pageSize: 20 })
  });
  const recentRecords = (recentRes && recentRes.code === 200 && recentRes.data && recentRes.data.records) || [];
  for (const r of recentRecords) {
    if (r && r.reportId && !byId.has(r.reportId)) {
      byId.set(r.reportId, r);
    }
  }

  const combined = Array.from(byId.values()).map((r) => summarizeRecord(r, targetVin));
  // Sort exact VIN matches first, then blank-VIN reports, then others by original recency order
  combined.sort((a, b) => {
    if (a.vinMatches !== b.vinMatches) return a.vinMatches ? -1 : 1;
    return 0;
  });

  return combined;
}

// Strictly verify VIN match or return candidate list for user selection when no VIN matches
async function findAndFetchReportByVin(rawVin) {
  const targetVin = (rawVin || "").trim().toUpperCase();

  // If the Work Order itself has no valid VIN, return recent reports so advisor can pick manually
  if (!targetVin || targetVin.length < 8) {
    const candidates = await listRecentAutelReports("");
    return {
      needsSelection: true,
      reason: "missing_ro_vin",
      targetVin: "",
      candidates
    };
  }

  // Layer 1: Query Autel report/page API filtered by VIN, checking STRICTLY that r.vin === targetVin
  let matchedRecord = null;
  const searchRes = await autelApiFetch("/api/data-management-app/report/page", {
    method: "POST",
    body: JSON.stringify({
      page: 1,
      pageSize: 20,
      vin: targetVin
    })
  });

  if (searchRes && searchRes.code === 200 && searchRes.data && Array.isArray(searchRes.data.records)) {
    // STRICT VIN check: never blindly fall back to records[0] if its VIN does not match targetVin!
    matchedRecord =
      searchRes.data.records.find((r) => (r.vin || "").trim().toUpperCase() === targetVin) || null;
  }

  // Layer 2: Fetch recent reports to check metadata or inspect blank-VIN reports' PDF/Share content
  let recentRecords = [];
  if (!matchedRecord) {
    const recentRes = await autelApiFetch("/api/data-management-app/report/page", {
      method: "POST",
      body: JSON.stringify({
        page: 1,
        pageSize: 20
      })
    });

    recentRecords =
      (recentRes && recentRes.code === 200 && recentRes.data && recentRes.data.records) || [];

    // 2a. Check if any recent record has an exact matching VIN in row metadata
    matchedRecord =
      recentRecords.find((r) => (r.vin || "").trim().toUpperCase() === targetVin) || null;

    // 2b. If a recent report had NO VIN in the table column (Autel failed to populate the table VIN field),
    // check inside the newest blank-VIN reports' share content & PDF text for targetVin
    if (!matchedRecord) {
      const blankVinCandidates = recentRecords
        .filter((r) => {
          const v = (r.vin || "").replace(/^--$/, "").trim();
          return !v;
        })
        .slice(0, 5);

      for (const candidate of blankVinCandidates) {
        try {
          const emailRes = await autelApiFetch(
            `/api/data-management-app/report/email/content?reportId=${encodeURIComponent(candidate.reportId)}`,
            { method: "GET" }
          );
          const combinedText = JSON.stringify(emailRes || "").toUpperCase();
          if (combinedText.includes(targetVin)) {
            matchedRecord = candidate;
            break;
          }

          const pdfData = await autelApiFetch(
            `/api/data-management-app/report/download?reportId=${encodeURIComponent(candidate.reportId)}`,
            {
              method: "GET",
              responseType: "arrayBuffer"
            }
          );
          if (pdfData && pdfData.buffer) {
            const asciiText = new TextDecoder("latin1")
              .decode(new Uint8Array(pdfData.buffer))
              .toUpperCase();
            if (asciiText.includes(targetVin)) {
              matchedRecord = candidate;
              matchedRecord._prefetchedPdf = pdfData;
              break;
            }
          }
        } catch (_) {}
      }
    }
  }

  // Layer 3: If no report matched the RO's VIN (e.g. Autel could not read the VIN),
  // return the recent reports list so Shop-Ware opens the interactive Report Picker Modal!
  if (!matchedRecord) {
    const summarized = recentRecords.map((r) => summarizeRecord(r, targetVin));
    return {
      needsSelection: true,
      reason: "no_vin_match",
      targetVin,
      candidates: summarized
    };
  }

  return await fetchFullReportPackage(matchedRecord, targetVin);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "GET_AUTEL_SETTINGS") {
    if (!isOwnExtensionPage(sender)) return false;
    ensureDefaultSettings()
      .then((cfg) => sendResponse({ ok: true, autelEmail: cfg.autelEmail, hasPassword: Boolean(cfg.autelPassword), managed: cfg.managed }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg && msg.type === "SAVE_AUTEL_LOGIN") {
    if (!isOwnExtensionPage(sender)) return false;
    (async () => {
      const updates = { autelEmail: (msg.autelEmail || "").trim(), autoLoginEnabled: msg.autoLoginEnabled !== false };
      if (msg.autelPassword) updates.autelPasswordEnc = await encryptText(msg.autelPassword);
      if (!updates.autelEmail) updates.autelPasswordEnc = null; // clearing the email removes the saved login
      await chrome.storage.local.set(updates);
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg && msg.type === "AUTEL_TOKEN_CAPTURED" && msg.token) {
    chrome.storage.local.set({
      autelToken: msg.token,
      autelTokenUpdatedAt: Date.now()
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg && msg.type === "TRIGGER_MAIN_WORLD_AUTO_LOGIN") {
    if (sender?.tab?.id) {
      executeAutoLoginInTab(sender.tab.id).then(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }

  if (msg && msg.type === "ENSURE_AUTEL_READY") {
    getStoredAutelToken()
      .then(async (token) => {
        if (!token) {
          token = await refreshAutelTokenViaBackgroundTab({ active: false });
        }
        sendResponse({ ok: true, hasToken: Boolean(token) });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "OPEN_AND_LOGIN_AUTEL_CLOUD") {
    refreshAutelTokenViaBackgroundTab({ active: true, keepTabOpen: true })
      .then((token) => sendResponse({ ok: true, token }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "FETCH_AUTEL_REPORT_FOR_VIN") {
    findAndFetchReportByVin(msg.vin)
      .then((result) => sendResponse({ ok: true, data: result }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "LIST_RECENT_AUTEL_REPORTS") {
    listRecentAutelReports(msg.vin || "")
      .then((candidates) => sendResponse({ ok: true, candidates }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "FETCH_AUTEL_REPORT_BY_ID") {
    const record = msg.record || { reportId: msg.reportId };
    fetchFullReportPackage(record, msg.vin || "")
      .then((report) => sendResponse({ ok: true, data: report }))
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "GET_AUTEL_REPORT_PREVIEW_URL") {
    autelApiFetch(
      `/api/data-management-app/report/getReportUrl?reportId=${encodeURIComponent(msg.reportId)}`,
      { method: "GET" }
    )
      .then((urlRes) => {
        if (urlRes && urlRes.code === 200 && urlRes.data && urlRes.data.s3FilePath) {
          const s3FilePath = urlRes.data.s3FilePath.replace(/^http:\/\//i, "https://");
          const previewUrl = `https://cloud-us.autel.com/pdfPreview?reportId=${encodeURIComponent(msg.reportId)}&path=${encodeURIComponent(s3FilePath)}`;
          sendResponse({ ok: true, url: s3FilePath, previewUrl });
        } else {
          sendResponse({ ok: false, error: "Could not retrieve report preview URL." });
        }
      })
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg && msg.type === "TEST_AUTEL_CONNECTION") {
    getStoredAutelToken()
      .then(async (token) => {
        if (!token) {
          token = await refreshAutelTokenViaBackgroundTab({ active: false });
        }
        const res = await autelApiFetch("/api/data-management-app/report/page", {
          method: "POST",
          body: JSON.stringify({ page: 1, pageSize: 1 })
        });
        if (res && res.code === 200) {
          sendResponse({ ok: true, total: res.data?.total || 0 });
        } else {
          sendResponse({
            ok: false,
            error: res?.message || "Unexpected response from Autel Cloud"
          });
        }
      })
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }
});
