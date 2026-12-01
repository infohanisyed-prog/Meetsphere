(() => {
  "use strict";

  const { apiFetch, hydrateNavbarAuth, toast } = window.MeetSphere;

  function extractCode(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    try {
      if (trimmed.includes("code=")) {
        const parsed = new URL(trimmed, window.location.origin);
        return (parsed.searchParams.get("code") || trimmed).trim().toUpperCase();
      }
    } catch (_) {}
    return trimmed.toUpperCase();
  }

  document.addEventListener("DOMContentLoaded", async () => {
    const session = await hydrateNavbarAuth();
    const primaryCta = document.getElementById("primaryHeroCta");
    const secondaryCta = document.getElementById("secondaryHeroCta");

    if (session) {
      if (primaryCta) primaryCta.href = "dashboard.html";
      if (secondaryCta) {
        secondaryCta.href = "meeting.html";
        secondaryCta.textContent = "Open Studio";
      }
    } else if (primaryCta) {
      primaryCta.href = "login.html";
    }

    // Quick Join Form -> verifies code against live DB before entering Studio
    const quickJoinForm = document.getElementById("quickJoinForm");
    const quickJoinCode = document.getElementById("quickJoinCode");
    const quickJoinBtn = document.getElementById("quickJoinBtn");

    if (quickJoinForm && quickJoinCode) {
      quickJoinForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const code = extractCode(quickJoinCode.value);

        if (!code) {
          toast("Please enter a meeting code to join.", "warning");
          quickJoinCode.focus();
          return;
        }

        quickJoinBtn.disabled = true;
        quickJoinBtn.textContent = "Checking...";

        try {
          const res = await apiFetch(`/api/meetings/${encodeURIComponent(code)}/info`);
          const data = await res.json();
          if (!res.ok || !data.success) {
            toast(data.message || "No active meeting found with that code.", "error");
            return;
          }
          if (data.meeting.status !== "active") {
            toast("That meeting has already ended.", "warning");
            return;
          }
          window.location.href = `meeting.html?code=${encodeURIComponent(code)}`;
        } catch (_) {
          // Fallback navigation if offline check couldn't complete
          window.location.href = `meeting.html?code=${encodeURIComponent(code)}`;
        } finally {
          quickJoinBtn.disabled = false;
          quickJoinBtn.textContent = "Join Room";
        }
      });
    }

    // Live API & DB Health Indicator
    const healthBadge = document.getElementById("apiHealthBadge");
    if (healthBadge) {
      try {
        const res = await apiFetch("/api/health");
        const data = await res.json();
        if (res.ok && data.success) {
          healthBadge.className = "ms-badge ms-badge-success";
          healthBadge.innerHTML = `<span class="ms-dot ms-dot-live"></span> System &amp; DB Online`;
        } else {
          throw new Error("Degraded");
        }
      } catch (_) {
        healthBadge.className = "ms-badge ms-badge-warning";
        healthBadge.innerHTML = `<span class="ms-dot"></span> Server Offline`;
      }
    }
  });
})();
