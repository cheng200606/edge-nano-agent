CREATE TABLE `power_strategies` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`device_id` text NOT NULL,
	`definition` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `power_strategies_device_id` ON `power_strategies` (`device_id`,`id`);