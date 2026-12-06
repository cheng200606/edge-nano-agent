CREATE TABLE `ai_usage_records` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`status` text DEFAULT 'completed' NOT NULL,
	`prompt_tokens` integer DEFAULT 0 NOT NULL,
	`completion_tokens` integer DEFAULT 0 NOT NULL,
	`total_tokens` integer DEFAULT 0 NOT NULL,
	`cost` real DEFAULT 0 NOT NULL,
	`currency` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT "ai_usage_records_tokens_check" CHECK("ai_usage_records"."prompt_tokens" >= 0 AND "ai_usage_records"."completion_tokens" >= 0 AND "ai_usage_records"."total_tokens" >= 0),
	CONSTRAINT "ai_usage_records_cost_check" CHECK("ai_usage_records"."cost" >= 0),
	CONSTRAINT "ai_usage_records_status_check" CHECK("ai_usage_records"."status" IN ('completed','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `idx_ai_usage_records_created_at` ON `ai_usage_records` (`created_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_usage_records_model` ON `ai_usage_records` (`provider`,`model`);--> statement-breakpoint
CREATE INDEX `idx_ai_usage_records_session` ON `ai_usage_records` (`session_id`);