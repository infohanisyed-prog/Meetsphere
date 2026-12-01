/* ==========================================================================
   MeetSphere — Complete Live Collaboration Studio Controller
   (LiveKit SFU + Persistent Chat & Whiteboard + Reactions + Host Moderation)
   ========================================================================== */
(() => {
  "use strict";

  const {
    API_BASE,
    apiFetch,
    escapeHtml,
    getInitials,
    toast,
    confirmModal,
    getCachedUser,
    clearAuth,
    copyText,
    getInviteUrl,
    saveRecentMeeting
  } = window.MeetSphere;

  const { Room, RoomEvent, Track } = window.LivekitClient || {};
  const $ = (id) => document.getElementById(id);

  // Dynamically load Socket.IO client from backend server (supports both port 5000 & IDE Live Server 5501)
  function ensureSocketIoScript() {
    if (window.io) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = `${API_BASE}/socket.io/socket.io.js`;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Could not connect to MeetSphere Socket.IO server."));
      document.head.appendChild(script);
    });
  }

  const urlParams = new URLSearchParams(window.location.search);
  const initialUrlCode = (urlParams.get("code") || "").trim().toUpperCase();

  // Studio State
  let TOKEN = "";
  let CURRENT_USER = null;
  let MEETING_CODE = "";
  let ROOM_TITLE = "MeetSphere Room";
  let IS_HOST = false;
  let IS_GUEST = false;
  let IS_ROOM_LOCKED = false;
  let joined = false;
  let autoJoiningFromUrl = false;

  let socket = null;
  let liveKitRoom = null;
  let liveKitConnected = false;
  let liveKitConnectionPromise = null;
  let localMediaStarted = false;
  let micEnabled = true;
  let cameraEnabled = true;
  let isSharing = false;
  let handRaised = false;

  let participantsCache = [];
  let activeStage = "video";
  let activeDrawerTab = "people";
  let drawerOpen = true;
  let unreadChat = 0;

  let timerInterval = null;
  let callStartedAt = null;

  // Whiteboard State
  const whiteboard = $("whiteboard");
  const ctx = whiteboard.getContext("2d");
  const brushColor = $("brushColor");
  const brushSize = $("brushSize");
  let isDrawing = false;
  let isErasing = false;
  let lastPoint = null;

  function setStatus(text) {
    if ($("status")) $("status").textContent = text;
    if ($("lobbyStatusBadge")) {
      $("lobbyStatusBadge").innerHTML = `<span class="ms-dot ms-dot-live"></span> ${escapeHtml(text)}`;
    }
  }

  /* ---------- Pre-Join Room Info Lookup ---------- */
  let infoLookupTimer = null;
  async function lookupRoomPreview(code) {
    const clean = String(code || "").trim().toUpperCase();
    const banner = $("roomPreviewBanner");
    if (!clean || clean.length < 4) {
      banner.classList.add("hidden");
      return;
    }

    try {
      const res = await apiFetch(`/api/meetings/${encodeURIComponent(clean)}/info`);
      const data = await res.json();
      if (!res.ok || !data.success) {
        banner.classList.add("hidden");
        return;
      }

      const m = data.meeting;
      banner.classList.remove("hidden");
      $("previewRoomTitle").textContent = m.title;
      $("previewRoomMeta").textContent = `Hosted by ${m.host_name} • ${Number(m.active_participants || 0)} active`;

      const badge = $("previewRoomBadge");
      if (m.status !== "active") {
        badge.className = "ms-badge ms-badge-danger";
        badge.textContent = "Ended";
      } else if (m.is_locked) {
        badge.className = "ms-badge ms-badge-warning";
        badge.textContent = "Locked";
      } else {
        badge.className = "ms-badge ms-badge-success";
        badge.textContent = "Open";
      }
    } catch (_) {
      banner.classList.add("hidden");
    }
  }

  /* ---------- Timer & Studio View Switching ---------- */
  function startCallTimer() {
    stopCallTimer();
    callStartedAt = Date.now();
    const render = () => {
      const elapsed = Math.floor((Date.now() - callStartedAt) / 1000);
      const mins = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const secs = String(elapsed % 60).padStart(2, "0");
      const hrs = Math.floor(elapsed / 3600);
      $("callTimer").textContent = hrs > 0 ? `${String(hrs).padStart(2, "0")}:${mins}:${secs}` : `${mins}:${secs}`;
    };
    render();
    timerInterval = setInterval(render, 1000);
  }

  function stopCallTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function applyLockUI(locked) {
    IS_ROOM_LOCKED = Boolean(locked);
    $("lockStateBadge").classList.toggle("hidden", !IS_ROOM_LOCKED);
    const lockBtn = $("toggleLockBtn");
    lockBtn.classList.toggle("hidden", !IS_HOST);
    lockBtn.textContent = IS_ROOM_LOCKED ? "Unlock Room" : "Lock Room";
  }

  function enterStudioMode() {
    $("lobbyView").classList.add("hidden");
    $("studioView").classList.remove("hidden");
    $("meetingCode").textContent = MEETING_CODE;
    $("roomTitleDisplay").textContent = ROOM_TITLE || `Room ${MEETING_CODE}`;

    const roleLabel = IS_HOST ? "Host" : IS_GUEST ? "Guest" : "Member";
    $("roleBadge").textContent = roleLabel;
    applyLockUI(IS_ROOM_LOCKED);

    const myName = IS_GUEST
      ? $("guestDisplayName").value.trim() || "Guest"
      : CURRENT_USER?.name || "You";
    $("localParticipantLabel").textContent = `${myName} (You)`;
    $("localFallbackAvatar").textContent = getInitials(myName);

    window.history.replaceState({}, "", `meeting.html?code=${encodeURIComponent(MEETING_CODE)}`);
    startCallTimer();
    updateControls();
  }

  function returnToLobbyMode(showRejoin = true) {
    stopCallTimer();
    $("studioView").classList.add("hidden");
    $("lobbyView").classList.remove("hidden");
    $("reactionBar").classList.add("hidden");

    if (showRejoin && MEETING_CODE) {
      $("rejoinBanner").classList.remove("hidden");
      $("rejoinCodeLabel").textContent = MEETING_CODE;
    } else {
      $("rejoinBanner").classList.add("hidden");
    }
    updateControls();
  }

  function switchLobbyTab(tab) {
    const isGuestTab = tab === "guest";
    $("tabMemberJoin").classList.toggle("active", !isGuestTab);
    $("tabMemberJoin").setAttribute("aria-selected", String(!isGuestTab));
    $("tabGuestJoin").classList.toggle("active", isGuestTab);
    $("tabGuestJoin").setAttribute("aria-selected", String(isGuestTab));
    $("memberLobbyPane").classList.toggle("hidden", isGuestTab);
    $("guestLobbyPane").classList.toggle("hidden", !isGuestTab);
  }

  function switchStage(stage) {
    activeStage = stage === "whiteboard" ? "whiteboard" : "video";
    const isWb = activeStage === "whiteboard";
    $("videoStage").classList.toggle("hidden", isWb);
    $("whiteboardStage").classList.toggle("hidden", !isWb);
    $("stageVideoBtn").classList.toggle("active", !isWb);
    $("stageWhiteboardBtn").classList.toggle("active", isWb);
    $("dockWhiteboardBtn").classList.toggle("active-feature", isWb);
  }

  function switchDrawerTab(tab) {
    activeDrawerTab = tab;
    document.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.drawerTab === tab);
    });
    $("panePeople").classList.toggle("hidden", tab !== "people");
    $("paneChat").classList.toggle("hidden", tab !== "chat");
    $("paneFiles").classList.toggle("hidden", tab !== "files");

    if (tab === "chat") {
      unreadChat = 0;
      updateUnreadChatUI();
    }
    if (!drawerOpen) toggleDrawer(true);
  }

  function toggleDrawer(forceState) {
    drawerOpen = typeof forceState === "boolean" ? forceState : !drawerOpen;
    $("collabDrawer").classList.toggle("hidden", !drawerOpen);
    $("studioBody").classList.toggle("drawer-closed", !drawerOpen);
    $("dockDrawerToggleBtn").classList.toggle("active-feature", drawerOpen);
  }

  function updateUnreadChatUI() {
    const badge = $("chatCountBadge");
    const dot = $("dockChatDot");
    if (unreadChat > 0) {
      badge.textContent = String(unreadChat);
      badge.classList.remove("hidden");
      dot.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
      dot.classList.add("hidden");
    }
  }

  function updateControls() {
    $("startCamera").classList.toggle("hidden", localMediaStarted);
    $("startCamera").disabled = !joined || localMediaStarted;

    $("toggleMic").disabled = !localMediaStarted;
    $("toggleMic").classList.toggle("muted-off", localMediaStarted && !micEnabled);
    $("micBtnLabel").textContent = micEnabled ? "Mute" : "Unmute";

    $("toggleCamera").disabled = !localMediaStarted;
    $("toggleCamera").classList.toggle("muted-off", localMediaStarted && !cameraEnabled);
    $("camBtnLabel").textContent = cameraEnabled ? "Cam Off" : "Cam On";

    $("localVideoFallback").classList.toggle("hidden", localMediaStarted && cameraEnabled);
    $("localFallbackLabel").textContent = localMediaStarted
      ? "Camera is paused"
      : "Camera is off — click Start Camera & Mic below";

    $("shareScreen").disabled = !localMediaStarted;
    $("shareScreen").classList.toggle("active-feature", isSharing);
    $("shareBtnLabel").textContent = isSharing ? "Stop Share" : "Share";

    $("raiseHandBtn").classList.toggle("active-feature", handRaised);
    $("handBtnLabel").textContent = handRaised ? "Lower" : "Hand";

    $("leaveMeeting").disabled = !joined;
    $("endMeeting").disabled = !IS_HOST || !joined;
    $("endMeeting").classList.toggle("hidden", !IS_HOST);
    $("toggleLockBtn").classList.toggle("hidden", !IS_HOST || !joined);

    $("createMeeting").disabled = joined || !TOKEN || IS_GUEST;
    $("joinMeeting").disabled = joined || !TOKEN || IS_GUEST;
    $("guestJoinButton").disabled = joined;

    $("uploadFile").disabled = !joined || !$("fileInput").files.length;
    $("refreshFiles").disabled = !joined;
  }

  /* ---------- Socket.IO Helpers ---------- */
  function emitWithAck(eventName, payload) {
    return new Promise((resolve, reject) => {
      if (!socket || !socket.connected) {
        reject(new Error("Not connected to MeetSphere server."));
        return;
      }
      socket.timeout(8000).emit(eventName, payload, (err, response) => {
        if (err) return reject(new Error(`${eventName}: request timed out`));
        if (response && response.success === false) {
          return reject(new Error(response.message || `${eventName} failed`));
        }
        resolve(response || { success: true });
      });
    });
  }

  function broadcastStatus() {
    if (!socket || !socket.connected || !joined) return;
    socket.emit("participant-status", {
      meetingCode: MEETING_CODE,
      micEnabled: localMediaStarted && micEnabled,
      cameraEnabled: localMediaStarted && cameraEnabled,
      sharingScreen: isSharing,
      handRaised
    });
  }

  function waitForSocketConnection() {
    if (socket && socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onConnect = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(err || new Error("Socket connection failed.")); };
      const cleanup = () => {
        socket.off("connect", onConnect);
        socket.off("connect_error", onError);
      };
      socket.once("connect", onConnect);
      socket.once("connect_error", onError);
      if (!socket.active) socket.connect();
    });
  }

  /* ---------- Participants & Host Moderation UI ---------- */
  function renderParticipants(participants) {
    participantsCache = Array.isArray(participants) ? participants : [];
    const list = $("participantsList");
    list.replaceChildren();
    $("peopleCountBadge").textContent = String(participantsCache.length || 1);

    if (!participantsCache.length) {
      list.innerHTML = `<li class="glass-subtle empty-state">Waiting for participant list...</li>`;
      return;
    }

    const micSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg>`;
    const camSvg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="6" width="14" height="12" rx="2"/><path d="m22 8-6 4 6 4V8Z"/></svg>`;

    const myParticipantId = IS_GUEST ? null : CURRENT_USER ? `user:${CURRENT_USER.id}` : null;

    participantsCache.forEach((p) => {
      const name = p.name || "Participant";
      const roleSub = p.isHost ? "Host" : p.guest ? "Guest" : "Member";
      const micClass = p.micEnabled === true ? "on" : p.micEnabled === false ? "off" : "";
      const camClass = p.cameraEnabled === true ? "on" : p.cameraEnabled === false ? "off" : "";
      const canModerate = IS_HOST && !p.isHost && p.participantId !== myParticipantId;

      const li = document.createElement("li");
      li.className = "glass-subtle person-row";
      li.innerHTML = `
        <div class="person-left">
          <span class="ms-avatar">${escapeHtml(getInitials(name))}</span>
          <div style="min-width:0;">
            <div class="person-name">${escapeHtml(name)} ${p.handRaised ? "✋" : ""}</div>
            <div class="person-sub">${escapeHtml(roleSub)}${p.sharingScreen ? " • Screen" : ""}</div>
          </div>
        </div>
        <div class="person-indicators">
          ${
            canModerate
              ? `
                <button type="button" class="mod-btn" data-mute="${escapeHtml(p.participantId)}" title="Mute participant">Mute</button>
                <button type="button" class="mod-btn kick" data-kick="${escapeHtml(p.participantId)}" title="Remove participant">Remove</button>
              `
              : ""
          }
          <span class="ind-pill ${micClass}" title="Microphone">${micSvg}</span>
          <span class="ind-pill ${camClass}" title="Camera">${camSvg}</span>
        </div>
      `;

      const muteBtn = li.querySelector("[data-mute]");
      if (muteBtn) {
        muteBtn.addEventListener("click", async () => {
          try {
            await emitWithAck("host-mute-participant", {
              meetingCode: MEETING_CODE,
              targetParticipantId: muteBtn.dataset.mute
            });
            toast(`Muted ${name}.`, "info");
          } catch (err) {
            toast(err.message, "error");
          }
        });
      }

      const kickBtn = li.querySelector("[data-kick]");
      if (kickBtn) {
        kickBtn.addEventListener("click", async () => {
          const ok = await confirmModal({
            title: `Remove ${name}?`,
            message: `${name} will be disconnected from this meeting room.`,
            confirmText: "Remove",
            danger: true
          });
          if (!ok) return;
          try {
            await emitWithAck("host-kick-participant", {
              meetingCode: MEETING_CODE,
              targetParticipantId: kickBtn.dataset.kick
            });
            toast(`Removed ${name} from the room.`, "info");
          } catch (err) {
            toast(err.message, "error");
          }
        });
      }

      list.appendChild(li);
    });
  }

  /* ---------- Floating Reactions ---------- */
  function spawnFloatingReaction(emoji, senderName) {
    const layer = $("reactionsLayer");
    if (!layer) return;

    const el = document.createElement("div");
    el.className = "floating-reaction";
    el.style.left = `${14 + Math.random() * 68}%`;
    el.innerHTML = `<span class="emoji">${escapeHtml(emoji)}</span><span>${escapeHtml(senderName || "")}</span>`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 3300);
  }

  /* ---------- LiveKit Video & Screen Share ---------- */
  function remoteTileId(identity) {
    return "remote-" + encodeURIComponent(String(identity));
  }

  function remoteScreenTileId(identity) {
    return "screen-" + encodeURIComponent(String(identity));
  }

  function ensureRemoteTile(participant) {
    const id = remoteTileId(participant.identity);
    let tile = $(id);
    if (tile) return tile;

    const displayName = participant.name || participant.identity || "Participant";
    tile = document.createElement("div");
    tile.className = "video-tile remote-video-card";
    tile.id = id;
    tile.innerHTML = `
      <video autoplay playsinline data-remote-camera="true"></video>
      <div class="tile-fallback" data-fallback>
        <div class="tile-fallback-avatar">${escapeHtml(getInitials(displayName))}</div>
        <span>Connected</span>
      </div>
      <div class="tile-overlay-bottom">
        <span class="tile-name-tag">${escapeHtml(displayName)}</span>
      </div>
    `;
    $("videoStage").appendChild(tile);
    return tile;
  }

  function ensureScreenShareTile(participant) {
    const id = remoteScreenTileId(participant.identity);
    let tile = $(id);
    if (tile) return tile;

    const displayName = participant.name || participant.identity || "Participant";
    tile = document.createElement("div");
    tile.className = "video-tile remote-video-card screen-share-tile";
    tile.id = id;
    tile.innerHTML = `
      <video autoplay playsinline data-remote-screen="true"></video>
      <div class="tile-overlay-bottom">
        <span class="tile-name-tag">${escapeHtml(displayName)} — Screen Share</span>
      </div>
    `;
    $("videoStage").prepend(tile);
    return tile;
  }

  function removeParticipantTiles(identity) {
    [remoteTileId(identity), remoteScreenTileId(identity)].forEach((id) => {
      const tile = $(id);
      if (tile) {
        tile.querySelectorAll("video,audio").forEach((el) => {
          try { if (el._liveKitTrack) el._liveKitTrack.detach(el); } catch (_) {}
          el.remove();
        });
        tile.remove();
      }
    });
  }

  function attachRemoteTrack(track, publication, participant) {
    if (!track || !participant) return;

    if (track.kind === "audio") {
      const tile = ensureRemoteTile(participant);
      const audio = track.attach();
      audio.autoplay = true;
      audio._liveKitTrack = track;
      tile.appendChild(audio);
      audio.play().catch(() => {});
      return;
    }

    if (publication?.source === Track.Source.ScreenShare) {
      const screenTile = ensureScreenShareTile(participant);
      const screenVideo = screenTile.querySelector("video[data-remote-screen]");
      if (screenVideo) {
        track.attach(screenVideo);
        screenVideo._liveKitTrack = track;
        screenVideo.play().catch(() => {});
      }
      return;
    }

    const tile = ensureRemoteTile(participant);
    const video = tile.querySelector("video[data-remote-camera]");
    const fallback = tile.querySelector("[data-fallback]");
    if (!video) return;

    const trackSid = publication?.trackSid || track.sid || "";
    if (video.dataset.trackSid === trackSid && video.srcObject) return;

    if (video._liveKitTrack) {
      try { video._liveKitTrack.detach(video); } catch (_) {}
    }
    track.attach(video);
    video._liveKitTrack = track;
    video.dataset.trackSid = trackSid;
    if (fallback) fallback.classList.add("hidden");
    video.play().catch(() => {});
  }

  async function connectLiveKitRoom() {
    if (!Room || !RoomEvent || !Track) {
      throw new Error("LiveKit client SDK could not be loaded.");
    }
    if (liveKitRoom && liveKitConnected) return true;
    if (liveKitConnectionPromise) return liveKitConnectionPromise;

    liveKitConnectionPromise = (async () => {
      let room = null;
      try {
        const response = await apiFetch("/api/meetings/livekit-token", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${TOKEN}`
          },
          body: JSON.stringify({ meetingCode: MEETING_CODE })
        });
        const data = await response.json();
        if (!response.ok || !data.success || !data.token || !data.livekitUrl) {
          throw new Error(data.message || "Unable to generate LiveKit room token.");
        }

        room = new Room();
        liveKitRoom = room;

        room.on(RoomEvent.ParticipantConnected, (participant) => ensureRemoteTile(participant));
        room.on(RoomEvent.ParticipantDisconnected, (participant) => removeParticipantTiles(participant.identity));
        room.on(RoomEvent.TrackSubscribed, (track, pub, participant) => attachRemoteTrack(track, pub, participant));
        room.on(RoomEvent.TrackUnsubscribed, (track, pub, participant) => {
          track.detach().forEach((el) => {
            if (el.tagName === "AUDIO") el.remove();
            else if (el.tagName === "VIDEO") {
              el.pause();
              el.srcObject = null;
              el._liveKitTrack = null;
              el.dataset.trackSid = "";
            }
          });
          if (pub?.source === Track.Source.ScreenShare) {
            $(remoteScreenTileId(participant.identity))?.remove();
          } else if (pub?.source === Track.Source.Camera) {
            $(remoteTileId(participant.identity))?.querySelector("[data-fallback]")?.classList.remove("hidden");
          }
        });

        await room.connect(data.livekitUrl, data.token);
        if (liveKitRoom !== room) {
          await room.disconnect();
          return false;
        }
        liveKitConnected = true;

        room.remoteParticipants.forEach((participant) => {
          ensureRemoteTile(participant);
          participant.trackPublications.forEach((pub) => {
            if (pub.track && pub.isSubscribed) attachRemoteTrack(pub.track, pub, participant);
          });
        });

        setStatus("LiveKit SFU Connected");
        return true;
      } catch (error) {
        liveKitConnected = false;
        if (room) {
          try { await room.disconnect(); } catch (_) {}
        }
        if (liveKitRoom === room) liveKitRoom = null;
        throw error;
      }
    })();

    try {
      return await liveKitConnectionPromise;
    } finally {
      liveKitConnectionPromise = null;
    }
  }

  async function startCameraAndMic() {
    if (!joined) return toast("Join a meeting room first.", "warning");
    if (localMediaStarted && liveKitRoom && liveKitConnected) return;

    await connectLiveKitRoom();
    await liveKitRoom.localParticipant.enableCameraAndMicrophone();

    const camPub = liveKitRoom.localParticipant.getTrackPublication(Track.Source.Camera);
    if (camPub?.track) {
      const localVideo = $("localVideo");
      camPub.track.attach(localVideo);
      localVideo.muted = true;
      await localVideo.play().catch(() => {});
    }

    localMediaStarted = true;
    micEnabled = true;
    cameraEnabled = true;
    updateControls();
    broadcastStatus();
    setStatus("Camera & Mic Live");
    toast("Your camera and microphone are now live.", "success");
  }

  async function stopLocalMedia() {
    const room = liveKitRoom;
    liveKitRoom = null;
    liveKitConnected = false;
    liveKitConnectionPromise = null;

    if (room) {
      try { await room.localParticipant.setScreenShareEnabled(false); } catch (_) {}
      try { await room.disconnect(); } catch (_) {}
    }

    const localVideo = $("localVideo");
    if (localVideo) {
      localVideo.srcObject = null;
      localVideo.removeAttribute("src");
      localVideo.load();
    }

    $("videoStage").querySelectorAll(".remote-video-card").forEach((el) => el.remove());
    localMediaStarted = false;
    micEnabled = true;
    cameraEnabled = true;
    isSharing = false;
    handRaised = false;
    updateControls();
  }

  /* ---------- Room Entry & State Hydration ---------- */
  async function finalizeRoomEntry(code) {
    const roomAck = await emitWithAck("join-meeting-room", code);
    joined = true;

    if (typeof roomAck.isHost === "boolean") IS_HOST = roomAck.isHost;
    if (typeof roomAck.isLocked === "boolean") IS_ROOM_LOCKED = roomAck.isLocked;
    if (roomAck.title) ROOM_TITLE = roomAck.title;

    const role = IS_HOST ? "host" : IS_GUEST ? "guest" : "participant";
    saveRecentMeeting({ code, title: ROOM_TITLE, role });

    // Hydrate persistent chat messages
    const chatContainer = $("chatMessages");
    chatContainer.innerHTML = `<div class="chat-empty">No messages yet. Say hello to everyone in the room!</div>`;
    unreadChat = 0;
    updateUnreadChatUI();
    if (Array.isArray(roomAck.chatHistory) && roomAck.chatHistory.length) {
      roomAck.chatHistory.forEach((msg) => appendChatMessage(msg, true));
    }

    // Hydrate persistent whiteboard strokes
    ctx.clearRect(0, 0, whiteboard.width, whiteboard.height);
    if (Array.isArray(roomAck.whiteboardStrokes)) {
      roomAck.whiteboardStrokes.forEach((stroke) => drawWhiteboardLine(stroke));
    }

    enterStudioMode();
    await loadSharedFiles();
    try {
      await connectLiveKitRoom();
    } catch (lkErr) {
      toast(`Video server note: ${lkErr.message}`, "warning");
    }
    broadcastStatus();
  }

  async function createNewMeeting() {
    const title = $("meetingTitle").value.trim();
    if (!title) return toast("Please enter a meeting title.", "warning");
    if (!TOKEN || IS_GUEST) return toast("Please sign in with an account to host a meeting.", "warning");

    $("createMeeting").disabled = true;
    try {
      if (!socket.connected) await waitForSocketConnection();
      const response = await apiFetch("/api/meetings/create", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ title })
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.meeting?.meeting_code) {
        throw new Error(data.message || "Meeting creation failed.");
      }

      MEETING_CODE = String(data.meeting.meeting_code).toUpperCase();
      ROOM_TITLE = data.meeting.title || title;
      IS_HOST = true;
      IS_GUEST = false;

      await finalizeRoomEntry(MEETING_CODE);
      toast(`Room ${MEETING_CODE} created! Share the invite link with participants.`, "success");
    } catch (error) {
      toast(error.message || "Could not create meeting.", "error");
    } finally {
      updateControls();
    }
  }

  async function joinExistingMeeting(explicitCode) {
    const code = String(explicitCode || $("meetingCodeInput").value || "").trim().toUpperCase();
    if (!code) return toast("Please enter a meeting code.", "warning");
    if (!TOKEN || IS_GUEST) return toast("Sign in first, or switch to the 'Join as Guest' tab.", "warning");

    $("joinMeeting").disabled = true;
    try {
      if (!socket.connected) await waitForSocketConnection();

      const res = await apiFetch("/api/meetings/join", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ meetingCode: code })
      });
      const joinData = await res.json();
      if (!res.ok || !joinData.success) {
        throw new Error(joinData.message || "Could not join meeting.");
      }

      MEETING_CODE = code;
      IS_HOST = Boolean(joinData.isHost);
      IS_GUEST = false;
      if (joinData.meeting?.title) ROOM_TITLE = joinData.meeting.title;

      await finalizeRoomEntry(code);
      toast(`Joined room ${code}${IS_HOST ? " as Host" : ""}`, "success");
    } catch (error) {
      toast(error.message || "Unable to join meeting.", "error");
    } finally {
      updateControls();
    }
  }

  async function joinMeetingAsGuest() {
    const displayName = $("guestDisplayName").value.trim();
    const code = $("guestMeetingCode").value.trim().toUpperCase();
    if (!displayName) return toast("Please enter your display name.", "warning");
    if (!code) return toast("Please enter a meeting code.", "warning");

    $("guestJoinButton").disabled = true;
    $("guestJoinMessage").textContent = "Verifying meeting code...";

    try {
      const response = await apiFetch("/api/meetings/guest-join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ meetingCode: code, displayName })
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.token) {
        throw new Error(data.message || "Guest join failed.");
      }

      TOKEN = data.token;
      IS_GUEST = true;
      IS_HOST = false;
      MEETING_CODE = String(data.meeting?.meeting_code || code).toUpperCase();
      ROOM_TITLE = data.meeting?.title || `Room ${MEETING_CODE}`;

      socket.auth = { token: TOKEN };
      if (socket.connected) socket.disconnect();
      await waitForSocketConnection();
      await finalizeRoomEntry(MEETING_CODE);
      toast(`Joined ${MEETING_CODE} as ${displayName}`, "success");
    } catch (error) {
      toast(error.message || "Could not join as guest.", "error");
      $("guestJoinMessage").textContent = error.message || "Unable to join meeting.";
      $("guestJoinButton").disabled = false;
    }
  }

  async function leaveMeeting() {
    if (!joined) return;
    try {
      await emitWithAck("leave-meeting-room", MEETING_CODE);
    } catch (_) {}
    joined = false;
    await stopLocalMedia();
    renderParticipants([]);
    returnToLobbyMode(true);
    toast("You left the meeting room.", "info");
  }

  async function rejoinMeeting() {
    if (joined || !MEETING_CODE) return;
    try {
      if (!socket.connected) await waitForSocketConnection();
      await finalizeRoomEntry(MEETING_CODE);
      toast(`Rejoined ${MEETING_CODE}`, "success");
    } catch (error) {
      toast(`Could not rejoin: ${error.message}`, "error");
    }
  }

  async function endMeeting() {
    if (!IS_HOST || !joined) return;
    const confirmed = await confirmModal({
      title: "End Meeting for Everyone?",
      message: "This will permanently close the room, disconnect all participants, and clean up shared files.",
      confirmText: "End Meeting",
      cancelText: "Keep Open",
      danger: true
    });
    if (!confirmed) return;

    try {
      await emitWithAck("end-meeting", MEETING_CODE);
      joined = false;
      await stopLocalMedia();
      MEETING_CODE = "";
      returnToLobbyMode(false);
      toast("Meeting ended for all participants.", "info");
    } catch (error) {
      toast(`Could not end meeting: ${error.message}`, "error");
    }
  }

  /* ---------- Persistent Real-Time Chat ---------- */
  function appendChatMessage(msg, isHistory = false) {
    const container = $("chatMessages");
    const empty = container.querySelector(".chat-empty");
    if (empty) empty.remove();

    const myId = IS_GUEST ? null : CURRENT_USER?.id;
    const isMine = !IS_GUEST && myId && String(msg.userId) === String(myId);

    const bubble = document.createElement("div");
    bubble.className = `chat-bubble${isMine ? " mine" : ""}`;

    const sender = isMine ? "You" : msg.name || (msg.isGuest ? "Guest" : "Participant");
    const timeStr = new Date(msg.sentAt || Date.now()).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit"
    });

    bubble.innerHTML = `
      <div class="chat-meta">
        <strong>${escapeHtml(sender)}</strong>
        <span>${escapeHtml(timeStr)}</span>
      </div>
      <div class="chat-text">${escapeHtml(msg.message)}</div>
    `;

    container.appendChild(bubble);
    container.scrollTop = container.scrollHeight;

    if (!isHistory && !isMine && (activeDrawerTab !== "chat" || !drawerOpen)) {
      unreadChat++;
      updateUnreadChatUI();
    }
  }

  /* ---------- Real-Time Shared Files Vault ---------- */
  function formatFileSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function loadSharedFiles() {
    if (!joined || !MEETING_CODE) return;
    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(MEETING_CODE)}`, {
        headers: { Authorization: `Bearer ${TOKEN}` }
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Could not load files.");

      const list = $("sharedFilesList");
      list.replaceChildren();
      $("filesCountBadge").textContent = String(data.files.length);

      if (!data.files.length) {
        list.innerHTML = `<li class="glass-subtle empty-state">No files shared in this room yet.</li>`;
        return;
      }

      data.files.forEach((file) => {
        const li = document.createElement("li");
        li.className = "glass-subtle file-card";
        const uploadedTime = file.uploadedAt
          ? new Date(file.uploadedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          : "";

        li.innerHTML = `
          <div class="file-info">
            <strong title="${escapeHtml(file.originalName)}">${escapeHtml(file.originalName)}</strong>
            <span>${escapeHtml(formatFileSize(file.size))} • ${escapeHtml(file.uploadedBy || "Member")}${uploadedTime ? ` • ${escapeHtml(uploadedTime)}` : ""}</span>
          </div>
          <div style="display:flex;gap:5px;flex-shrink:0;">
            <button type="button" class="btn btn-glass btn-sm" data-dl>Get</button>
            ${file.canDelete ? `<button type="button" class="btn btn-danger btn-sm" data-del title="Delete file">×</button>` : ""}
          </div>
        `;
        li.querySelector("[data-dl]").addEventListener("click", () => {
          downloadSharedFile(file.storedName, file.originalName);
        });
        const delBtn = li.querySelector("[data-del]");
        if (delBtn) {
          delBtn.addEventListener("click", () => deleteSharedFile(file.storedName, file.originalName));
        }
        list.appendChild(li);
      });
    } catch (error) {
      $("fileMessage").textContent = error.message;
    }
  }

  async function uploadMeetingFile() {
    if (!joined) return;
    const file = $("fileInput").files[0];
    if (!file) return;
    if (file.size > 25 * 1024 * 1024) {
      toast("File exceeds the 25 MB limit.", "error");
      return;
    }

    const formData = new FormData();
    formData.append("file", file);
    $("uploadFile").disabled = true;
    $("fileMessage").textContent = "Uploading...";

    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(MEETING_CODE)}/upload`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: formData
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Upload failed.");

      $("fileInput").value = "";
      $("fileMessage").textContent = "Shared with room!";
      toast(`Shared "${file.name}"`, "success");
      await loadSharedFiles();
    } catch (error) {
      $("fileMessage").textContent = error.message;
      toast(error.message, "error");
    } finally {
      updateControls();
    }
  }

  async function deleteSharedFile(storedName, originalName) {
    try {
      const res = await apiFetch(
        `/api/files/${encodeURIComponent(MEETING_CODE)}/${encodeURIComponent(storedName)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${TOKEN}` }
        }
      );
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.message || "Delete failed.");
      toast(`Deleted "${originalName}"`, "info");
      await loadSharedFiles();
    } catch (err) {
      toast(err.message, "error");
    }
  }

  async function downloadSharedFile(storedName, originalName) {
    try {
      const url = `/api/files/${encodeURIComponent(MEETING_CODE)}/${encodeURIComponent(storedName)}/download`;
      const res = await apiFetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (!res.ok) throw new Error("Download failed.");
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = originalName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (error) {
      toast(error.message || "Unable to download file.", "error");
    }
  }

  /* ---------- Collaborative Whiteboard ---------- */
  function getWhiteboardPoint(event) {
    const rect = whiteboard.getBoundingClientRect();
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height
    };
  }

  function drawWhiteboardLine(data) {
    const w = whiteboard.width;
    const h = whiteboard.height;
    ctx.beginPath();
    ctx.moveTo(data.x0 * w, data.y0 * h);
    ctx.lineTo(data.x1 * w, data.y1 * h);
    ctx.strokeStyle = data.color;
    ctx.lineWidth = data.lineWidth * (w / Math.max(whiteboard.clientWidth, 320));
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.stroke();
  }

  whiteboard.addEventListener("pointerdown", (event) => {
    if (!joined) return;
    isDrawing = true;
    lastPoint = getWhiteboardPoint(event);
    whiteboard.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  whiteboard.addEventListener("pointermove", (event) => {
    if (!isDrawing || !joined || !lastPoint) return;
    const pt = getWhiteboardPoint(event);
    const payload = {
      meetingCode: MEETING_CODE,
      x0: lastPoint.x,
      y0: lastPoint.y,
      x1: pt.x,
      y1: pt.y,
      color: isErasing ? "#ffffff" : brushColor.value,
      lineWidth: Number(brushSize.value)
    };
    drawWhiteboardLine(payload);
    socket?.emit("whiteboard-draw", payload);
    lastPoint = pt;
    event.preventDefault();
  });

  const stopDraw = () => { isDrawing = false; lastPoint = null; };
  whiteboard.addEventListener("pointerup", stopDraw);
  whiteboard.addEventListener("pointercancel", stopDraw);
  whiteboard.addEventListener("lostpointercapture", stopDraw);

  /* ---------- Boot & Socket Event Wiring ---------- */
  async function bootStudio() {
    updateControls();

    if (initialUrlCode) {
      $("meetingCodeInput").value = initialUrlCode;
      $("guestMeetingCode").value = initialUrlCode;
      $("lobbyTitle").textContent = `Join Room ${initialUrlCode}`;
      $("loginLink").href = `login.html?code=${encodeURIComponent(initialUrlCode)}`;
      lookupRoomPreview(initialUrlCode);
    }

    try {
      await ensureSocketIoScript();
    } catch (err) {
      setStatus("Server Offline");
      toast(err.message, "error");
      return;
    }

    socket = window.io(API_BASE || undefined, {
      auth: { token: TOKEN },
      autoConnect: false
    });

    socket.on("connect", () => setStatus("Connected"));
    socket.on("connect_error", (err) => {
      setStatus("Disconnected");
      if (joined) toast(`Connection interrupted: ${err.message}`, "warning");
    });
    socket.on("disconnect", () => setStatus(joined ? "Reconnecting..." : "Ready"));

    socket.on("participants-updated", renderParticipants);
    socket.on("participant-joined", (data) => {
      toast(`${data?.name || "A participant"} joined the room.`, "info", 2400);
    });
    socket.on("participant-left", (data) => {
      if (!data) return;
      renderParticipants(participantsCache.filter((p) => p.participantId !== data.participantId));
    });

    socket.on("whiteboard-draw", (data) => { if (data) drawWhiteboardLine(data); });
    socket.on("whiteboard-clear", (data) => {
      ctx.clearRect(0, 0, whiteboard.width, whiteboard.height);
      toast(`Whiteboard cleared${data?.clearedBy ? ` by ${data.clearedBy}` : ""}.`, "info", 2200);
    });

    socket.on("receive-message", (msg) => { if (msg) appendChatMessage(msg, false); });
    socket.on("receive-reaction", (data) => {
      if (data?.emoji) spawnFloatingReaction(data.emoji, data.senderName);
    });

    socket.on("files-updated", () => {
      if (joined) loadSharedFiles();
    });

    socket.on("room-lock-changed", (data) => {
      applyLockUI(data?.isLocked);
      toast(data?.isLocked ? "Room locked by host." : "Room unlocked by host.", "info", 2600);
    });

    socket.on("muted-by-host", async (data) => {
      if (liveKitRoom && localMediaStarted && micEnabled) {
        try {
          await liveKitRoom.localParticipant.setMicrophoneEnabled(false);
        } catch (_) {}
        micEnabled = false;
        updateControls();
        broadcastStatus();
      }
      toast(data?.message || "The host muted your microphone.", "warning");
    });

    socket.on("kicked-from-meeting", async (data) => {
      joined = false;
      await stopLocalMedia();
      MEETING_CODE = "";
      returnToLobbyMode(false);
      toast(data?.message || "You were removed from the meeting.", "error", 5500);
    });

    socket.on("meeting-ended", async (data) => {
      joined = false;
      await stopLocalMedia();
      MEETING_CODE = "";
      returnToLobbyMode(false);
      toast(data?.message || "The host has ended this meeting.", "warning", 5000);
    });

    // Check Saved Session
    const savedToken = localStorage.getItem("token");
    if (!savedToken) {
      $("authStatusTitle").textContent = "Not signed in";
      $("authMessage").textContent = "Sign in to host or join as a registered member.";
      $("loginLink").classList.remove("hidden");
      $("logoutAccount").classList.add("hidden");
      if (initialUrlCode) switchLobbyTab("guest");
      updateControls();
      return;
    }

    try {
      const response = await apiFetch("/api/auth/me", {
        headers: { Authorization: `Bearer ${savedToken}` }
      });
      const data = await response.json();
      if (!response.ok || !data.success) throw new Error("Session expired");

      const cached = getCachedUser() || {};
      CURRENT_USER = {
        ...cached,
        ...data.user,
        name: data.user?.name || cached.name || "Member"
      };

      TOKEN = savedToken;
      socket.auth = { token: TOKEN };
      $("authStatusTitle").textContent = `Signed in as ${CURRENT_USER.name}`;
      $("authMessage").textContent = CURRENT_USER.email || "Authenticated session active";
      $("loginLink").classList.add("hidden");
      $("logoutAccount").classList.remove("hidden");
      updateControls();

      await waitForSocketConnection();

      if (initialUrlCode && !autoJoiningFromUrl) {
        autoJoiningFromUrl = true;
        await joinExistingMeeting(initialUrlCode);
      }
    } catch (_) {
      clearAuth();
      TOKEN = "";
      $("authStatusTitle").textContent = "Session expired";
      $("authMessage").textContent = "Please sign in again or join as a guest.";
      $("loginLink").classList.remove("hidden");
      if (initialUrlCode) switchLobbyTab("guest");
      updateControls();
    }
  }

  /* ---------- UI Event Bindings ---------- */
  $("tabMemberJoin").addEventListener("click", () => switchLobbyTab("member"));
  $("tabGuestJoin").addEventListener("click", () => switchLobbyTab("guest"));

  // Live pre-join room lookup when typing code
  [$("meetingCodeInput"), $("guestMeetingCode")].forEach((inp) => {
    inp.addEventListener("input", () => {
      clearTimeout(infoLookupTimer);
      infoLookupTimer = setTimeout(() => lookupRoomPreview(inp.value), 350);
    });
  });

  $("createMeeting").addEventListener("click", createNewMeeting);
  $("joinMeeting").addEventListener("click", () => joinExistingMeeting());
  $("guestJoinButton").addEventListener("click", joinMeetingAsGuest);
  $("rejoinMeetingBtn").addEventListener("click", rejoinMeeting);

  $("logoutAccount").addEventListener("click", () => {
    clearAuth();
    if (socket?.connected) socket.disconnect();
    window.location.href = "login.html";
  });

  $("copyCodeBtn").addEventListener("click", () => {
    if (MEETING_CODE) copyText(MEETING_CODE, `Copied code ${MEETING_CODE}`);
  });

  $("copyInviteBtn").addEventListener("click", () => {
    if (MEETING_CODE) copyText(getInviteUrl(MEETING_CODE), "Shareable invite link copied!");
  });

  $("toggleLockBtn").addEventListener("click", async () => {
    if (!IS_HOST || !joined) return;
    try {
      await emitWithAck("toggle-room-lock", MEETING_CODE);
    } catch (err) {
      toast(err.message, "error");
    }
  });

  $("stageVideoBtn").addEventListener("click", () => switchStage("video"));
  $("stageWhiteboardBtn").addEventListener("click", () => switchStage("whiteboard"));
  $("dockWhiteboardBtn").addEventListener("click", () => {
    switchStage(activeStage === "whiteboard" ? "video" : "whiteboard");
  });

  document.querySelectorAll("[data-drawer-tab]").forEach((btn) => {
    btn.addEventListener("click", () => switchDrawerTab(btn.dataset.drawerTab));
  });

  $("dockChatBtn").addEventListener("click", () => switchDrawerTab("chat"));
  $("dockDrawerToggleBtn").addEventListener("click", () => toggleDrawer());

  $("startCamera").addEventListener("click", async () => {
    try { await startCameraAndMic(); }
    catch (err) { toast(`Camera/Mic error: ${err.message}`, "error"); }
  });

  $("toggleMic").addEventListener("click", async () => {
    if (!liveKitRoom || !localMediaStarted) return;
    const next = !micEnabled;
    try {
      await liveKitRoom.localParticipant.setMicrophoneEnabled(next);
      micEnabled = next;
      updateControls();
      broadcastStatus();
    } catch (err) { toast(`Mic error: ${err.message}`, "error"); }
  });

  $("toggleCamera").addEventListener("click", async () => {
    if (!liveKitRoom || !localMediaStarted) return;
    const next = !cameraEnabled;
    try {
      await liveKitRoom.localParticipant.setCameraEnabled(next);
      cameraEnabled = next;
      updateControls();
      broadcastStatus();
    } catch (err) { toast(`Camera error: ${err.message}`, "error"); }
  });

  $("shareScreen").addEventListener("click", async () => {
    if (!liveKitRoom || !localMediaStarted) {
      toast("Start your camera and microphone first.", "warning");
      return;
    }
    const next = !isSharing;
    try {
      await liveKitRoom.localParticipant.setScreenShareEnabled(next);
      isSharing = next;
      updateControls();
      broadcastStatus();
    } catch (err) {
      if (err.name !== "NotAllowedError") toast(`Screen share error: ${err.message}`, "error");
    }
  });

  $("raiseHandBtn").addEventListener("click", () => {
    if (!joined) return;
    handRaised = !handRaised;
    updateControls();
    broadcastStatus();
  });

  $("reactionsToggleBtn").addEventListener("click", () => {
    $("reactionBar").classList.toggle("hidden");
  });

  document.querySelectorAll(".reaction-emoji-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!joined) return;
      socket?.emit("send-reaction", { meetingCode: MEETING_CODE, emoji: btn.dataset.emoji });
      $("reactionBar").classList.add("hidden");
    });
  });

  $("leaveMeeting").addEventListener("click", leaveMeeting);
  $("endMeeting").addEventListener("click", endMeeting);

  $("chatForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!joined) return;
    const input = $("chatInput");
    const text = input.value.trim();
    if (!text) return;

    input.value = "";
    try {
      await emitWithAck("send-message", { meetingCode: MEETING_CODE, message: text });
    } catch (err) {
      toast(err.message || "Could not send message.", "error");
    }
  });

  $("fileInput").addEventListener("change", updateControls);
  $("uploadFile").addEventListener("click", uploadMeetingFile);
  $("refreshFiles").addEventListener("click", loadSharedFiles);

  document.querySelectorAll(".color-swatch").forEach((swatch) => {
    swatch.addEventListener("click", () => {
      isErasing = false;
      $("eraser").textContent = "Eraser";
      brushColor.value = swatch.dataset.color;
      document.querySelectorAll(".color-swatch").forEach((s) => s.classList.remove("active"));
      swatch.classList.add("active");
    });
  });

  brushColor.addEventListener("input", () => {
    isErasing = false;
    $("eraser").textContent = "Eraser";
    document.querySelectorAll(".color-swatch").forEach((s) => s.classList.remove("active"));
  });

  $("eraser").addEventListener("click", () => {
    isErasing = !isErasing;
    $("eraser").textContent = isErasing ? "Use Brush" : "Eraser";
    $("eraser").classList.toggle("active-feature", isErasing);
  });

  $("clearWhiteboard").addEventListener("click", () => {
    if (!joined) return;
    socket?.emit("whiteboard-clear", MEETING_CODE);
  });

  $("downloadWhiteboard").addEventListener("click", () => {
    const link = document.createElement("a");
    link.download = `meetsphere-board-${MEETING_CODE || "snapshot"}.png`;
    link.href = whiteboard.toDataURL("image/png");
    link.click();
  });

  bootStudio();
})();
