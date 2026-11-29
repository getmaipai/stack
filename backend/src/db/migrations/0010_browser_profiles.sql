CREATE TABLE `browser_profiles` (
	`name` text PRIMARY KEY NOT NULL,
	`cipher` text NOT NULL,
	`bytes` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
