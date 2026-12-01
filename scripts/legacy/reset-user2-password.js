require("dotenv").config();

const bcrypt = require("bcryptjs");
const pool = require("./src/config/db");

async function resetPassword() {
  try {
    const newPassword = "TestUser@12345";
    const hashedPassword = await bcrypt.hash(newPassword, 12);

    const result = await pool.query(
      "UPDATE users SET password = $1 WHERE email = $2",
      [hashedPassword, "test2@example.com"]
    );

    console.log("Rows updated:", result.rowCount);
  } catch (error) {
    console.error("Password reset error:", error.message);
  } finally {
    await pool.end();
  }
}

resetPassword();