const pool = require("../config/db");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

function signUserToken(user) {
    return jwt.sign(
        {
            id: user.id,
            name: user.name,
            email: user.email
        },
        process.env.JWT_SECRET,
        { expiresIn: "7d" }
    );
}

// User Registration
const registerUser = async (req, res) => {
    try {
        const rawName = String(req.body?.name || "").trim();
        const rawEmail = String(req.body?.email || "").trim().toLowerCase();
        const password = String(req.body?.password || "");

        if (!rawName || !rawEmail || !password) {
            return res.status(400).json({
                success: false,
                message: "Name, email and password are required"
            });
        }

        if (rawName.length > 100) {
            return res.status(400).json({
                success: false,
                message: "Name cannot exceed 100 characters"
            });
        }

        if (password.length < 8) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 8 characters"
            });
        }

        const existingUser = await pool.query(
            "SELECT id FROM users WHERE LOWER(email) = $1",
            [rawEmail]
        );

        if (existingUser.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "Email is already registered"
            });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        const result = await pool.query(
            `INSERT INTO users (name, email, password)
             VALUES ($1, $2, $3)
             RETURNING id, name, email, created_at`,
            [rawName, rawEmail, hashedPassword]
        );

        const user = result.rows[0];
        const token = signUserToken(user);

        return res.status(201).json({
            success: true,
            message: "User registered successfully",
            token,
            user
        });
    } catch (error) {
        console.error("Registration error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error"
        });
    }
};

// User Login
const loginUser = async (req, res) => {
    try {
        const email = String(req.body?.email || "").trim().toLowerCase();
        const password = String(req.body?.password || "");

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required"
            });
        }

        const result = await pool.query(
            "SELECT * FROM users WHERE LOWER(email) = $1",
            [email]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        const user = result.rows[0];
        const isMatch = await bcrypt.compare(password, user.password);

        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password"
            });
        }

        const safeUser = {
            id: user.id,
            name: user.name,
            email: user.email,
            created_at: user.created_at
        };

        const token = signUserToken(safeUser);

        return res.status(200).json({
            success: true,
            message: "Login successful",
            token,
            user: safeUser
        });
    } catch (error) {
        console.error("Login error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error"
        });
    }
};

// Get Current User Profile (Fresh from DB)
const getMe = async (req, res) => {
    try {
        if (req.user?.role === "guest") {
            return res.status(200).json({
                success: true,
                user: req.user
            });
        }

        const result = await pool.query(
            "SELECT id, name, email, created_at FROM users WHERE id = $1",
            [req.user.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Account not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Authenticated user profile",
            user: result.rows[0]
        });
    } catch (error) {
        console.error("Profile fetch error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to load profile"
        });
    }
};

// Update Profile Name & Optional Password
const updateProfile = async (req, res) => {
    try {
        if (!req.user?.id || req.user.role === "guest") {
            return res.status(403).json({
                success: false,
                message: "Registered account required"
            });
        }

        const name = String(req.body?.name || "").trim();
        const currentPassword = String(req.body?.currentPassword || "");
        const newPassword = String(req.body?.newPassword || "");

        if (!name || name.length > 100) {
            return res.status(400).json({
                success: false,
                message: "Valid full name (1–100 characters) is required"
            });
        }

        const userResult = await pool.query(
            "SELECT * FROM users WHERE id = $1",
            [req.user.id]
        );

        if (userResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Account not found"
            });
        }

        const existingUser = userResult.rows[0];
        let updatedRow;

        if (newPassword) {
            if (newPassword.length < 8) {
                return res.status(400).json({
                    success: false,
                    message: "New password must be at least 8 characters"
                });
            }
            if (!currentPassword) {
                return res.status(400).json({
                    success: false,
                    message: "Current password is required to set a new password"
                });
            }

            const matches = await bcrypt.compare(currentPassword, existingUser.password);
            if (!matches) {
                return res.status(401).json({
                    success: false,
                    message: "Current password is incorrect"
                });
            }

            const hashed = await bcrypt.hash(newPassword, 12);
            const updateRes = await pool.query(
                `UPDATE users
                 SET name = $1, password = $2
                 WHERE id = $3
                 RETURNING id, name, email, created_at`,
                [name, hashed, req.user.id]
            );
            updatedRow = updateRes.rows[0];
        } else {
            const updateRes = await pool.query(
                `UPDATE users
                 SET name = $1
                 WHERE id = $2
                 RETURNING id, name, email, created_at`,
                [name, req.user.id]
            );
            updatedRow = updateRes.rows[0];
        }

        const token = signUserToken(updatedRow);

        return res.status(200).json({
            success: true,
            message: "Profile updated successfully",
            token,
            user: updatedRow
        });
    } catch (error) {
        console.error("Update profile error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to update profile"
        });
    }
};

module.exports = {
    registerUser,
    loginUser,
    getMe,
    updateProfile
};
