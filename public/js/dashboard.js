(() => {
  "use strict";

  const {
    apiFetch,
    escapeHtml,
    getInitials,
    verifySession,
    saveAuth,
    clearAuth,
    toast,
    confirmModal,
    copyText,
    getInviteUrl,
    getRecentMeetings,
    saveRecentMeeting
  } = window.MeetSphere;

  let currentSession = null;
  let dbMeetings = [];
  let activeFilter = "all";

  let previewStream = null;
  let audioCtx = null;
  let analyserFrame = null;
  let previewMicEnabled = true;

  function extractMeetingCode(rawInput) {
    const raw = String(rawInput || "").trim();
    if (!raw) return "";
    try {
      if (raw.includes("code=")) {
        const parsed = new URL(raw, window.location.origin);
        return (parsed.searchParams.get("code") || raw).trim().toUpperCase();
      }
    } catch (_) {}
    return raw.toUpperCase();
  }

  function updateClock() {
    const now = new Date();
    const clockEl = document.getElementById("liveClock");
    const dateEl = document.getElementById("liveDate");
    if (clockEl) {
      clockEl.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    if (dateEl) {
      dateEl.textContent = now.toLocaleDateString([], {
        weekday: "short",
        month: "short",
        day: "numeric"
      });
    }
  }

  async function checkDatabaseHealth() {
    const badge = document.getElementById("dbStatusBadge");
    if (!badge) return;
    try {
      const response = await apiFetch("/test-db");
      const data = await response.json();
      if (response.ok && data.success) {
        badge.className = "ms-badge ms-badge-success";
        badge.innerHTML = `<span class="ms-dot ms-dot-live"></span> DB Online`;
      } else {
        throw new Error("DB error");
      }
    } catch (_) {
      badge.className = "ms-badge ms-badge-warning";
      badge.innerHTML = `<span class="ms-dot"></span> DB Offline`;
    }
  }

  /* ---------- Load & Render Real Database Meetings ---------- */
  async function loadMyMeetings() {
    if (!currentSession) {
      renderGuestLocalMeetings();
      return;
    }

    try {
      const res = await apiFetch("/api/meetings/my-meetings", {
        headers: { Authorization: `Bearer ${currentSession.token}` }
      });
      const data = await res.json();
      if (res.ok && data.success) {
        dbMeetings = data.meetings || [];
      }
    } catch (_) {}

    renderDbMeetings();
  }

  function renderGuestLocalMeetings() {
    const listEl = document.getElementById("recentRoomsList");
    document.getElementById("meetingsListHeading").textContent = "Recent Rooms on This Browser";
    document.getElementById("meetingsListSub").textContent = "Sign in to sync hosted rooms across sessions.";
    document.getElementById("meetingFilters").classList.add("hidden");

    const rooms = getRecentMeetings();
    if (!rooms.length) {
      listEl.innerHTML = `<li class="glass-subtle empty-state">No recent rooms yet. Enter a code above to join an active session.</li>`;
      return;
    }

    listEl.innerHTML = rooms
      .map(
        (room) => `
          <li class="glass-subtle recent-item">
            <div class="recent-meta">
              <strong>${escapeHtml(room.title || `Room ${room.code}`)}</strong>
              <div class="recent-sub">
                <span class="mono">${escapeHtml(room.code)}</span>
                <span>•</span>
                <span class="ms-badge" style="padding:2px 8px;font-size:11px;">Guest</span>
              </div>
            </div>
            <div class="recent-actions">
              <button type="button" class="btn btn-glass btn-sm" data-copy="${escapeHtml(room.code)}">Copy Link</button>
              <a href="meeting.html?code=${encodeURIComponent(room.code)}" class="btn btn-primary btn-sm">Open</a>
            </div>
          </li>
        `
      )
      .join("");

    listEl.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(getInviteUrl(btn.dataset.copy), "Invite link copied!"));
    });
  }

  function renderDbMeetings() {
    const listEl = document.getElementById("recentRoomsList");
    if (!listEl) return;

    const filtered = dbMeetings.filter((m) => {
      if (activeFilter === "active") return m.status === "active";
      if (activeFilter === "hosted") return Boolean(m.is_host);
      return true;
    });

    if (!filtered.length) {
      listEl.innerHTML = `
        <li class="glass-subtle empty-state">
          No ${activeFilter === "all" ? "" : activeFilter + " "}meetings found yet. Create a new room above to get started!
        </li>
      `;
      return;
    }

    listEl.innerHTML = filtered
      .map((m) => {
        const isActive = m.status === "active";
        const isHost = Boolean(m.is_host);
        const statusBadge = isActive
          ? `<span class="ms-badge ms-badge-success" style="padding:2px 8px;font-size:11px;"><span class="ms-dot ms-dot-live"></span> Active</span>`
          : `<span class="ms-badge" style="padding:2px 8px;font-size:11px;">Ended</span>`;
        const roleBadge = isHost
          ? `<span class="ms-badge ms-badge-accent" style="padding:2px 8px;font-size:11px;">Host</span>`
          : `<span class="ms-badge" style="padding:2px 8px;font-size:11px;">Host: ${escapeHtml(m.host_name)}</span>`;
        const lockBadge = m.is_locked && isActive
          ? `<span class="ms-badge ms-badge-warning" style="padding:2px 8px;font-size:11px;">Locked</span>`
          : "";

        return `
          <li class="glass-subtle recent-item">
            <div class="recent-meta">
              <strong>${escapeHtml(m.title)}</strong>
              <div class="recent-sub">
                <span class="mono">${escapeHtml(m.meeting_code)}</span>
                ${statusBadge}
                ${roleBadge}
                ${lockBadge}
                <span>• ${Number(m.active_participants || 0)} live</span>
              </div>
            </div>
            <div class="recent-actions">
              ${
                isActive
                  ? `
                    <button type="button" class="btn btn-glass btn-sm" data-copy="${escapeHtml(m.meeting_code)}">Copy Link</button>
                    <a href="meeting.html?code=${encodeURIComponent(m.meeting_code)}" class="btn btn-primary btn-sm">Enter Room</a>
                    ${isHost ? `<button type="button" class="btn btn-danger btn-sm" data-end="${escapeHtml(m.meeting_code)}">End</button>` : ""}
                  `
                  : `<span style="font-size:12px;color:var(--text-muted);padding:6px 4px;">Session closed</span>`
              }
            </div>
          </li>
        `;
      })
      .join("");

    listEl.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(getInviteUrl(btn.dataset.copy), "Meeting invite link copied!"));
    });

    listEl.querySelectorAll("[data-end]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const code = btn.dataset.end;
        const ok = await confirmModal({
          title: `End Room ${code}?`,
          message: "This will close the meeting for everyone and clean up shared files.",
          confirmText: "End Meeting",
          danger: true
        });
        if (!ok) return;

        try {
          const res = await apiFetch(`/api/meetings/${encodeURIComponent(code)}/end`, {
            method: "POST",
            headers: { Authorization: `Bearer ${currentSession.token}` }
          });
          const data = await res.json();
          if (!res.ok || !data.success) throw new Error(data.message || "Failed to end meeting.");
          toast(`Meeting ${code} ended.`, "info");
          await loadMyMeetings();
        } catch (err) {
          toast(err.message, "error");
        }
      });
    });
  }

  /* ---------- Hardware Camera & Mic Check ---------- */
  async function populateDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === "videoinput");
      const mics = devices.filter((d) => d.kind === "audioinput");

      const camSelect = document.getElementById("cameraSelect");
      const micSelect = document.getElementById("micSelect");

      if (cams.length || mics.length) {
        document.getElementById("deviceSelectGroup").classList.remove("hidden");
      }

      camSelect.innerHTML = cams
        .map((c, i) => `<option value="${escapeHtml(c.deviceId)}">${escapeHtml(c.label || `Camera ${i + 1}`)}</option>`)
        .join("");
      micSelect.innerHTML = mics
        .map((m, i) => `<option value="${escapeHtml(m.deviceId)}">${escapeHtml(m.label || `Microphone ${i + 1}`)}</option>`)
        .join("");
    } catch (_) {}
  }

  function stopPreview() {
    if (analyserFrame) {
      cancelAnimationFrame(analyserFrame);
      analyserFrame = null;
    }
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (previewStream) {
      previewStream.getTracks().forEach((t) => t.stop());
      previewStream = null;
    }

    const video = document.getElementById("previewVideo");
    const placeholder = document.getElementById("previewPlaceholder");
    const toggleBtn = document.getElementById("togglePreviewBtn");
    const muteBtn = document.getElementById("mutePreviewMicBtn");
    const badge = document.getElementById("avStatusBadge");
    const fill = document.getElementById("micLevelFill");

    if (video) {
      video.srcObject = null;
      video.classList.add("hidden");
    }
    if (placeholder) placeholder.classList.remove("hidden");
    if (toggleBtn) toggleBtn.textContent = "Test Camera & Mic";
    if (muteBtn) {
      muteBtn.disabled = true;
      muteBtn.textContent = "Mute Preview Mic";
    }
    if (badge) {
      badge.className = "ms-badge";
      badge.textContent = "Preview Off";
    }
    if (fill) fill.style.width = "0%";
  }

  async function startPreview(videoDeviceId, audioDeviceId) {
    stopPreview();
    try {
      const constraints = {
        video: videoDeviceId ? { deviceId: { exact: videoDeviceId } } : true,
        audio: audioDeviceId ? { deviceId: { exact: audioDeviceId } } : true
      };
      previewStream = await navigator.mediaDevices.getUserMedia(constraints);
      await populateDevices();

      const video = document.getElementById("previewVideo");
      const placeholder = document.getElementById("previewPlaceholder");
      const toggleBtn = document.getElementById("togglePreviewBtn");
      const muteBtn = document.getElementById("mutePreviewMicBtn");
      const badge = document.getElementById("avStatusBadge");
      const fill = document.getElementById("micLevelFill");

      video.srcObject = previewStream;
      video.classList.remove("hidden");
      placeholder.classList.add("hidden");
      previewMicEnabled = true;

      toggleBtn.textContent = "Stop Preview";
      muteBtn.disabled = false;
      badge.className = "ms-badge ms-badge-success";
      badge.innerHTML = `<span class="ms-dot ms-dot-live"></span> Hardware Ready`;

      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (AudioContextClass && previewStream.getAudioTracks().length) {
        audioCtx = new AudioContextClass();
        const source = audioCtx.createMediaStreamSource(previewStream);
        const analyser = audioCtx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const dataArray = new Uint8Array(analyser.frequencyBinCount);

        const tick = () => {
          if (!previewStream) return;
          analyser.getByteFrequencyData(dataArray);
          const avg = dataArray.reduce((sum, v) => sum + v, 0) / dataArray.length;
          const pct = previewMicEnabled ? Math.min(100, Math.round((avg / 90) * 100)) : 0;
          if (fill) fill.style.width = `${pct}%`;
          analyserFrame = requestAnimationFrame(tick);
        };
        tick();
      }
    } catch (error) {
      toast(`Could not access camera/microphone: ${error.message}`, "error");
      stopPreview();
    }
  }

  /* ---------- Profile Settings Modal ---------- */
  function openProfileModal() {
    if (!currentSession) return;
    document.getElementById("profileNameInput").value = currentSession.user.name || "";
    document.getElementById("profileCurrentPw").value = "";
    document.getElementById("profileNewPw").value = "";
    document.getElementById("profileModalBackdrop").classList.remove("hidden");
  }

  function closeProfileModal() {
    document.getElementById("profileModalBackdrop").classList.add("hidden");
  }

  function renderAuthenticatedNavbar(name) {
    const userActions = document.getElementById("dashUserActions");
    userActions.innerHTML = `
      <button type="button" id="editProfileBtn" class="ms-user-chip" style="cursor:pointer;" title="Account settings">
        <span class="ms-avatar">${escapeHtml(getInitials(name))}</span>
        <span>${escapeHtml(name)}</span>
      </button>
      <button type="button" id="logoutBtn" class="btn btn-glass btn-sm btn-pill">Sign Out</button>
    `;

    document.getElementById("editProfileBtn").addEventListener("click", openProfileModal);
    document.getElementById("logoutBtn").addEventListener("click", () => {
      stopPreview();
      clearAuth();
      toast("Signed out successfully.", "info");
      window.location.href = "index.html";
    });
  }

  /* ---------- Initialize Workspace ---------- */
  document.addEventListener("DOMContentLoaded", async () => {
    updateClock();
    setInterval(updateClock, 15000);
    checkDatabaseHealth();

    currentSession = await verifySession();
    const welcomeHeading = document.getElementById("welcomeHeading");
    const rolePill = document.getElementById("rolePill");
    const guestBanner = document.getElementById("guestBanner");
    const createRoomBtn = document.getElementById("createRoomBtn");

    if (currentSession) {
      const name = currentSession.user.name || "Host";
      welcomeHeading.textContent = `Welcome back, ${name}`;
      rolePill.textContent = "AUTHENTICATED WORKSPACE";
      renderAuthenticatedNavbar(name);
    } else {
      guestBanner.classList.remove("hidden");
      rolePill.textContent = "GUEST LOBBY";
      createRoomBtn.textContent = "Sign In to Host";
    }

    await loadMyMeetings();

    // Filter pills
    document.querySelectorAll("[data-filter]").forEach((pill) => {
      pill.addEventListener("click", () => {
        activeFilter = pill.dataset.filter;
        document.querySelectorAll("[data-filter]").forEach((p) => p.classList.remove("active"));
        pill.classList.add("active");
        renderDbMeetings();
      });
    });

    // Profile Save Form
    document.getElementById("closeProfileModal").addEventListener("click", closeProfileModal);
    document.getElementById("profileForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentSession) return;
      const saveBtn = document.getElementById("saveProfileBtn");
      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";

      try {
        const res = await apiFetch("/api/auth/profile", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${currentSession.token}`
          },
          body: JSON.stringify({
            name: document.getElementById("profileNameInput").value.trim(),
            currentPassword: document.getElementById("profileCurrentPw").value,
            newPassword: document.getElementById("profileNewPw").value
          })
        });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.message || "Profile update failed.");

        saveAuth(data.token, data.user);
        currentSession = { token: data.token, user: data.user };
        welcomeHeading.textContent = `Welcome back, ${data.user.name}`;
        renderAuthenticatedNavbar(data.user.name);
        closeProfileModal();
        toast("Profile updated!", "success");
      } catch (err) {
        toast(err.message, "error");
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = "Save Changes";
      }
    });

    // Create Room Handler
    document.getElementById("createRoomForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!currentSession) {
        window.location.href = "login.html?redirect=dashboard.html";
        return;
      }

      const title = document.getElementById("newMeetingTitle").value.trim();
      if (!title) return toast("Please enter a meeting title.", "warning");

      createRoomBtn.disabled = true;
      createRoomBtn.textContent = "Creating room...";

      try {
        const response = await apiFetch("/api/meetings/create", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${currentSession.token}`
          },
          body: JSON.stringify({ title })
        });
        const data = await response.json();
        if (!response.ok || !data.success || !data.meeting?.meeting_code) {
          throw new Error(data.message || "Unable to create meeting.");
        }

        const code = String(data.meeting.meeting_code).toUpperCase();
        saveRecentMeeting({ code, title: data.meeting.title || title, role: "host" });
        stopPreview();

        window.location.href = `meeting.html?code=${encodeURIComponent(code)}`;
      } catch (error) {
        toast(error.message || "Meeting creation failed.", "error");
        createRoomBtn.disabled = false;
        createRoomBtn.textContent = "Create & Launch Room";
      }
    });

    // Join Room Handler
    document.getElementById("joinRoomForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      const code = extractMeetingCode(document.getElementById("joinMeetingCode").value);
      if (!code) return toast("Please enter a valid meeting code.", "warning");

      stopPreview();
      window.location.href = `meeting.html?code=${encodeURIComponent(code)}`;
    });

    // Hardware Preview Controls
    document.getElementById("togglePreviewBtn").addEventListener("click", () => {
      if (previewStream) stopPreview();
      else startPreview();
    });

    document.getElementById("cameraSelect").addEventListener("change", (e) => {
      if (previewStream) startPreview(e.target.value, document.getElementById("micSelect").value);
    });

    document.getElementById("micSelect").addEventListener("change", (e) => {
      if (previewStream) startPreview(document.getElementById("cameraSelect").value, e.target.value);
    });

    document.getElementById("mutePreviewMicBtn").addEventListener("click", (event) => {
      if (!previewStream) return;
      previewMicEnabled = !previewMicEnabled;
      previewStream.getAudioTracks().forEach((track) => {
        track.enabled = previewMicEnabled;
      });
      event.currentTarget.textContent = previewMicEnabled ? "Mute Preview Mic" : "Unmute Preview Mic";
    });

    window.addEventListener("beforeunload", stopPreview);
  });
})();
