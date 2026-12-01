CREATE TABLE `browser_history` (
	`profile` text NOT NULL,
	`address` text NOT NULL,
	`title` text NOT NULL,
	`visits` integer NOT NULL,
	`last_at` integer NOT NULL,
	PRIMARY KEY(`profile`, `address`)
);
--> statement-breakpoint
CREATE TABLE `browser_profiles` (
	`name` text PRIMARY KEY NOT NULL,
	`cipher` text NOT NULL,
	`bytes` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `egress_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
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
CREATE UNIQUE INDEX `egress_routes_name_unique` ON `egress_routes` (`name`);--> statement-breakpoint
CREATE TABLE `egress_rules` (
	`key` text PRIMARY KEY NOT NULL,
	`match_kind` text NOT NULL,
	`match_value` text DEFAULT '' NOT NULL,
	`route` text NOT NULL,
	`strict` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`hlc` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notifiers` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	`state` text DEFAULT 'not_tested' NOT NULL,
	`short_messages` integer DEFAULT 1 NOT NULL,
	`route` text,
	`events_json` text,
	`config_json` text DEFAULT '{}' NOT NULL,
	`secret_cipher` text,
	`last_used_at` text,
	`last_error` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notifiers_name_unique` ON `notifiers` (`name`);--> statement-breakpoint
CREATE TABLE `notify_inbox` (
	`id` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`entry_id` text NOT NULL,
	`key` text NOT NULL,
	`level` text NOT NULL,
	`title` text NOT NULL,
	`text` text NOT NULL,
	`fix_json` text,
	`read` integer DEFAULT 0 NOT NULL,
	`resolved` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notify_log` (
	`id` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`entry_id` text NOT NULL,
	`key` text NOT NULL,
	`notifier` text NOT NULL,
	`result` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error_code` text
);
--> statement-breakpoint
CREATE TABLE `notify_open` (
	`key` text PRIMARY KEY NOT NULL,
	`entry_id` text NOT NULL,
	`opened_at` text NOT NULL,
	`last_sent_at` text,
	`flaps_json` text DEFAULT '[]' NOT NULL,
	`count` integer DEFAULT 0 NOT NULL
);
