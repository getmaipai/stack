CREATE TABLE `egress_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL UNIQUE,
	`kind` text NOT NULL,
	`url` text NOT NULL,
	`login_cipher` text,
	`exit_hint` text DEFAULT '' NOT NULL,
	`status_url` text,
	`status_key_cipher` text,
	`paused` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'unknown' NOT NULL,
	`state_since` text,
	`created_at` text NOT NULL,
	`provenance` text NOT NULL,
	`hlc` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `egress_rules` (
	`key` text PRIMARY KEY NOT NULL,
	`match_kind` text NOT NULL,
	`match_value` text DEFAULT '' NOT NULL,
	`route` text NOT NULL,
	`strict` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`hlc` text NOT NULL
);
