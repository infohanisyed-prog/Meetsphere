const express = require("express");
const router = express.Router();
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");

const pool = require("../config/db");
const authMiddleware = require("../middleware/authMiddleware");

const uploadRoot = path.join(__dirname, "../../uploads/meetings");

const allowedExtensions = [
    ".pdf", ".txt",
    ".doc", ".docx",
    ".xls", ".xlsx",
    ".ppt", ".pptx",
    ".csv",
    ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".mp4", ".mp3", ".wav",
    ".zip"
];

// Verify active meeting participant & attach uploader details
const requireMeetingParticipant = async (req, res, next) => {
    try {
        const meetingCode = String(req.params.meetingCode || "")
            .trim()
            .toUpperCase();

        if (!meetingCode) {
            return res.status(400).json({
                success: false,
                message: "Meeting code is required."
            });
        }

        const isGuest = req.user.role === "guest";

        if (isGuest && req.user.meetingCode !== meetingCode) {
            return res.status(403).json({
                success: false,
                message: "You do not have access to this meeting."
            });
        }

        let result;
        if (isGuest) {
            result = await pool.query(
                `SELECT m.id, m.meeting_code, m.host_id, mp.guest_name AS participant_name
                 FROM meetings m
                 INNER JOIN meeting_participants mp ON m.id = mp.meeting_id
                 WHERE m.meeting_code = $1
                   AND m.status = 'active'
                   AND mp.guest_id = $2
                   AND mp.user_id IS NULL
                   AND mp.left_at IS NULL`,
                [meetingCode, req.user.guestId]
            );
        } else {
            result = await pool.query(
                `SELECT m.id, m.meeting_code, m.host_id, u.name AS participant_name
                 FROM meetings m
                 INNER JOIN meeting_participants mp ON m.id = mp.meeting_id
                 INNER JOIN users u ON u.id = mp.user_id
                 WHERE m.meeting_code = $1
                   AND m.status = 'active'
                   AND mp.user_id = $2
                   AND mp.left_at IS NULL`,
                [meetingCode, req.user.id]
            );
        }

        if (result.rows.length === 0) {
            return res.status(403).json({
                success: false,
                message: "You are not an active participant of this meeting."
            });
        }

        req.meeting = result.rows[0];
        req.meetingCode = meetingCode;
        req.participantName = result.rows[0].participant_name || req.user.name || "Participant";

        next();
    } catch (error) {
        console.error("Meeting participant verification error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to verify meeting participation."
        });
    }
};

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const meetingFolder = path.join(uploadRoot, req.meetingCode);
        fs.mkdir(meetingFolder, { recursive: true }, (error) => {
            cb(error, meetingFolder);
        });
    },
    filename: (req, file, cb) => {
        const originalName = path
            .basename(file.originalname.replace(/\\/g, "/"))
            .replace(/[^a-zA-Z0-9._-]/g, "_")
            .slice(-100);
        const uniqueName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}-${originalName}`;
        cb(null, uniqueName);
    }
});

const upload = multer({
    storage,
    limits: { fileSize: 25 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const extension = path.extname(file.originalname).toLowerCase();
        if (!allowedExtensions.includes(extension)) {
            return cb(new Error("This file type is not allowed."));
        }
        cb(null, true);
    }
});

const handleUpload = (req, res, next) => {
    upload.single("file")(req, res, (error) => {
        if (error) {
            const statusCode =
                error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE"
                    ? 413
                    : 400;
            return res.status(statusCode).json({
                success: false,
                message: error.message || "File upload failed."
            });
        }
        next();
    });
};

const getOriginalName = (storedName) => storedName.replace(/^\d+-[a-f0-9]{16}-/, "");
const isValidStoredName = (name) => /^\d+-[a-f0-9]{16}-[a-zA-Z0-9._-]+$/.test(name);

// 1. Upload File (Saves metadata in DB + Broadcasts real-time Socket.IO update!)
router.post(
    "/:meetingCode/upload",
    authMiddleware,
    requireMeetingParticipant,
    handleUpload,
    async (req, res) => {
        try {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: "Please select a file."
                });
            }

            const isGuest = req.user.role === "guest";
            const cleanOriginal = path.basename(req.file.originalname.replace(/\\/g, "/")).slice(0, 250);

            await pool.query(
                `INSERT INTO meeting_files
                    (meeting_id, stored_name, original_name, file_size, uploaded_by_user_id, uploaded_by_guest_id, uploaded_by_name)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [
                    req.meeting.id,
                    req.file.filename,
                    cleanOriginal,
                    req.file.size,
                    isGuest ? null : req.user.id,
                    isGuest ? req.user.guestId : null,
                    req.participantName
                ]
            );

            const filePayload = {
                originalName: cleanOriginal,
                storedName: req.file.filename,
                size: req.file.size,
                uploadedBy: req.participantName,
                uploadedAt: new Date().toISOString()
            };

            const io = req.app.get("io");
            if (io) {
                io.to(req.meetingCode).emit("files-updated", {
                    meetingCode: req.meetingCode,
                    action: "uploaded",
                    file: filePayload
                });
            }

            return res.status(201).json({
                success: true,
                message: "File uploaded successfully.",
                file: filePayload
            });
        } catch (error) {
            console.error("File upload error:", error);
            return res.status(500).json({
                success: false,
                message: "Unable to upload file."
            });
        }
    }
);

