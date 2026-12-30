"use strict";

const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

// Reusable PostgreSQL connection pool (lazy - connects on first query).
// Reads DATABASE_URL from .env; falls back to standard PG* env vars if unset.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
});

// Keep an idle-client error from crashing the process.
pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err.message);
});

let ready = false;

function isConfigured() {
  const url = process.env.DATABASE_URL;
  return !!(url && url.trim());
}

function isReady() {
  return ready;
}

// Create the tables if they do not exist yet. Runs once at startup.
async function initDb() {
  if (!isConfigured()) {
    console.warn("DATABASE_URL not set - database features are disabled");
    return false;
  }
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(sql);
  ready = true;
  console.log("Database schema ready");
  return true;
}

module.exports = { pool, initDb, isConfigured, isReady };
