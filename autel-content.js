// Content script running on *.autel.com to capture auth tokens and handle automatic login

(function () {
  const TOKEN_KEY = "autel-token";

  function getCookie(name) {
    const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
    return match ? decodeURIComponent(match[2]) : "";
  }

  function extractTokenFromPage() {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const urlToken = urlParams.get("token");
      if (urlToken && urlToken.startsWith("Bearer")) {
        const decoded = decodeURIComponent(urlToken);
        window.localStorage.setItem(TOKEN_KEY, decoded);
        return decoded;
      }
      const lsToken = window.localStorage.getItem(TOKEN_KEY);
      if (lsToken && lsToken.startsWith("Bearer")) {
        return lsToken;
      }
      const cookieToken = getCookie("Admin-Token");
      if (cookieToken && cookieToken.startsWith("Bearer")) {
        return cookieToken;
      }
    } catch (e) {
      console.warn("[Autel-ShopWare] Token extraction error:", e);
    }
    return "";
  }

  function syncToken() {
    if (!window.location.hostname.includes("cloud-us.autel.com")) return;
    const token = extractTokenFromPage();
    if (token) {
      chrome.storage.local.set({
        autelToken: token,
        autelTokenUpdatedAt: Date.now()
      });
      chrome.runtime
        .sendMessage({
          type: "AUTEL_TOKEN_CAPTURED",
          token
        })
        .catch(() => {});
    }
  }

  // Run immediately and periodically on cloud-us.autel.com
  if (window.location.hostname.includes("cloud-us.autel.com")) {
    syncToken();
    setInterval(syncToken, 2500);
  }

  // Automatic login on Autel's SSO login page: the background worker fills the form with the saved
  // (encrypted) login. The password never passes through this content script.
  function attemptAutoLogin() {
    if (window.location.hostname.includes("cloud-us.autel.com")) return;
    chrome.runtime.sendMessage({ type: "TRIGGER_MAIN_WORLD_AUTO_LOGIN" }).catch(() => {});
  }

  if (!window.location.hostname.includes("cloud-us.autel.com")) {
    setTimeout(attemptAutoLogin, 600);
    setTimeout(attemptAutoLogin, 1600);
    setTimeout(attemptAutoLogin, 3000);
  }

  // Listen for direct DOM fallback requests from background worker
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "GET_LOCAL_AUTEL_TOKEN") {
      sendResponse({ token: extractTokenFromPage() });
      return true;
    }

    if (msg.type === "SCRAPE_VISIBLE_AUTEL_TABLE") {
      const rows = Array.from(document.querySelectorAll(".el-table__body-wrapper tbody tr.el-table__row"));
      const parsed = rows.map((tr) => {
        const cells = Array.from(tr.querySelectorAll("td .cell")).map((c) => c.innerText.trim());
        return {
          dtypeName: cells[1] || "",
          productType: cells[2] || "",
          serialNo: cells[3] || "",
          reportId: cells[4] || "",
          language: cells[5] || "",
          fileSize: cells[6] || "",
          generationTime: cells[7] || "",
          reportTime: cells[8] || "",
          make: cells[9] || "",
          model: cells[10] || "",
          year: cells[11] || "",
          vin: cells[12] || "",
          roNumber: cells[14] || ""
        };
      });
      sendResponse({ rows: parsed });
      return true;
    }
  });
})();
