CREATE TABLE `browser_history` (
	`profile` text NOT NULL,
	`address` text NOT NULL,
	`title` text NOT NULL,
	`visits` integer NOT NULL,
	`last_at` integer NOT NULL,
	PRIMARY KEY(`profile`, `address`)
);
