require("dotenv").config();

const http = require("http");
const os = require("os");
const jwt = require("jsonwebtoken");
const { Server } = require("socket.io");

const app = require("./src/app");
const pool = require("./src/config/db");
const { cleanupMeetingUploads } = require("./src/controllers/meetingController");

const PORT = process.env.PORT || 5000;
const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST", "PUT", "DELETE"]
    }
});

// Expose Socket.IO to Express routes (for real-time file vault & REST host actions)
app.set("io", io);

const ALLOWED_REACTIONS = new Set(["👍", "👏", "🎉", "❤️", "💡", "🔥"]);

function getLocalNetworkIp() {
    const interfaces = os.networkInterfaces();
    for (const list of Object.values(interfaces)) {
        for (const iface of list || []) {
            if (iface.family === "IPv4" && !iface.internal) {
                return iface.address;
            }
        }
    }
    return "localhost";
}

// Socket.IO JWT Authentication
io.use(async (socket, next) => {
    try {
        const token = socket.handshake.auth?.token;

        if (!token) {
            return next(new Error("Authentication token required"));
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const isRegisteredUser =
            decoded.id !== undefined && decoded.id !== null;

        const isGuestUser =
            decoded.role === "guest" &&
            typeof decoded.guestId === "string" &&
            typeof decoded.name === "string" &&
            typeof decoded.meetingCode === "string";

        if (!isRegisteredUser && !isGuestUser) {
            return next(new Error("Invalid user token"));
        }

        // Hydrate name from DB if an older JWT did not carry `name`
        if (isRegisteredUser && !decoded.name) {
            try {
                const uRes = await pool.query(
                    "SELECT name FROM users WHERE id = $1",
                    [decoded.id]
                );
                if (uRes.rows[0]?.name) {
                    decoded.name = uRes.rows[0].name;
                }
            } catch (_) {}
        }

        socket.user = decoded;
        next();
    } catch (error) {
        next(new Error("Invalid or expired token"));
    }
});

io.on("connection", (socket) => {
    socket.data.meetingStatuses = {};
    socket.data.meetingRooms = new Set();

    async function getActiveMeeting(code) {
        const res = await pool.query(
            `SELECT id, meeting_code, title, host_id, is_locked
             FROM meetings
             WHERE meeting_code = $1 AND status = 'active'`,
            [code]
        );
        return res.rows[0] || null;
    }

    async function updateParticipants(room, explicitHostId = null) {
        try {
            let hostId = explicitHostId;
            if (hostId === null) {
                const m = await getActiveMeeting(room);
                hostId = m?.host_id ?? null;
            }

            const roomSockets = await io.in(room).fetchSockets();

            const registeredIds = [
                ...new Set(
                    roomSockets
                        .map((s) => s.user?.id)
                        .filter((id) => id !== undefined && id !== null)
                        .map((id) => Number(id))
                )
            ];

            const registeredResult = registeredIds.length
                ? await pool.query(
                      `SELECT id, name
                       FROM users
                       WHERE id = ANY($1::int[])
                       ORDER BY name`,
                      [registeredIds]
                  )
                : { rows: [] };

            const registeredParticipants = registeredResult.rows.map((user) => {
                const participantSockets = roomSockets.filter(
                    (s) => String(s.user?.id) === String(user.id)
                );

                const statuses = participantSockets
                    .map((s) => s.data.meetingStatuses?.[room])
                    .filter(Boolean);

                return {
                    ...user,
                    participantId: `user:${user.id}`,
                    guest: false,
                    isHost: hostId !== null && String(user.id) === String(hostId),
                    micEnabled: statuses.length
                        ? statuses.some((st) => st.micEnabled === true)
                        : null,
                    cameraEnabled: statuses.length
                        ? statuses.some((st) => st.cameraEnabled === true)
                        : null,
                    sharingScreen: statuses.some((st) => st.sharingScreen === true),
                    handRaised: statuses.some((st) => st.handRaised === true)
                };
            });

            const guestParticipants = [];
            const guestSockets = roomSockets.filter(
                (s) => s.user?.role === "guest"
            );

            for (const guestSocket of guestSockets) {
                const guestId = guestSocket.user.guestId;
                if (guestParticipants.some((p) => p.guestId === guestId)) {
                    continue;
                }

                const participantSockets = guestSockets.filter(
                    (s) => s.user.guestId === guestId
                );
                const statuses = participantSockets
                    .map((s) => s.data.meetingStatuses?.[room])
                    .filter(Boolean);

                guestParticipants.push({
                    id: null,
                    guestId,
                    name: guestSocket.user.name,
                    participantId: `guest:${guestId}`,
                    guest: true,
                    isHost: false,
                    micEnabled: statuses.length
                        ? statuses.some((st) => st.micEnabled === true)
                        : null,
                    cameraEnabled: statuses.length
                        ? statuses.some((st) => st.cameraEnabled === true)
                        : null,
                    sharingScreen: statuses.some((st) => st.sharingScreen === true),
                    handRaised: statuses.some((st) => st.handRaised === true)
                });
            }

            // Sort Host first, then registered, then guests
            const participants = [...registeredParticipants, ...guestParticipants].sort(
                (a, b) => Number(b.isHost) - Number(a.isHost)
            );

            io.to(room).emit("participants-updated", participants);
            return participants;
        } catch (error) {
            console.error("Participant update error:", error);
            return null;
        }
    }

    // 1. Join Meeting Room (Hydrates persistent chat + whiteboard state!)
    socket.on("join-meeting-room", async (meetingCode, callback) => {
        try {
            if (typeof meetingCode !== "string" || typeof callback !== "function") {
                return;
            }

            const code = meetingCode.trim().toUpperCase();
            if (!code) {
                return callback({ success: false, message: "Meeting code is required" });
            }

            if (socket.user.role === "guest" && socket.user.meetingCode !== code) {
                return callback({
                    success: false,
                    message: "This guest link is not valid for this meeting"
                });
            }

            const meeting = await getActiveMeeting(code);
            if (!meeting) {
                return callback({
                    success: false,
                    message: "Meeting not found or already ended"
                });
            }

            const isGuest = socket.user.role === "guest";
            const isHost = !isGuest && String(meeting.host_id) === String(socket.user.id);

            if (isGuest) {
                const guestResult = await pool.query(
                    `UPDATE meeting_participants
                     SET joined_at = CURRENT_TIMESTAMP, left_at = NULL
                     WHERE meeting_id = $1 AND guest_id = $2 AND user_id IS NULL
                     RETURNING id`,
                    [meeting.id, socket.user.guestId]
                );

                if (guestResult.rows.length === 0) {
                    return callback({
                        success: false,
                        message: "Guest access not found for this meeting"
                    });
                }
            } else if (isHost) {
                await pool.query(
                    `INSERT INTO meeting_participants (meeting_id, user_id, joined_at, left_at)
                     VALUES ($1, $2, CURRENT_TIMESTAMP, NULL)
                     ON CONFLICT (meeting_id, user_id)
                     DO UPDATE SET joined_at = CURRENT_TIMESTAMP, left_at = NULL`,
                    [meeting.id, socket.user.id]
                );
            } else {
                if (meeting.is_locked) {
                    return callback({
                        success: false,
                        message: "This meeting room is currently locked by the host"
                    });
                }

                const participantResult = await pool.query(
                    `UPDATE meeting_participants
                     SET joined_at = CURRENT_TIMESTAMP, left_at = NULL
                     WHERE meeting_id = $1 AND user_id = $2
                     RETURNING id`,
                    [meeting.id, socket.user.id]
                );

                if (participantResult.rows.length === 0) {
                    return callback({
                        success: false,
                        message: "You are not a participant of this meeting"
                    });
                }
            }

            const room = meeting.meeting_code;
            await socket.join(room);
            socket.data.meetingRooms.add(room);

            // Load persistent chat & whiteboard history
            const [chatRes, strokesRes] = await Promise.all([
                pool.query(
                    `SELECT id,
                            user_id AS "userId",
                            guest_id AS "guestId",
                            sender_name AS name,
                            is_guest AS "isGuest",
                            message,
                            sent_at AS "sentAt"
                     FROM meeting_messages
                     WHERE meeting_id = $1
                     ORDER BY id ASC
                     LIMIT 200`,
                    [meeting.id]
                ),
                pool.query(
                    `SELECT x0, y0, x1, y1, color, line_width AS "lineWidth"
                     FROM whiteboard_strokes
                     WHERE meeting_id = $1
                     ORDER BY id ASC
                     LIMIT 5000`,
                    [meeting.id]
                )
            ]);

            await updateParticipants(room, meeting.host_id);

            socket.to(room).emit("participant-joined", {
                userId: socket.user.id || null,
                guestId: socket.user.guestId || null,
                participantId: isGuest ? `guest:${socket.user.guestId}` : `user:${socket.user.id}`,
                name: socket.user.name || "Participant"
            });

            callback({
                success: true,
                message: "Meeting room joined successfully",
                meetingCode: room,
                title: meeting.title,
                isHost,
                isLocked: Boolean(meeting.is_locked),
                chatHistory: chatRes.rows,
                whiteboardStrokes: strokesRes.rows
            });
        } catch (error) {
            console.error("Join room error:", error);
            callback?.({ success: false, message: "Unable to join meeting room" });
        }
    });

    // 2. Participant Mic, Camera, Screen & Hand Status
    socket.on("participant-status", async (data, callback) => {
        try {
            if (!data || typeof data.meetingCode !== "string") {
                return callback?.({ success: false, message: "Invalid participant status" });
            }

            const room = data.meetingCode.trim().toUpperCase();
            if (socket.user.role === "guest" && socket.user.meetingCode !== room) {
                return callback?.({ success: false, message: "Invalid meeting access" });
            }
            if (!room || !socket.rooms.has(room)) {
                return callback?.({ success: false, message: "Join the meeting room first" });
            }

            const prev = socket.data.meetingStatuses[room] || {};
            socket.data.meetingStatuses[room] = {
                micEnabled: data.micEnabled === true,
                cameraEnabled: data.cameraEnabled === true,
                sharingScreen: data.sharingScreen === true,
                handRaised: typeof data.handRaised === "boolean" ? data.handRaised : Boolean(prev.handRaised)
            };

            const participants = await updateParticipants(room);
            callback?.({ success: true, participants });
        } catch (error) {
            console.error("Participant status error:", error);
            callback?.({ success: false, message: "Unable to update status" });
        }
    });

    // 3. Emoji Reactions
    socket.on("send-reaction", (data, callback) => {
        try {
            const room = String(data?.meetingCode || "").trim().toUpperCase();
            const emoji = String(data?.emoji || "").trim();
            if (!room || !socket.rooms.has(room) || !ALLOWED_REACTIONS.has(emoji)) {
                return callback?.({ success: false, message: "Invalid reaction" });
            }

            io.to(room).emit("receive-reaction", {
                emoji,
                senderName: socket.user.name || "Participant",
                sentAt: Date.now()
            });
            callback?.({ success: true });
        } catch (_) {
            callback?.({ success: false });
        }
    });

    // 4. Persistent Real-Time Chat
    socket.on("send-message", async (data, callback) => {
        try {
            const meetingCode = String(data?.meetingCode || "").trim().toUpperCase();
            const message = String(data?.message || "").trim();

            if (!meetingCode || !message) {
                return callback?.({
                    success: false,
                    message: "Meeting code and message are required"
                });
            }

            if (message.length > 1000) {
                return callback?.({
                    success: false,
                    message: "Message is too long (max 1000 characters)"
                });
            }

            const isGuest = socket.user.role === "guest";
            if (isGuest && socket.user.meetingCode !== meetingCode) {
                return callback?.({ success: false, message: "Unauthorized room chat" });
            }
            if (!socket.rooms.has(meetingCode)) {
                return callback?.({ success: false, message: "Join the meeting room first" });
            }

            const meeting = await getActiveMeeting(meetingCode);
            if (!meeting) {
                return callback?.({ success: false, message: "Meeting is no longer active" });
            }

            const senderName = socket.user.name || "Participant";

            const saved = await pool.query(
                `INSERT INTO meeting_messages
                    (meeting_id, user_id, guest_id, sender_name, is_guest, message)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING id, sent_at`,
                [
                    meeting.id,
                    isGuest ? null : socket.user.id,
                    isGuest ? socket.user.guestId : null,
                    senderName,
                    isGuest,
                    message
                ]
            );

            const chatMessage = {
                id: saved.rows[0].id,
                userId: socket.user.id || null,
                guestId: socket.user.guestId || null,
                participantId: isGuest ? `guest:${socket.user.guestId}` : `user:${socket.user.id}`,
                name: senderName,
                isGuest,
                message,
                meetingCode,
                sentAt: saved.rows[0].sent_at
            };

            io.to(meetingCode).emit("receive-message", chatMessage);
            callback?.({ success: true, message: "Message sent" });
        } catch (error) {
            console.error("Chat error:", error);
            callback?.({ success: false, message: "Unable to send message" });
        }
    });

    // 5. Persistent Collaborative Whiteboard: Draw & Clear
    socket.on("whiteboard-draw", async (data, callback) => {
        try {
            if (
                !data ||
                typeof data.meetingCode !== "string" ||
                typeof data.x0 !== "number" ||
                typeof data.y0 !== "number" ||
                typeof data.x1 !== "number" ||
                typeof data.y1 !== "number" ||
                typeof data.color !== "string" ||
                typeof data.lineWidth !== "number"
            ) {
                return callback?.({ success: false, message: "Invalid drawing data" });
            }

            const room = data.meetingCode.trim().toUpperCase();
            if (socket.user.role === "guest" && socket.user.meetingCode !== room) {
                return callback?.({ success: false, message: "Unauthorized whiteboard access" });
            }
            if (!room || !socket.rooms.has(room)) {
                return callback?.({ success: false, message: "Join the meeting room first" });
            }

            socket.to(room).emit("whiteboard-draw", {
                x0: data.x0,
                y0: data.y0,
                x1: data.x1,
                y1: data.y1,
                color: data.color,
                lineWidth: data.lineWidth
            });

            // Persist stroke asynchronously
            const meeting = await getActiveMeeting(room);
            if (meeting) {
                await pool.query(
                    `INSERT INTO whiteboard_strokes (meeting_id, x0, y0, x1, y1, color, line_width)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [meeting.id, data.x0, data.y0, data.x1, data.y1, data.color.slice(0, 32), data.lineWidth]
                );
            }

            callback?.({ success: true });
        } catch (error) {
            console.error("Whiteboard draw error:", error);
            callback?.({ success: false, message: "Unable to save drawing" });
        }
    });

    socket.on("whiteboard-clear", async (meetingCode, callback) => {
        try {
            if (typeof meetingCode !== "string") {
                return callback?.({ success: false, message: "Invalid meeting code" });
            }

            const room = meetingCode.trim().toUpperCase();
            if (!room || !socket.rooms.has(room)) {
                return callback?.({ success: false, message: "Join the meeting room first" });
            }

            const meeting = await getActiveMeeting(room);
            if (meeting) {
                await pool.query(`DELETE FROM whiteboard_strokes WHERE meeting_id = $1`, [meeting.id]);
            }

            io.to(room).emit("whiteboard-clear", {
                clearedBy: socket.user.name || "Participant"
            });

            callback?.({ success: true });
        } catch (error) {
            console.error("Whiteboard clear error:", error);
            callback?.({ success: false, message: "Unable to clear whiteboard" });
        }
    });

    // 6. Host Moderation: Lock / Unlock Room
    socket.on("toggle-room-lock", async (meetingCode, callback) => {
        try {
            const code = String(meetingCode || "").trim().toUpperCase();
            if (!code || socket.user.role === "guest" || !socket.user.id) {
                return callback?.({ success: false, message: "Only the host can lock or unlock this room" });
            }

            const meeting = await getActiveMeeting(code);
            if (!meeting || String(meeting.host_id) !== String(socket.user.id)) {
                return callback?.({ success: false, message: "Only the host can lock or unlock this room" });
            }

            const nextLocked = !meeting.is_locked;
            await pool.query(
                `UPDATE meetings SET is_locked = $1 WHERE id = $2`,
                [nextLocked, meeting.id]
            );

            io.to(code).emit("room-lock-changed", {
                isLocked: nextLocked,
                by: socket.user.name || "Host"
            });

            callback?.({ success: true, isLocked: nextLocked });
        } catch (error) {
            console.error("Toggle lock error:", error);
            callback?.({ success: false, message: "Unable to update room lock" });
        }
    });

    // 7. Host Moderation: Mute Participant
    socket.on("host-mute-participant", async (data, callback) => {
        try {
            const code = String(data?.meetingCode || "").trim().toUpperCase();
            const targetParticipantId = String(data?.targetParticipantId || "");
            if (!code || !targetParticipantId || socket.user.role === "guest") {
                return callback?.({ success: false, message: "Unauthorized action" });
            }

            const meeting = await getActiveMeeting(code);
            if (!meeting || String(meeting.host_id) !== String(socket.user.id)) {
                return callback?.({ success: false, message: "Only the host can mute participants" });
            }

            const roomSockets = await io.in(code).fetchSockets();
            for (const targetSocket of roomSockets) {
                const pid = targetSocket.user?.role === "guest"
                    ? `guest:${targetSocket.user.guestId}`
                    : `user:${targetSocket.user?.id}`;

                if (pid === targetParticipantId) {
                    if (targetSocket.data.meetingStatuses?.[code]) {
                        targetSocket.data.meetingStatuses[code].micEnabled = false;
                    }
                    targetSocket.emit("muted-by-host", {
                        message: "The host muted your microphone."
                    });
                }
            }

            await updateParticipants(code, meeting.host_id);
            callback?.({ success: true });
        } catch (error) {
            console.error("Host mute error:", error);
            callback?.({ success: false, message: "Unable to mute participant" });
        }
    });

    // 8. Host Moderation: Remove / Kick Participant
    socket.on("host-kick-participant", async (data, callback) => {
        try {
            const code = String(data?.meetingCode || "").trim().toUpperCase();
            const targetParticipantId = String(data?.targetParticipantId || "");
            if (!code || !targetParticipantId || socket.user.role === "guest") {
                return callback?.({ success: false, message: "Unauthorized action" });
            }

            const meeting = await getActiveMeeting(code);
            if (!meeting || String(meeting.host_id) !== String(socket.user.id)) {
                return callback?.({ success: false, message: "Only the host can remove participants" });
            }

            if (targetParticipantId === `user:${socket.user.id}`) {
                return callback?.({ success: false, message: "Host cannot remove themselves" });
            }

            if (targetParticipantId.startsWith("guest:")) {
                const guestId = targetParticipantId.slice(6);
                await pool.query(
                    `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP
                     WHERE meeting_id = $1 AND guest_id = $2`,
                    [meeting.id, guestId]
                );
            } else if (targetParticipantId.startsWith("user:")) {
                const userId = Number(targetParticipantId.slice(5));
                await pool.query(
                    `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP
                     WHERE meeting_id = $1 AND user_id = $2`,
                    [meeting.id, userId]
                );
            }

            const roomSockets = await io.in(code).fetchSockets();
            for (const targetSocket of roomSockets) {
                const pid = targetSocket.user?.role === "guest"
                    ? `guest:${targetSocket.user.guestId}`
                    : `user:${targetSocket.user?.id}`;

                if (pid === targetParticipantId) {
                    targetSocket.data.meetingRooms?.delete(code);
                    delete targetSocket.data.meetingStatuses?.[code];
                    targetSocket.emit("kicked-from-meeting", {
                        message: "You were removed from the meeting by the host."
                    });
                    targetSocket.leave(code);
                }
            }

            await updateParticipants(code, meeting.host_id);
            callback?.({ success: true });
        } catch (error) {
            console.error("Host kick error:", error);
            callback?.({ success: false, message: "Unable to remove participant" });
        }
    });

    // 9. Leave Meeting Room
    socket.on("leave-meeting-room", async (meetingCode, callback) => {
        try {
            if (typeof meetingCode !== "string" || typeof callback !== "function") {
                return;
            }

            const room = meetingCode.trim().toUpperCase();
            if (!room || !socket.rooms.has(room)) {
                return callback({ success: false, message: "You are not in this meeting room" });
            }

            const meeting = await getActiveMeeting(room);
            const isGuest = socket.user.role === "guest";

            if (meeting) {
                if (isGuest) {
                    await pool.query(
                        `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP
                         WHERE meeting_id = $1 AND guest_id = $2 AND left_at IS NULL`,
                        [meeting.id, socket.user.guestId]
                    );
                } else {
                    await pool.query(
                        `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP
                         WHERE meeting_id = $1 AND user_id = $2 AND left_at IS NULL`,
                        [meeting.id, socket.user.id]
                    );
                }
            }

            await socket.leave(room);
            socket.data.meetingRooms.delete(room);
            delete socket.data.meetingStatuses[room];

            await updateParticipants(room, meeting?.host_id ?? null);

            io.to(room).emit("participant-left", {
                userId: socket.user.id || null,
                guestId: socket.user.guestId || null,
                participantId: isGuest ? `guest:${socket.user.guestId}` : `user:${socket.user.id}`
            });

            callback({
                success: true,
                message: "Meeting room left successfully",
                meetingCode: room
            });
        } catch (error) {
            console.error("Leave meeting error:", error);
            callback?.({ success: false, message: "Unable to leave meeting" });
        }
    });

    // 10. Host Ends Meeting for Everyone
    socket.on("end-meeting", async (meetingCode, callback) => {
        try {
            if (typeof meetingCode !== "string" || typeof callback !== "function") {
                return;
            }

            const code = meetingCode.trim().toUpperCase();
            if (!code || socket.user.role === "guest" || !socket.user.id) {
                return callback({ success: false, message: "Only the host can end this meeting" });
            }

            const meeting = await getActiveMeeting(code);
            if (!meeting) {
                return callback({ success: false, message: "Meeting not found or already ended" });
            }

            if (String(meeting.host_id) !== String(socket.user.id)) {
                return callback({ success: false, message: "Only the host can end this meeting" });
            }

            await pool.query(
                `UPDATE meetings SET status = 'ended', ended_at = CURRENT_TIMESTAMP WHERE id = $1`,
                [meeting.id]
            );
            await pool.query(
                `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP
                 WHERE meeting_id = $1 AND left_at IS NULL`,
                [meeting.id]
            );
            await pool.query(`DELETE FROM meeting_files WHERE meeting_id = $1`, [meeting.id]);
            cleanupMeetingUploads(code);

            io.to(code).emit("meeting-ended", {
                message: "The host has ended the meeting"
            });

            const roomSockets = await io.in(code).fetchSockets();
            for (const roomSocket of roomSockets) {
                roomSocket.data.meetingRooms?.delete(code);
                delete roomSocket.data.meetingStatuses?.[code];
            }
            await io.in(code).socketsLeave(code);

            callback({ success: true, message: "Meeting ended successfully" });
        } catch (error) {
            console.error("End meeting error:", error);
            callback?.({ success: false, message: "Unable to end meeting" });
        }
    });

    // 11. Disconnect Cleanup
    socket.on("disconnect", async () => {
        const isGuest = socket.user.role === "guest";
        const participantId = isGuest
            ? `guest:${socket.user.guestId}`
            : `user:${socket.user.id}`;

        const rooms = [...socket.data.meetingRooms];
        for (const room of rooms) {
            delete socket.data.meetingStatuses[room];
            await updateParticipants(room);
            io.to(room).emit("participant-left", {
                userId: socket.user.id || null,
                guestId: socket.user.guestId || null,
                participantId
            });
        }
    });
});

// Initialize DB schema & Start Server
pool.ready()
    .then(() => {
        server.listen(PORT, "0.0.0.0", () => {
            console.log(`MeetSphere server running on port ${PORT} [${pool.getEngineMode()}]`);
            console.log(`Local URL:   http://localhost:${PORT}`);
            console.log(`Network URL: http://${getLocalNetworkIp()}:${PORT}`);
        });
    })
    .catch((err) => {
        console.error("Fatal database startup error:", err);
        process.exit(1);
    });
