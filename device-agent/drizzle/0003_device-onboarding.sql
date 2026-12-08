CREATE TABLE `device_onboarding` (
	`id` text PRIMARY KEY NOT NULL,
	`product_id` text NOT NULL,
	`device_id` text NOT NULL,
	`model_id` text,
	`observed` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	`status` text NOT NULL,
	`draft` text,
	`reviewed_at` integer,
	`catalog_version` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `device_onboarding_catalog_version` ON `device_onboarding` (`catalog_version`);