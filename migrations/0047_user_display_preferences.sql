ALTER TABLE users ADD COLUMN contrast_preference TEXT NOT NULL DEFAULT 'system';
ALTER TABLE users ADD COLUMN color_vision_preference TEXT NOT NULL DEFAULT 'standard';
