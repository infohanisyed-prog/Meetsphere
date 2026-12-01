const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");
require("dotenv").config();

const schemaPath = path.join(__dirname, "../../database/schema.sql");
const pgDataDir = path.join(__dirname, "../../database/pgdata");

let activeClient = null;
let engineMode = "initializing";
let initPromise = null;

async function applySchema(executor) {
    const sql = fs.readFileSync(schemaPath, "utf8");
    if (typeof executor.exec === "function") {
        await executor.exec(sql);
    } else {
        await executor.query(sql);
    }
}

async function initializeDatabase() {
    if (activeClient) return activeClient;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        // 1. Try external PostgreSQL server first (if configured and running)
        if (process.env.DB_HOST && process.env.FORCE_EMBEDDED_DB !== "true") {
            const pgPool = new Pool({
                user: process.env.DB_USER,
                host: process.env.DB_HOST,
                database: process.env.DB_NAME,
                password: process.env.DB_PASSWORD,
                port: Number(process.env.DB_PORT) || 5432,
               ssl: {
    rejectUnauthorized: false
},
connectionTimeoutMillis: 5000
            });

            pgPool.on("error", (err) => {
                console.error("PostgreSQL pool background error:", err.message);
            });

            try {
                await pgPool.query("SELECT 1");
                await applySchema(pgPool);
                activeClient = {
                    query: (text, params) => pgPool.query(text, params),
                    end: () => pgPool.end()
                };
                engineMode = "postgresql";
                console.log("MeetSphere connected to external PostgreSQL server!");
                return activeClient;
            } catch (_) {
                try { await pgPool.end(); } catch (_) {}
            }
        }

        // 2. Seamless fallback: Embedded persistent PostgreSQL (PGlite WASM)
        fs.mkdirSync(pgDataDir, { recursive: true });
        const { PGlite } = await import("@electric-sql/pglite");
        const pglite = new PGlite(pgDataDir);
        await pglite.waitReady;
        await applySchema(pglite);

        activeClient = {
            query: async (text, params = []) => {
                const res = await pglite.query(text, params);
                return {
                    rows: res.rows || [],
                    rowCount: res.affectedRows ?? (res.rows ? res.rows.length : 0),
                    fields: res.fields || []
                };
            },
            end: async () => {
                await pglite.close();
            }
        };
        engineMode = "embedded-postgresql";
        console.log("MeetSphere connected to persistent embedded PostgreSQL (database/pgdata)!");
        return activeClient;
    })();

    return initPromise;
}

const db = {
    async query(text, params) {
        const client = await initializeDatabase();
        return client.query(text, params);
    },
    async end() {
        if (activeClient) {
            await activeClient.end();
            activeClient = null;
            initPromise = null;
        }
    },
    getEngineMode() {
        return engineMode;
    },
    ready: initializeDatabase
};

module.exports = db;
