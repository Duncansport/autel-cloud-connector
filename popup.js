document.addEventListener("DOMContentLoaded", async () => {
  const statusBadge = document.getElementById("token-status");
  const includeShareText = document.getElementById("includeShareText");
  const attachPdfFile = document.getElementById("attachPdfFile");
  const autoClickDraft = document.getElementById("autoClickDraft");
  const autoLoginEnabled = document.getElementById("autoLoginEnabled");
  const autelEmail = document.getElementById("autelEmail");
  const autelPassword = document.getElementById("autelPassword");
  const saveBtn = document.getElementById("save-btn");
  const testBtn = document.getElementById("test-btn");
  const openAutelBtn = document.getElementById("open-autel-btn");
  const msgEl = document.getElementById("msg");

  function setMsg(text, color = "#166534") {
    msgEl.style.color = color;
    msgEl.textContent = text;
  }

  const cfg = await chrome.storage.local.get({
    autelToken: "",
    includeShareText: true,
    attachPdfFile: true,
    autoClickDraft: true,
    autoLoginEnabled: true
  });
  const login = await chrome.runtime.sendMessage({ type: "GET_AUTEL_SETTINGS" }).catch(() => null);

  includeShareText.checked = cfg.includeShareText;
  attachPdfFile.checked = cfg.attachPdfFile;
  autoClickDraft.checked = cfg.autoClickDraft;
  autoLoginEnabled.checked = cfg.autoLoginEnabled;
  autelEmail.value = login?.autelEmail || "";
  autelPassword.value = "";
  autelPassword.placeholder = login?.hasPassword ? "•••••• saved (type to change)" : "Password";
  const loginManaged = Boolean(login?.managed);
  if (loginManaged) {
    // Login is set centrally by the shop's admin: nothing to type here
    autelEmail.disabled = true;
    autelPassword.disabled = true;
    autelPassword.placeholder = "•••••• set by your admin";
  }

  // Password is sent to the background worker, which encrypts it; blank = keep the saved one
  async function saveLogin() {
    if (loginManaged) return;
    await chrome.runtime.sendMessage({
      type: "SAVE_AUTEL_LOGIN",
      autelEmail: autelEmail.value.trim(),
      autelPassword: autelPassword.value,
      autoLoginEnabled: autoLoginEnabled.checked
    });
    if (autelPassword.value) {
      autelPassword.value = "";
      autelPassword.placeholder = "•••••• saved (type to change)";
    }
  }

  if (cfg.autelToken && cfg.autelToken.startsWith("Bearer")) {
    statusBadge.textContent = "Connected";
    statusBadge.className = "status-badge status-ok";
  } else {
    statusBadge.textContent = "Will Auto-Connect";
    statusBadge.className = "status-badge status-warn";
  }

  saveBtn.addEventListener("click", async () => {
    await chrome.storage.local.set({
      includeShareText: includeShareText.checked,
      attachPdfFile: attachPdfFile.checked,
      autoClickDraft: autoClickDraft.checked
    });
    await saveLogin();
    setMsg("Settings saved!", "#166534");
  });

  openAutelBtn.addEventListener("click", async () => {
    await saveLogin();
    setMsg("Opening Autel Cloud and logging in...", "#1677bd");
    openAutelBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "OPEN_AND_LOGIN_AUTEL_CLOUD" });
      if (res && res.ok) {
        statusBadge.textContent = "Connected";
        statusBadge.className = "status-badge status-ok";
        setMsg("Logged into Autel Cloud!", "#166534");
      } else {
        setMsg(res?.error || "Opened Autel Cloud.", "#c62828");
      }
    } catch (e) {
      setMsg(e.message || "Error opening Autel Cloud.", "#c62828");
    } finally {
      openAutelBtn.disabled = false;
    }
  });

  testBtn.addEventListener("click", async () => {
    setMsg("Testing connection to Autel Cloud...", "#1677bd");
    testBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "TEST_AUTEL_CONNECTION" });
      if (res && res.ok) {
        statusBadge.textContent = "Connected";
        statusBadge.className = "status-badge status-ok";
        setMsg(`Connected! Found ${res.total} report(s) in Autel Cloud.`, "#166534");
      } else {
        setMsg(res?.error || "Could not connect to Autel Cloud.", "#c62828");
      }
    } catch (e) {
      setMsg(e.message || "Error testing connection.", "#c62828");
    } finally {
      testBtn.disabled = false;
    }
  });
});
