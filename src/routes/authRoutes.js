const express = require("express");
const router = express.Router();
const authMiddleware = require("../middleware/authMiddleware");
const createRateLimiter = require("../middleware/rateLimiter");
const {
    registerUser,
    loginUser,
    getMe,
    updateProfile
} = require("../controllers/authController");

const authLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 20,
    message: "Too many authentication attempts. Please wait a minute and try again."
});

router.post("/register", authLimiter, registerUser);
router.post("/login", authLimiter, loginUser);
router.get("/me", authMiddleware, getMe);
router.put("/profile", authMiddleware, updateProfile);

module.exports = router;
