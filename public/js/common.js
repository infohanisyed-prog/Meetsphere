/* ==========================================================================
   MeetSphere — Shared UI Utilities (Theme, Cross-Port API, Auth, Toasts, Modals)
   ========================================================================== */
(() => {
  "use strict";

  const THEME_KEY = "meetsphere-theme";
  const USER_KEY = "meetsphere_user";
  const RECENT_KEY = "meetsphere_recent_rooms";

  // Automatically route API & Socket calls to port 5000 even if user opens via IDE Live Server (5500/5501)
  const isStaticDevPort = ["5500", "5501", "5502", "3001"].includes(window.location.port) || window.location.protocol === "file:";
  const API_BASE = isStaticDevPort ? `http://${window.location.hostname || "localhost"}:5000` : "";

  const ICONS = {
    sun: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>`,
    moon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>`,
    brand: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="6" width="14" height="12" rx="3"/><path d="m22 8-6 4 6 4V8Z"/></svg>`
  };

  function apiFetch(path, options = {}) {
    const url = path.startsWith("http") ? path : `${API_BASE}${path}`;
    return fetch(url, options);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getInitials(nameOrEmail) {
    const clean = String(nameOrEmail || "User").trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return clean.slice(0, 2).toUpperCase();
  }

  /* ---------- Theme Management ---------- */
  function getTheme() {
    return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  }

  function applyTheme(theme) {
    const resolved = theme === "light" ? "light" : "dark";
    document.documentElement.dataset.theme = resolved;
    localStorage.setItem(THEME_KEY, resolved);

    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.innerHTML = resolved === "dark" ? ICONS.sun : ICONS.moon;
      const label = resolved === "dark" ? "Switch to light mode" : "Switch to dark mode";
      btn.setAttribute("aria-label", label);
      btn.setAttribute("title", label);
    });

    window.dispatchEvent(new CustomEvent("meetsphere:themechange", { detail: { theme: resolved } }));
  }

  function initTheme() {
    applyTheme(getTheme());
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      if (btn.dataset.boundTheme) return;
      btn.dataset.boundTheme = "true";
      btn.addEventListener("click", () => {
        applyTheme(getTheme() === "dark" ? "light" : "dark");
      });
    });
  }

  /* ---------- Toast System ---------- */
  function ensureToastStack() {
    let stack = document.querySelector(".ms-toast-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "ms-toast-stack";
      stack.setAttribute("aria-live", "polite");
      document.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, type = "info", duration = 3800) {
    if (!message) return;
    const stack = ensureToastStack();
    const item = document.createElement("div");
    item.className = `ms-toast ms-toast-${type}`;

    const body = document.createElement("div");
    body.className = "ms-toast-body";
    body.textContent = message;

    const close = document.createElement("button");
    close.type = "button";
    close.className = "ms-toast-close";
    close.setAttribute("aria-label", "Dismiss notification");
    close.textContent = "×";

    const remove = () => {
      item.style.opacity = "0";
      item.style.transform = "translateY(6px)";
      item.style.transition = "opacity 0.16s ease, transform 0.16s ease";
      setTimeout(() => item.remove(), 170);
    };

    close.addEventListener("click", remove);
    item.append(body, close);
    stack.appendChild(item);

    if (duration > 0) {
      setTimeout(remove, duration);
    }
  }

  /* ---------- Glass Confirmation Modal ---------- */
  function confirmModal({
    title = "Confirm Action",
    message = "Are you sure you want to continue?",
    confirmText = "Confirm",
    cancelText = "Cancel",
    danger = false
  } = {}) {
    return new Promise((resolve) => {
      const backdrop = document.createElement("div");
      backdrop.className = "ms-modal-backdrop";

      const modal = document.createElement("div");
      modal.className = "ms-modal";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");

      modal.innerHTML = `
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(message)}</p>
        <div class="ms-modal-actions">
          <button type="button" class="btn btn-glass" data-cancel>${escapeHtml(cancelText)}</button>
          <button type="button" class="btn ${danger ? "btn-danger-solid" : "btn-primary"}" data-confirm>${escapeHtml(confirmText)}</button>
        </div>
      `;

      const cleanup = (result) => {
        backdrop.remove();
        resolve(result);
      };

      modal.querySelector("[data-cancel]").addEventListener("click", () => cleanup(false));
      modal.querySelector("[data-confirm]").addEventListener("click", () => cleanup(true));
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) cleanup(false);
      });

      backdrop.appendChild(modal);
      document.body.appendChild(backdrop);
      modal.querySelector("[data-confirm]").focus();
    });
  }

  /* ---------- Auth & Session Helpers ---------- */
  function getToken() {
    return localStorage.getItem("token") || "";
  }

  function getCachedUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function saveAuth(token, user) {
    if (token) localStorage.setItem("token", token);
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  }

  function clearAuth() {
    localStorage.removeItem("token");
    localStorage.removeItem(USER_KEY);
  }

  async function verifySession() {
    const token = getToken();
    if (!token) return null;

    try {
      const response = await apiFetch("/api/auth/me", {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        clearAuth();
        return null;
      }

      const cached = getCachedUser() || {};
      const mergedUser = {
        ...cached,
        ...data.user,
        name: data.user?.name || cached.name || (data.user?.email ? data.user.email.split("@")[0] : "Member")
      };
      localStorage.setItem(USER_KEY, JSON.stringify(mergedUser));
      return { token, user: mergedUser };
    } catch (_) {
      const cached = getCachedUser();
      return cached ? { token, user: cached } : null;
    }
  }

  async function hydrateNavbarAuth() {
    const slot = document.querySelector("[data-nav-auth]");
    if (!slot) return null;

    const session = await verifySession();
    if (session) {
      const displayName = session.user.name || session.user.email || "Workspace";
      slot.innerHTML = `
        <a href="dashboard.html" class="ms-user-chip" title="Open your Workspace">
          <span class="ms-avatar">${escapeHtml(getInitials(displayName))}</span>
          <span>${escapeHtml(displayName)}</span>
        </a>
        <a href="dashboard.html" class="btn btn-primary btn-sm btn-pill">Workspace</a>
      `;
    } else {
      slot.innerHTML = `
        <a href="login.html" class="btn btn-ghost btn-sm btn-pill">Sign In</a>
        <a href="login.html?mode=register" class="btn btn-primary btn-sm btn-pill">Get Started</a>
      `;
    }
    return session;
  }

  /* ---------- Clipboard & Invite URLs ---------- */
  async function copyText(text, successMessage = "Copied to clipboard!") {
    try {
      await navigator.clipboard.writeText(text);
      toast(successMessage, "success");
      return true;
    } catch (_) {
      const input = document.createElement("input");
      input.value = text;
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
      toast(successMessage, "success");
      return true;
    }
  }

  function getInviteUrl(code) {
    const basePath = window.location.pathname.replace(/[^/]*$/, "");
    return `${window.location.origin}${basePath}meeting.html?code=${encodeURIComponent(String(code || "").trim().toUpperCase())}`;
  }

  function getRecentMeetings() {
    try {
      const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecentMeeting({ code, title, role = "participant" }) {
    if (!code) return;
    const normalizedCode = String(code).trim().toUpperCase();
    const existing = getRecentMeetings().filter((item) => item.code !== normalizedCode);
    existing.unshift({
      code: normalizedCode,
      title: title || `Meeting ${normalizedCode}`,
      role,
      visitedAt: new Date().toISOString()
    });
    localStorage.setItem(RECENT_KEY, JSON.stringify(existing.slice(0, 8)));
  }

  applyTheme(getTheme());
  document.addEventListener("DOMContentLoaded", () => {
    initTheme();
  });

  window.MeetSphere = {
    API_BASE,
    ICONS,
    apiFetch,
    escapeHtml,
    getInitials,
    getTheme,
    applyTheme,
    initTheme,
    toast,
    confirmModal,
    getToken,
    getCachedUser,
    saveAuth,
    clearAuth,
    verifySession,
    hydrateNavbarAuth,
    copyText,
    getInviteUrl,
    getRecentMeetings,
    saveRecentMeeting
  };
})();
