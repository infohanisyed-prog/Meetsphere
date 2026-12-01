const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { AccessToken } = require("livekit-server-sdk");
const pool = require("../config/db");

const uploadRoot = path.join(__dirname, "../../uploads/meetings");

const generateMeetingCode = () => {
    return crypto.randomBytes(5).toString("hex").toUpperCase();
};

function cleanupMeetingUploads(meetingCode) {
    if (!meetingCode) return;
    const folder = path.join(uploadRoot, meetingCode);
    fs.rm(folder, { recursive: true, force: true }, () => {});
}

// Create Meeting (Registered User)
const createMeeting = async (req, res) => {
    try {
        const { title } = req.body;

        if (!title || typeof title !== "string" || !title.trim()) {
            return res.status(400).json({
                success: false,
                message: "Meeting title is required"
            });
        }

        const meetingCode = generateMeetingCode();

        const result = await pool.query(
            `INSERT INTO meetings (meeting_code, title, host_id)
             VALUES ($1, $2, $3)
             RETURNING id, meeting_code, title, host_id, status, is_locked, created_at`,
            [meetingCode, title.trim(), req.user.id]
        );

        const meeting = result.rows[0];

        await pool.query(
            `INSERT INTO meeting_participants (meeting_id, user_id, joined_at, left_at)
             VALUES ($1, $2, CURRENT_TIMESTAMP, NULL)
             ON CONFLICT (meeting_id, user_id)
             DO UPDATE SET joined_at = CURRENT_TIMESTAMP, left_at = NULL`,
            [meeting.id, req.user.id]
        );

        return res.status(201).json({
            success: true,
            message: "Meeting created successfully",
            meeting: {
                ...meeting,
                isHost: true
            }
        });
    } catch (error) {
        console.error("Meeting creation error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to create meeting"
        });
    }
};

// Public Pre-Join Room Info Lookup
const getMeetingInfo = async (req, res) => {
    try {
        const code = String(req.params.meetingCode || "").trim().toUpperCase();
        if (!code) {
            return res.status(400).json({
                success: false,
                message: "Meeting code is required"
            });
        }

        const result = await pool.query(
            `SELECT m.id,
                    m.meeting_code,
                    m.title,
                    m.host_id,
                    m.status,
                    m.is_locked,
                    m.created_at,
                    u.name AS host_name,
                    (SELECT COUNT(*)::int
                     FROM meeting_participants mp
                     WHERE mp.meeting_id = m.id AND mp.left_at IS NULL) AS active_participants
             FROM meetings m
             INNER JOIN users u ON u.id = m.host_id
             WHERE m.meeting_code = $1`,
            [code]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No meeting found with that code"
            });
        }

        return res.status(200).json({
            success: true,
            meeting: result.rows[0]
        });
    } catch (error) {
        console.error("Get meeting info error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to fetch meeting details"
        });
    }
};

// List User's Hosted & Joined Meetings (Database-Backed Dashboard)
const getMyMeetings = async (req, res) => {
    try {
        const userId = req.user.id;

        const result = await pool.query(
            `SELECT DISTINCT ON (m.id)
                    m.id,
                    m.meeting_code,
                    m.title,
                    m.host_id,
                    m.status,
                    m.is_locked,
                    m.created_at,
                    m.ended_at,
                    u.name AS host_name,
                    (m.host_id = $1) AS is_host,
                    COALESCE(mp.joined_at, m.created_at) AS last_activity,
                    (SELECT COUNT(*)::int
                     FROM meeting_participants p2
                     WHERE p2.meeting_id = m.id AND p2.left_at IS NULL) AS active_participants,
                    (SELECT COUNT(*)::int
                     FROM meeting_participants p3
                     WHERE p3.meeting_id = m.id) AS total_participants
             FROM meetings m
             INNER JOIN users u ON u.id = m.host_id
             LEFT JOIN meeting_participants mp
               ON mp.meeting_id = m.id AND mp.user_id = $1
             WHERE m.host_id = $1 OR mp.user_id = $1
             ORDER BY m.id, last_activity DESC`,
            [userId]
        );

        const meetings = result.rows.sort(
            (a, b) => new Date(b.last_activity) - new Date(a.last_activity)
        );

        return res.status(200).json({
            success: true,
            meetings: meetings.slice(0, 20)
        });
    } catch (error) {
        console.error("Get my meetings error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to load meetings"
        });
    }
};

