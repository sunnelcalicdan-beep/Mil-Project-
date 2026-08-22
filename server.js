"use strict";

/*
============================================================
PROJECT FILE HUB
MIL PROJECT • GAME DEVELOPMENT

PUBLIC ARCHITECTURE

GitHub
   ↓
Render Web Service
   ↓
Express API
   ↓
PostgreSQL
   ↓
Render Persistent Disk

The database stores metadata.

The Render persistent disk stores the actual files.

IMPORTANT:
This is a real multi-user architecture.
Unlike localStorage/IndexedDB, uploads are shared between
different visitors.

For production, authentication can later be added.
============================================================
*/

const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();

const PORT = process.env.PORT || 10000;

const MAX_FILE_SIZE = 50 * 1024 * 1024;

/*
Render Persistent Disk

On Render, configure a persistent disk mounted at:

/var/data

Files will be stored inside:

/var/data/uploads
*/

const STORAGE_ROOT =
    process.env.STORAGE_PATH || "/var/data/uploads";

fs.mkdirSync(STORAGE_ROOT, {
    recursive: true
});

/*
============================================================
DATABASE
============================================================
*/

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,

    ssl: process.env.NODE_ENV === "production"
        ? { rejectUnauthorized: false }
        : false
});

/*
============================================================
ALLOWED FILE TYPES
============================================================
*/

const ALLOWED_EXTENSIONS = new Set([
    "txt",
    "json",
    "gd",
    "js",
    "css",
    "html",
    "glb",
    "gltf",
    "png",
    "jpg",
    "jpeg",
    "webp",
    "wav",
    "mp3",
    "zip"
]);

/*
Scripts are intentionally limited to TXT.

The server NEVER executes uploaded code.
*/

function getExtension(filename) {
    return path
        .extname(filename)
        .toLowerCase()
        .replace(".", "");
}

function sanitizeFilename(filename) {
    return path
        .basename(filename)
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 180);
}

function generateId() {
    return crypto.randomUUID();
}

function generateDeleteToken() {
    return crypto.randomBytes(32).toString("hex");
}

function hashToken(token) {
    return crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");
}

/*
============================================================
MULTER
============================================================
*/

const storage = multer.diskStorage({

    destination: function(req, file, cb) {
        cb(null, STORAGE_ROOT);
    },

    filename: function(req, file, cb) {

        const id = generateId();

        const extension = getExtension(file.originalname);

        const safeExtension =
            extension
                ? "." + extension
                : "";

        cb(
            null,
            id + safeExtension
        );
    }

});

const upload = multer({

    storage,

    limits: {
        fileSize: MAX_FILE_SIZE
    },

    fileFilter: function(req, file, cb) {

        const extension =
            getExtension(file.originalname);

        if (!ALLOWED_EXTENSIONS.has(extension)) {
            return cb(
                new Error(
                    "This file type is not supported."
                )
            );
        }

        cb(null, true);
    }

});

/*
============================================================
DATABASE INITIALIZATION
============================================================
*/

async function initializeDatabase() {

    await pool.query(`
        CREATE TABLE IF NOT EXISTS files (

            id UUID PRIMARY KEY,

            name TEXT NOT NULL,

            display_name TEXT NOT NULL,

            uploader TEXT NOT NULL,

            extension TEXT NOT NULL,

            mime_type TEXT NOT NULL,

            size BIGINT NOT NULL,

            uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

            downloads INTEGER NOT NULL DEFAULT 0,

            is_script BOOLEAN NOT NULL DEFAULT FALSE,

            stored_filename TEXT NOT NULL,

            delete_token_hash TEXT NOT NULL

        );
    `);

    console.log("Database ready.");
}

/*
============================================================
EXPRESS
============================================================
*/

app.disable("x-powered-by");

app.use(express.json({
    limit: "1mb"
}));

app.use(express.urlencoded({
    extended: true
}));

/*
Security headers
*/

app.use((req, res, next) => {

    res.setHeader(
        "X-Content-Type-Options",
        "nosniff"
    );

    res.setHeader(
        "X-Frame-Options",
        "SAMEORIGIN"
    );

    res.setHeader(
        "Referrer-Policy",
        "strict-origin-when-cross-origin"
    );

    res.setHeader(
        "Permissions-Policy",
        "camera=(), microphone=(), geolocation=()"
    );

    next();

});

/*
============================================================
API
============================================================
*/

/*
GET PUBLIC FILES
*/

app.get("/api/files", async (req, res) => {

    try {

        const result = await pool.query(`
            SELECT
                id,
                name,
                display_name,
                uploader,
                extension,
                mime_type,
                size,
                uploaded_at,
                downloads,
                is_script
            FROM files
            ORDER BY uploaded_at DESC
        `);

        res.json({
            success: true,
            files: result.rows
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            error: "Unable to load public files."
        });

    }

});

