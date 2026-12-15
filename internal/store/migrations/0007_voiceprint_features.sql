-- Keep the original clip table and files readable by earlier desktop builds.
-- Legacy clips acquire features lazily, with no bulk rewrite or model startup.
CREATE TABLE speaker_clip_features (
    clip_id TEXT PRIMARY KEY REFERENCES speaker_clips(id) ON DELETE CASCADE,
    start_ms INTEGER,
    digest TEXT NOT NULL,
    quality REAL NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    embedding BLOB
);
