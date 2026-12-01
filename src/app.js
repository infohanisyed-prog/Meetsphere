const express = require("express");
const cors = require("cors");
const path = require("path");
const pool = require("./config/db");
const authRoutes = require("./routes/authRoutes");
const meetingRoutes = require("./routes/meetingRoutes");
const fileRoutes = require("./routes/fileRoutes");

const app = express();
const publicDir = path.join(__dirname, "../public");

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static assets AND automatically resolve extensionless .html URLs (/login, /dashboard, /meeting)
app.use(express.static(publicDir, { extensions: ["html"] }));

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/meetings", meetingRoutes);
app.use("/api/files", fileRoutes);

// API Health Route
app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        res.status(200).json({
            success: true,
            message: "Welcome to MeetSphere API!",
            status: "Server is running successfully",
            dbEngine: pool.getEngineMode()
        });
    } catch (_) {
        res.status(200).json({
            success: true,
            message: "MeetSphere API running (DB degraded)",
            dbEngine: pool.getEngineMode()
        });
    }
});

// Database Test Route
app.get("/test-db", async (req, res) => {
    try {
        const result = await pool.query("SELECT NOW() AS now");

        res.status(200).json({
            success: true,
            message: "MeetSphere database connected successfully!",
            engine: pool.getEngineMode(),
            time: result.rows[0].now
        });
    } catch (error) {
        console.error("Database connection failed:", error);

        res.status(500).json({
            success: false,
            message: "Database connection failed"
        });
    }
});

// Explicit Page Routes (Both /page and /page.html work seamlessly)
app.get("/", (req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
});

app.get("/login", (req, res) => {
    res.sendFile(path.join(publicDir, "login.html"));
});

app.get("/register", (req, res) => {
    const query = req.url.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "";
    res.redirect(`/login.html?mode=register${query ? `&${query}` : ""}`);
});

app.get("/dashboard", (req, res) => {
    res.sendFile(path.join(publicDir, "dashboard.html"));
});

app.get("/meeting", (req, res) => {
    res.sendFile(path.join(publicDir, "meeting.html"));
});

module.exports = app;