// Registered User Join Meeting
const joinMeeting = async (req, res) => {
    try {
        const { meetingCode } = req.body;
        const userId = req.user.id;

        if (!meetingCode || typeof meetingCode !== "string" || !meetingCode.trim()) {
            return res.status(400).json({
                success: false,
                message: "Meeting code is required"
            });
        }

        const code = meetingCode.trim().toUpperCase();

        const meetingResult = await pool.query(
            `SELECT m.id, m.meeting_code, m.title, m.host_id, m.status, m.is_locked, u.name AS host_name
             FROM meetings m
             INNER JOIN users u ON u.id = m.host_id
             WHERE m.meeting_code = $1`,
            [code]
        );

        if (meetingResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Meeting not found"
            });
        }

        const meeting = meetingResult.rows[0];
        const isHost = String(meeting.host_id) === String(userId);

        if (meeting.status !== "active") {
            return res.status(400).json({
                success: false,
                message: "This meeting has already ended"
            });
        }

        if (meeting.is_locked && !isHost) {
            return res.status(403).json({
                success: false,
                message: "This meeting room is currently locked by the host"
            });
        }

        const result = await pool.query(
            `INSERT INTO meeting_participants (meeting_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (meeting_id, user_id)
             DO UPDATE SET joined_at = CURRENT_TIMESTAMP, left_at = NULL
             RETURNING id, meeting_id, user_id, joined_at`,
            [meeting.id, userId]
        );

        return res.status(200).json({
            success: true,
            message: "Joined meeting successfully",
            isHost,
            meeting,
            participant: result.rows[0]
        });
    } catch (error) {
        console.error("Join meeting error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to join meeting"
        });
    }
};

// Guest Join Meeting
const guestJoinMeeting = async (req, res) => {
    try {
        const { meetingCode, displayName } = req.body;

        if (
            typeof meetingCode !== "string" ||
            !meetingCode.trim() ||
            typeof displayName !== "string" ||
            !displayName.trim()
        ) {
            return res.status(400).json({
                success: false,
                message: "Meeting code and display name are required"
            });
        }

        const code = meetingCode.trim().toUpperCase();
        const name = displayName.trim();

        if (name.length > 50) {
            return res.status(400).json({
                success: false,
                message: "Display name cannot exceed 50 characters"
            });
        }

        const meetingResult = await pool.query(
            `SELECT m.id, m.meeting_code, m.title, m.status, m.is_locked, u.name AS host_name
             FROM meetings m
             INNER JOIN users u ON u.id = m.host_id
             WHERE m.meeting_code = $1`,
            [code]
        );

        if (
            meetingResult.rows.length === 0 ||
            meetingResult.rows[0].status !== "active"
        ) {
            return res.status(404).json({
                success: false,
                message: "Meeting not found or is no longer active"
            });
        }

        const meeting = meetingResult.rows[0];

        if (meeting.is_locked) {
            return res.status(403).json({
                success: false,
                message: "This meeting room is currently locked by the host"
            });
        }

        if (!process.env.JWT_SECRET) {
            throw new Error("JWT_SECRET is not configured");
        }

        const guestId = crypto.randomUUID();

        const participantResult = await pool.query(
            `INSERT INTO meeting_participants
                (meeting_id, user_id, guest_id, guest_name, joined_at, left_at)
             VALUES ($1, NULL, $2, $3, CURRENT_TIMESTAMP, NULL)
             RETURNING id, meeting_id, guest_id, guest_name, joined_at`,
            [meeting.id, guestId, name]
        );

        const token = jwt.sign(
            {
                guestId,
                name,
                role: "guest",
                meetingCode: code
            },
            process.env.JWT_SECRET,
            { expiresIn: "8h" }
        );

        return res.status(200).json({
            success: true,
            message: "Joined meeting as guest successfully",
            token,
            isHost: false,
            meeting,
            participant: participantResult.rows[0]
        });
    } catch (error) {
        console.error("Guest join error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to join meeting as guest"
        });
    }
};

// Host End Meeting via REST (from Dashboard or Studio)
const endMeetingByHost = async (req, res) => {
    try {
        const code = String(req.params.meetingCode || "").trim().toUpperCase();
        const result = await pool.query(
            `SELECT id, host_id, status FROM meetings WHERE meeting_code = $1`,
            [code]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Meeting not found"
            });
        }

        const meeting = result.rows[0];
        if (String(meeting.host_id) !== String(req.user.id)) {
            return res.status(403).json({
                success: false,
                message: "Only the host can end this meeting"
            });
        }

        await pool.query(
            `UPDATE meetings SET status = 'ended', ended_at = CURRENT_TIMESTAMP WHERE id = $1`,
            [meeting.id]
        );
        await pool.query(
            `UPDATE meeting_participants SET left_at = CURRENT_TIMESTAMP WHERE meeting_id = $1 AND left_at IS NULL`,
            [meeting.id]
        );
        await pool.query(`DELETE FROM meeting_files WHERE meeting_id = $1`, [meeting.id]);
        cleanupMeetingUploads(code);

        const io = req.app.get("io");
        if (io) {
            io.to(code).emit("meeting-ended", {
                message: "The host has ended the meeting"
            });
            await io.in(code).socketsLeave(code);
        }

        return res.status(200).json({
            success: true,
            message: "Meeting ended successfully"
        });
    } catch (error) {
        console.error("End meeting REST error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to end meeting"
        });
    }
};

