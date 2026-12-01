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