/*
GET STATISTICS
*/

app.get("/api/stats", async (req, res) => {

    try {

        const result = await pool.query(`
            SELECT
                COUNT(*)::integer AS files,
                COUNT(*) FILTER (
                    WHERE is_script = TRUE
                )::integer AS scripts,
                COALESCE(SUM(size), 0)::bigint AS total_size,
                COALESCE(SUM(downloads), 0)::bigint AS downloads
            FROM files
        `);

        res.json({
            success: true,
            stats: result.rows[0]
        });

    } catch (error) {

        console.error(error);

        res.status(500).json({
            success: false,
            error: "Unable to load statistics."
        });

    }

});

/*
============================================================
UPLOAD
============================================================
*/

app.post(
    "/api/upload",
    upload.single("file"),
    async (req, res) => {

        let uploadedPath = null;

        try {

            if (!req.file) {

                return res.status(400).json({
                    success: false,
                    error: "Please select a file."
                });

            }

            uploadedPath =
                req.file.path;

            const uploader =
                String(req.body.uploader || "")
                    .trim()
                    .slice(0, 100);

            const displayName =
                String(req.body.displayName || "")
                    .trim()
                    .slice(0, 150);

            const isScript =
                String(req.body.script || "") === "true";

            const scriptName =
                String(req.body.scriptName || "")
                    .trim()
                    .slice(0, 150);

            if (!uploader) {

                throw new Error(
                    "Please enter your uploader name."
                );

            }

            const extension =
                getExtension(
                    req.file.originalname
                );

            if (!ALLOWED_EXTENSIONS.has(extension)) {

                throw new Error(
                    "This file type is not supported."
                );

            }

            if (isScript && extension !== "txt") {

                throw new Error(
                    "Custom scripts must be .txt files."
                );

            }

            if (isScript && !scriptName) {

                throw new Error(
                    "Script name is required."
                );

            }

            const id =
                path.basename(
                    req.file.filename,
                    path.extname(
                        req.file.filename
                    )
                );

            /*
            For scripts, use the custom script name.

            For regular files, use the supplied display
            name or fall back to the filename.
            */

            const finalDisplayName =
                isScript
                    ? scriptName
                    : (
                        displayName ||
                        path.basename(
                            req.file.originalname,
                            path.extname(
                                req.file.originalname
                            )
                        )
                    );

            const deleteToken =
                generateDeleteToken();

            const deleteTokenHash =
                hashToken(deleteToken);

            await pool.query(
                `
                INSERT INTO files (
                    id,
                    name,
                    display_name,
                    uploader,
                    extension,
                    mime_type,
                    size,
                    downloads,
                    is_script,
                    stored_filename,
                    delete_token_hash
                )
                VALUES (
                    $1,$2,$3,$4,$5,$6,$7,0,$8,$9,$10
                )
                `,
                [
                    id,
                    sanitizeFilename(
                        req.file.originalname
                    ),
                    finalDisplayName,
                    uploader,
                    extension,
                    req.file.mimetype ||
                        "application/octet-stream",
                    req.file.size,
                    isScript,
                    req.file.filename,
                    deleteTokenHash
                ]
            );

            res.json({

                success: true,

                file: {

                    id,

                    name:
                        sanitizeFilename(
                            req.file.originalname
                        ),

                    displayName:
                        finalDisplayName,

                    uploader,

                    extension,

                    type:
                        req.file.mimetype ||
                        "application/octet-stream",

                    size:
                        req.file.size,

                    script:
                        isScript

                },

                /*
                The uploader receives a private delete token.

                It is NOT displayed publicly.
                */

                deleteToken

            });

        } catch (error) {

            console.error(error);

            if (uploadedPath) {

                try {
                    fs.unlinkSync(
                        uploadedPath
                    );
                } catch (_) {}

            }

            res.status(400).json({

                success: false,

                error:
                    error.message ||
                    "Upload failed."

            });

        }

    }
);

/*
============================================================
DOWNLOAD
============================================================
*/

