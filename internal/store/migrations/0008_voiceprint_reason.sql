-- A legacy zero score with no reason needs rechecking. Do not discard its
-- audio or change any transcript labels during migration.
ALTER TABLE speaker_clip_features ADD COLUMN reason TEXT NOT NULL DEFAULT '';