// 2. Get Shared Files (Combines DB metadata with disk verification)
router.get(
    "/:meetingCode",
    authMiddleware,
    requireMeetingParticipant,
    async (req, res) => {
        try {
            const meetingFolder = path.join(uploadRoot, req.meetingCode);
            if (!fs.existsSync(meetingFolder)) {
                return res.status(200).json({ success: true, files: [] });
            }

            const dbResult = await pool.query(
                `SELECT stored_name, original_name, file_size, uploaded_by_user_id, uploaded_by_guest_id, uploaded_by_name, uploaded_at
                 FROM meeting_files
                 WHERE meeting_id = $1`,
                [req.meeting.id]
            );
            const metaMap = new Map(dbResult.rows.map((r) => [r.stored_name, r]));

            const entries = await fs.promises.readdir(meetingFolder, { withFileTypes: true });
            const isHost = !req.user.guestId && String(req.meeting.host_id) === String(req.user.id);

            const files = await Promise.all(
                entries
                    .filter((entry) => entry.isFile() && isValidStoredName(entry.name))
                    .map(async (entry) => {
                        const filePath = path.join(meetingFolder, entry.name);
                        const stats = await fs.promises.stat(filePath);
                        const meta = metaMap.get(entry.name);

                        const isUploader = meta && (
                            (req.user.id && String(meta.uploaded_by_user_id) === String(req.user.id)) ||
                            (req.user.guestId && meta.uploaded_by_guest_id === req.user.guestId)
                        );

                        return {
                            originalName: meta?.original_name || getOriginalName(entry.name),
                            storedName: entry.name,
                            size: Number(meta?.file_size || stats.size),
                            uploadedBy: meta?.uploaded_by_name || "Participant",
                            uploadedAt: meta?.uploaded_at || stats.mtime,
                            canDelete: Boolean(isHost || isUploader)
                        };
                    })
            );

            files.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));

            return res.status(200).json({
                success: true,
                files
            });
        } catch (error) {
            console.error("File listing error:", error);
            return res.status(500).json({
                success: false,
                message: "Unable to retrieve shared files."
            });
        }
    }
);

// 3. Delete Shared File (Host or Original Uploader)
router.delete(
    "/:meetingCode/:storedName",
    authMiddleware,
    requireMeetingParticipant,
    async (req, res) => {
        try {
            const storedName = req.params.storedName;
            if (!isValidStoredName(storedName)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid file name."
                });
            }

            const metaResult = await pool.query(
                `SELECT uploaded_by_user_id, uploaded_by_guest_id
                 FROM meeting_files
                 WHERE meeting_id = $1 AND stored_name = $2`,
                [req.meeting.id, storedName]
            );

            const isHost = !req.user.guestId && String(req.meeting.host_id) === String(req.user.id);
            const meta = metaResult.rows[0];
            const isUploader = meta && (
                (req.user.id && String(meta.uploaded_by_user_id) === String(req.user.id)) ||
                (req.user.guestId && meta.uploaded_by_guest_id === req.user.guestId)
            );

            if (!isHost && !isUploader) {
                return res.status(403).json({
                    success: false,
                    message: "Only the host or uploader can delete this file."
                });
            }

            const filePath = path.join(uploadRoot, req.meetingCode, storedName);
            await fs.promises.rm(filePath, { force: true });
            await pool.query(
                `DELETE FROM meeting_files WHERE meeting_id = $1 AND stored_name = $2`,
                [req.meeting.id, storedName]
            );

            const io = req.app.get("io");
            if (io) {
                io.to(req.meetingCode).emit("files-updated", {
                    meetingCode: req.meetingCode,
                    action: "deleted",
                    storedName
                });
            }

            return res.status(200).json({
                success: true,
                message: "File deleted."
            });
        } catch (error) {
            console.error("File delete error:", error);
            return res.status(500).json({
                success: false,
                message: "Unable to delete file."
            });
        }
    }
);

// 4. Download File
router.get(
    "/:meetingCode/:storedName/download",
    authMiddleware,
    requireMeetingParticipant,
    (req, res) => {
        const storedName = req.params.storedName;
        if (!isValidStoredName(storedName)) {
            return res.status(400).json({
                success: false,
                message: "Invalid file name."
            });
        }

        const filePath = path.join(uploadRoot, req.meetingCode, storedName);
        if (!fs.existsSync(filePath)) {
            return res.status(404).json({
                success: false,
                message: "File not found."
            });
        }

        const originalName = getOriginalName(storedName);
        res.download(filePath, originalName, (error) => {
            if (error && !res.headersSent) {
                res.status(500).json({
                    success: false,
                    message: "Unable to download file."
                });
            }
        });
    }
);

module.exports = router;
