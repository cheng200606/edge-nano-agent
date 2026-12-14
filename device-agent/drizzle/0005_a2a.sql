CREATE TABLE `a2a_agents` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`url` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`token` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`last_status` integer,
	`last_checked_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_a2a_agents_url` ON `a2a_agents` (`url`);
--> statement-breakpoint
CREATE INDEX `idx_a2a_agents_enabled` ON `a2a_agents` (`enabled`);
--> statement-breakpoint
CREATE TABLE `a2a_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`direction` text NOT NULL,
	`agent_id` text DEFAULT '' NOT NULL,
	`context_id` text DEFAULT '' NOT NULL,
	`state` text DEFAULT 'submitted' NOT NULL,
	`request_text` text DEFAULT '' NOT NULL,
	`response_text` text DEFAULT '' NOT NULL,
	`error_code` text DEFAULT '' NOT NULL,
	`error_text` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_a2a_tasks_created` ON `a2a_tasks` (`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_a2a_tasks_agent` ON `a2a_tasks` (`agent_id`);
--> statement-breakpoint
CREATE INDEX `idx_a2a_tasks_direction` ON `a2a_tasks` (`direction`);
