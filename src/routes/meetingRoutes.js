const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const createRateLimiter = require("../middleware/rateLimiter");

const {
    createMeeting,
    getMeetingInfo,
    getMyMeetings,
    joinMeeting,
    leaveMeeting,
    guestJoinMeeting,
    endMeetingByHost,
    generateLiveKitToken
} = require("../controllers/meetingController");

const guestLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 25,
    message: "Too many guest join requests. Please wait a moment."
});

const requireRegisteredUser = (req, res, next) => {
    if (!req.user || !req.user.id || req.user.role === "guest") {
        return res.status(403).json({
            success: false,
            message: "A registered account is required."
        });
    }
    next();
};

// Public pre-join meeting lookup
router.get("/:meetingCode/info", getMeetingInfo);

// Registered user's meeting history & active rooms
router.get("/my-meetings", authMiddleware, requireRegisteredUser, getMyMeetings);

// Create & Join (Registered User)
router.post("/create", authMiddleware, requireRegisteredUser, createMeeting);
router.post("/join", authMiddleware, requireRegisteredUser, joinMeeting);

// End Meeting (Host)
router.post("/:meetingCode/end", authMiddleware, requireRegisteredUser, endMeetingByHost);

// Guest Join (Public, Rate Limited)
router.post("/guest-join", guestLimiter, guestJoinMeeting);

// Leave & LiveKit Token
router.post("/leave", authMiddleware, leaveMeeting);
router.post("/livekit-token", authMiddleware, generateLiveKitToken);

module.exports = router;
