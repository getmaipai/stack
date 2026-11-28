CREATE TABLE `media_watch_episodes` (
	`watch_id` text NOT NULL,
	`guid` text NOT NULL,
	`enclosure_url` text NOT NULL,
	`title` text NOT NULL,
	`published_at` text,
	`feed_order` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL,
	`percent` integer,
	`file_sha256` text,
	`reason` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`watch_id`, `guid`)
);
--> statement-breakpoint
CREATE INDEX `media_watch_episodes_watch_idx` ON `media_watch_episodes` (`watch_id`);--> statement-breakpoint
CREATE TABLE `media_watches` (
	`id` text PRIMARY KEY NOT NULL,
	`feed_url` text NOT NULL,
	`interval_min` integer DEFAULT 60 NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`backfill` integer DEFAULT 1 NOT NULL,
	`user_agent` text,
	`initialised` integer DEFAULT 0 NOT NULL,
	`title` text,
	`state` text DEFAULT 'idle' NOT NULL,
	`fail_count` integer DEFAULT 0 NOT NULL,
	`last_error` text,
	`last_checked_at` text,
	`next_check_at` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_watches_feed_url_unique` ON `media_watches` (`feed_url`);