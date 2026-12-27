CREATE TABLE IF NOT EXISTS views (
    path TEXT PRIMARY KEY,
    state TEXT
);
CREATE TABLE IF NOT EXISTS edits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    paths TEXT NOT NULL,
    changes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS draft (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    token TEXT NOT NULL DEFAULT (lower(hex(randomblob(4)))),
    cwd TEXT NOT NULL,
    rejected TEXT NOT NULL,
    changes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending (paths TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS checkpoint (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    batch TEXT NOT NULL,
    call TEXT NOT NULL,
    undo_floor INTEGER
);
CREATE VIEW IF NOT EXISTS history AS
    SELECT * FROM edits WHERE id > coalesce((SELECT undo_floor FROM checkpoint),0);
CREATE TABLE IF NOT EXISTS cache (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    body TEXT NOT NULL,
    bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
    kind TEXT NOT NULL,
    number INTEGER NOT NULL,
    snapshot INTEGER,
    PRIMARY KEY (kind,number)
);
CREATE TABLE IF NOT EXISTS searches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    hits TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
    address TEXT PRIMARY KEY,
    snapshot INTEGER NOT NULL
);