app.get(
    "/api/files/:id/download",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT *
                    FROM files
                    WHERE id = $1
                    `,
                    [req.params.id]
                );

            if (!result.rows.length) {

                return res.status(404).send(
                    "File not found."
                );

            }

            const file =
                result.rows[0];

            const filePath =
                path.join(
                    STORAGE_ROOT,
                    file.stored_filename
                );

            if (!fs.existsSync(filePath)) {

                return res.status(404).send(
                    "Stored file not found."
                );

            }

            await pool.query(
                `
                UPDATE files
                SET downloads = downloads + 1
                WHERE id = $1
                `,
                [file.id]
            );

            res.download(
                filePath,
                file.name
            );

        } catch (error) {

            console.error(error);

            res.status(500).send(
                "Download failed."
            );

        }

    }
);

/*
============================================================
SCRIPT CONTENT
============================================================
*/

app.get(
    "/api/files/:id/content",
    async (req, res) => {

        try {

            const result =
                await pool.query(
                    `
                    SELECT *
                    FROM files
                    WHERE id = $1
                    AND is_script = TRUE
                    `,
                    [req.params.id]
                );

            if (!result.rows.length) {

                return res.status(404).json({
                    success: false,
                    error: "Script not found."
                });

            }

            const file =
                result.rows[0];

            const filePath =
                path.join(
                    STORAGE_ROOT,
                    file.stored_filename
                );

            if (!fs.existsSync(filePath)) {

                return res.status(404).json({
                    success: false,
                    error: "Script file not found."
                });

            }

            /*
            Read as text only.

            NEVER execute this content.
            */

            const content =
                fs.readFileSync(
                    filePath,
                    "utf8"
                );

            res.json({

                success: true,

                script: {

                    id: file.id,

                    name:
                        file.name,

                    displayName:
                        file.display_name,

                    uploader:
                        file.uploader,

                    extension:
                        file.extension,

                    size:
                        file.size,

                    uploadedAt:
                        file.uploaded_at,

                    downloads:
                        file.downloads,

                    content

                }

            });

        } catch (error) {

            console.error(error);

            res.status(500).json({
                success: false,
                error: "Unable to read script."
            });

        }

    }
);

/*
============================================================
DELETE
============================================================

Production deletion should be authenticated.

For this public project, the uploader receives a secret
delete token when uploading.

The browser stores that token locally.

Other users cannot delete the file without that token.
*/

app.delete(
    "/api/files/:id",
    async (req, res) => {

        try {

            const token =
                String(
                    req.headers[
                        "x-delete-token"
                    ] || ""
                );

            if (!token) {

                return res.status(403).json({
                    success: false,
                    error: "Delete authorization required."
                });

            }

            const tokenHash =
                hashToken(token);

            const result =
                await pool.query(
                    `
                    SELECT *
                    FROM files
                    WHERE id = $1
                    AND delete_token_hash = $2
                    `,
                    [
                        req.params.id,
                        tokenHash
                    ]
                );

            if (!result.rows.length) {

                return res.status(403).json({
                    success: false,
                    error: "You are not authorized to delete this file."
                });

            }

            const file =
                result.rows[0];

            const filePath =
                path.join(
                    STORAGE_ROOT,
                    file.stored_filename
                );

            if (fs.existsSync(filePath)) {

                fs.unlinkSync(
                    filePath
                );

            }

            await pool.query(
                `
                DELETE FROM files
                WHERE id = $1
                `,
                [file.id]
            );

            res.json({
                success: true
            });

        } catch (error) {

            console.error(error);

            res.status(500).json({
                success: false,
                error: "Unable to delete file."
            });

        }

    }
);

/*
============================================================
HEALTH CHECK
============================================================
*/

app.get("/health", async (req, res) => {

    try {

        await pool.query("SELECT 1");

        res.json({
            status: "ok"
        });

    } catch (error) {

        res.status(500).json({
            status: "database-error"
        });

    }

});

/*
============================================================
STATIC WEBSITE
============================================================
*/

app.use(
    express.static(
        path.join(
            __dirname,
            "public"
        )
    )
);

/*
SPA FALLBACK
*/

app.get(
    "*splat",
    (req, res) => {

        res.sendFile(
            path.join(
                __dirname,
                "public",
                "index.html"
            )
        );

    }
);

/*
============================================================
ERROR HANDLER
============================================================
*/

app.use(
    (error, req, res, next) => {

        console.error(error);

        if (
            error instanceof multer.MulterError &&
            error.code === "LIMIT_FILE_SIZE"
        ) {

            return res.status(400).json({

                success: false,

                error:
                    "File is too large. Maximum allowed size is 50 MB."

            });

        }

        res.status(400).json({

            success: false,

            error:
                error.message ||
                "Something went wrong."

        });

    }
);

/*
============================================================
START
============================================================
*/

initializeDatabase()
    .then(() => {

        app.listen(
            PORT,
            "0.0.0.0",
            () => {

                console.log(
                    `PROJECT FILE HUB running on port ${PORT}`
                );

            }

        );

    })
    .catch(error => {

        console.error(
            "Unable to initialize application:",
            error
        );

        process.exit(1);

    });