// Leave Meeting
const leaveMeeting = async (req, res) => {
    try {
        const { meetingCode } = req.body;

        if (!meetingCode || typeof meetingCode !== "string" || !meetingCode.trim()) {
            return res.status(400).json({
                success: false,
                message: "Meeting code is required"
            });
        }

        const code = meetingCode.trim().toUpperCase();
        let result;

        if (req.user.guestId) {
            result = await pool.query(
                `UPDATE meeting_participants
                 SET left_at = CURRENT_TIMESTAMP
                 WHERE guest_id = $1
                 AND meeting_id = (SELECT id FROM meetings WHERE meeting_code = $2)
                 AND left_at IS NULL
                 RETURNING id, meeting_id, guest_id, joined_at, left_at`,
                [req.user.guestId, code]
            );
        } else {
            result = await pool.query(
                `UPDATE meeting_participants
                 SET left_at = CURRENT_TIMESTAMP
                 WHERE user_id = $1
                 AND meeting_id = (SELECT id FROM meetings WHERE meeting_code = $2)
                 AND left_at IS NULL
                 RETURNING id, meeting_id, user_id, joined_at, left_at`,
                [req.user.id, code]
            );
        }

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Active meeting participation not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Left meeting successfully",
            participant: result.rows[0]
        });
    } catch (error) {
        console.error("Leave meeting error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to leave meeting"
        });
    }
};

// Generate LiveKit Access Token
const generateLiveKitToken = async (req, res) => {
    try {
        const { meetingCode } = req.body;

        if (typeof meetingCode !== "string" || !meetingCode.trim()) {
            return res.status(400).json({
                success: false,
                message: "Meeting code is required"
            });
        }

        const code = meetingCode.trim().toUpperCase();
        const apiKey = process.env.LIVEKIT_API_KEY;
        const apiSecret = process.env.LIVEKIT_API_SECRET;
        const livekitUrl = process.env.LIVEKIT_URL;

        if (!apiKey || !apiSecret || !livekitUrl) {
            return res.status(500).json({
                success: false,
                message: "LiveKit is not configured on the server"
            });
        }

        const meetingResult = await pool.query(
            `SELECT id, meeting_code, title, host_id, status
             FROM meetings
             WHERE meeting_code = $1`,
            [code]
        );

        if (
            meetingResult.rows.length === 0 ||
            meetingResult.rows[0].status !== "active"
        ) {
            return res.status(404).json({
                success: false,
                message: "Active meeting not found"
            });
        }

        const meeting = meetingResult.rows[0];
        let identity;
        let participantName;

        if (req.user.role === "guest" && req.user.guestId) {
            if (
                !req.user.meetingCode ||
                req.user.meetingCode.toUpperCase() !== code
            ) {
                return res.status(403).json({
                    success: false,
                    message: "Guest token is not valid for this meeting"
                });
            }

            const participantResult = await pool.query(
                `SELECT guest_id, guest_name
                 FROM meeting_participants
                 WHERE meeting_id = $1
                   AND guest_id = $2
                   AND left_at IS NULL`,
                [meeting.id, req.user.guestId]
            );

            if (participantResult.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: "Active guest participation not found"
                });
            }

            identity = `guest_${req.user.guestId}`;
            participantName = participantResult.rows[0].guest_name;
        } else if (req.user.id) {
            const isHost = String(meeting.host_id) === String(req.user.id);

            const participantResult = await pool.query(
                `SELECT mp.user_id, u.name
                 FROM users u
                 LEFT JOIN meeting_participants mp
                   ON mp.user_id = u.id
                  AND mp.meeting_id = $1
                  AND mp.left_at IS NULL
                 WHERE u.id = $2`,
                [meeting.id, req.user.id]
            );

            if (participantResult.rows.length === 0) {
                return res.status(403).json({
                    success: false,
                    message: "User account not found"
                });
            }

            if (!isHost && !participantResult.rows[0].user_id) {
                return res.status(403).json({
                    success: false,
                    message: "You are not an active participant of this meeting"
                });
            }

            identity = `user_${req.user.id}`;
            participantName = participantResult.rows[0].name || req.user.name || `User ${req.user.id}`;
        } else {
            return res.status(403).json({
                success: false,
                message: "Unauthorized meeting access"
            });
        }

        const accessToken = new AccessToken(apiKey, apiSecret, {
            identity,
            name: participantName,
            ttl: "4h"
        });

        accessToken.addGrant({
            roomJoin: true,
            room: `meetsphere_${code}`,
            canPublish: true,
            canSubscribe: true,
            canPublishData: true
        });

        const token = await accessToken.toJwt();

        return res.status(200).json({
            success: true,
            livekitUrl,
            token,
            roomName: `meetsphere_${code}`,
            identity
        });
    } catch (error) {
        console.error("LiveKit token generation error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to generate LiveKit access token"
        });
    }
};

module.exports = {
    createMeeting,
    getMeetingInfo,
    getMyMeetings,
    joinMeeting,
    guestJoinMeeting,
    endMeetingByHost,
    leaveMeeting,
    generateLiveKitToken,
    cleanupMeetingUploads
};
