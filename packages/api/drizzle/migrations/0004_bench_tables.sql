-- Hand-edited after drizzle-kit generate (not yet applied anywhere when edited):
-- 1. D1 ignores PRAGMA foreign_keys. Dropping llm_models during its rebuild would cascade
--    (deleting user_model_configs, nulling model_usage.user_model_config_id) and count every
--    model_usage and system_config row pointing at it as a violation. So the rows that point
--    at llm_models are backed up and removed first, and put back after the rebuild.
--    model_usage is rebuilt here anyway, so it is refilled from its backup.
-- 2. drizzle-kit copied the new staff_reviews.task_done column from the old table, which
--    does not have it. Removed from that INSERT.
PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE TABLE `judges` (
	`id` text PRIMARY KEY NOT NULL,
	`model_id` text NOT NULL,
	`vendor` text NOT NULL,
	`tool` text NOT NULL,
	`rubric_version` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `run_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`benchmark_result_id` text NOT NULL,
	`check_id` text NOT NULL,
	`kind` text NOT NULL,
	`pass` integer NOT NULL,
	`detail` text,
	FOREIGN KEY (`benchmark_result_id`) REFERENCES `benchmark_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_checks_result_idx` ON `run_checks` (`benchmark_result_id`);--> statement-breakpoint
CREATE TABLE `run_events` (
	`id` text PRIMARY KEY NOT NULL,
	`benchmark_result_id` text NOT NULL,
	`seq` integer NOT NULL,
	`at` integer,
	`kind` text NOT NULL,
	`stage` text,
	`asked_by` text,
	`detected_by` text,
	`question` text,
	`answer` text,
	`before_building` integer,
	FOREIGN KEY (`benchmark_result_id`) REFERENCES `benchmark_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_events_result_idx` ON `run_events` (`benchmark_result_id`);--> statement-breakpoint
CREATE TABLE `run_media` (
	`id` text PRIMARY KEY NOT NULL,
	`benchmark_result_id` text NOT NULL,
	`kind` text NOT NULL,
	`r2_key` text NOT NULL,
	`size_bytes` integer,
	`sha256` text,
	`duration_seconds` integer,
	`reviewed_for_publishing` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`benchmark_result_id`) REFERENCES `benchmark_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_media_result_idx` ON `run_media` (`benchmark_result_id`);--> statement-breakpoint
CREATE TABLE `run_role_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`benchmark_result_id` text NOT NULL,
	`role` text NOT NULL,
	`account_label` text,
	`model_id` text,
	`turns` integer,
	`input_tokens` integer,
	`output_tokens` integer,
	`cache_read_tokens` integer,
	`cache_write_tokens` integer,
	`seconds` integer,
	`cost_usd` integer,
	FOREIGN KEY (`benchmark_result_id`) REFERENCES `benchmark_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_role_usage_result_idx` ON `run_role_usage` (`benchmark_result_id`);--> statement-breakpoint
CREATE TABLE `__bak_user_model_configs` AS SELECT * FROM `user_model_configs`;--> statement-breakpoint
CREATE TABLE `__bak_model_usage` AS SELECT * FROM `model_usage`;--> statement-breakpoint
CREATE TABLE `__bak_system_config` AS SELECT `id`, `default_benchmark_model_id`, `default_judge_model_id` FROM `system_config`;--> statement-breakpoint
DELETE FROM `model_usage`;--> statement-breakpoint
DELETE FROM `user_model_configs`;--> statement-breakpoint
UPDATE `system_config` SET `default_benchmark_model_id` = NULL, `default_judge_model_id` = NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_llm_models` (
	`id` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`model_name` text NOT NULL,
	`display_name` text NOT NULL,
	`api_endpoint` text,
	`api_version` text,
	`context_window` integer,
	`max_output_tokens` integer,
	`supports_streaming` integer DEFAULT true NOT NULL,
	`supports_functions` integer DEFAULT false NOT NULL,
	`supports_vision` integer DEFAULT false NOT NULL,
	`input_price_per_1m` integer,
	`output_price_per_1m` integer,
	`release_date` integer,
	`deprecated` integer DEFAULT false NOT NULL,
	`deprecation_date` integer,
	`replacement_model_id` text,
	`recommended_temperature` integer,
	`recommended_top_p` integer,
	`tags` text,
	`description` text,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_llm_models`("id", "provider", "model_name", "display_name", "api_endpoint", "api_version", "context_window", "max_output_tokens", "supports_streaming", "supports_functions", "supports_vision", "input_price_per_1m", "output_price_per_1m", "release_date", "deprecated", "deprecation_date", "replacement_model_id", "recommended_temperature", "recommended_top_p", "tags", "description", "status", "created_at", "updated_at") SELECT "id", "provider", "model_name", "display_name", "api_endpoint", "api_version", "context_window", "max_output_tokens", "supports_streaming", "supports_functions", "supports_vision", "input_price_per_1m", "output_price_per_1m", "release_date", "deprecated", "deprecation_date", "replacement_model_id", "recommended_temperature", "recommended_top_p", "tags", "description", "status", "created_at", "updated_at" FROM `llm_models`;--> statement-breakpoint
DROP TABLE `llm_models`;--> statement-breakpoint
ALTER TABLE `__new_llm_models` RENAME TO `llm_models`;--> statement-breakpoint
INSERT INTO `user_model_configs` SELECT * FROM `__bak_user_model_configs`;--> statement-breakpoint
UPDATE `system_config` SET `default_benchmark_model_id` = (SELECT b.`default_benchmark_model_id` FROM `__bak_system_config` b WHERE b.`id` = `system_config`.`id`), `default_judge_model_id` = (SELECT b.`default_judge_model_id` FROM `__bak_system_config` b WHERE b.`id` = `system_config`.`id`);--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_model_usage` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`organization_id` text,
	`user_model_config_id` text,
	`model_id` text NOT NULL,
	`request_type` text NOT NULL,
	`input_tokens` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`total_tokens` integer NOT NULL,
	`input_cost_usd` integer,
	`output_cost_usd` integer,
	`total_cost_usd` integer,
	`latency_ms` integer,
	`success` integer NOT NULL,
	`error_message` text,
	`metadata` text,
	`timestamp` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_model_config_id`) REFERENCES `user_model_configs`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`model_id`) REFERENCES `llm_models`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_model_usage`("id", "user_id", "organization_id", "user_model_config_id", "model_id", "request_type", "input_tokens", "output_tokens", "total_tokens", "input_cost_usd", "output_cost_usd", "total_cost_usd", "latency_ms", "success", "error_message", "metadata", "timestamp") SELECT "id", "user_id", "organization_id", "user_model_config_id", "model_id", "request_type", "input_tokens", "output_tokens", "total_tokens", "input_cost_usd", "output_cost_usd", "total_cost_usd", "latency_ms", "success", "error_message", "metadata", "timestamp" FROM `__bak_model_usage`;--> statement-breakpoint
DROP TABLE `model_usage`;--> statement-breakpoint
ALTER TABLE `__new_model_usage` RENAME TO `model_usage`;--> statement-breakpoint
DROP TABLE `__bak_user_model_configs`;--> statement-breakpoint
DROP TABLE `__bak_model_usage`;--> statement-breakpoint
DROP TABLE `__bak_system_config`;--> statement-breakpoint
CREATE TABLE `__new_staff_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`reviewer_id` text NOT NULL,
	`benchmark_result_id` text NOT NULL,
	`correctness` integer,
	`code_quality` integer,
	`best_practices` integer,
	`efficiency` integer,
	`task_done` integer,
	`overall_score` integer,
	`notes` text,
	`reviewed_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`reviewer_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`benchmark_result_id`) REFERENCES `benchmark_results`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_staff_reviews`("id", "reviewer_id", "benchmark_result_id", "correctness", "code_quality", "best_practices", "efficiency", "overall_score", "notes", "reviewed_at") SELECT "id", "reviewer_id", "benchmark_result_id", "correctness", "code_quality", "best_practices", "efficiency", "overall_score", "notes", "reviewed_at" FROM `staff_reviews`;--> statement-breakpoint
DROP TABLE `staff_reviews`;--> statement-breakpoint
ALTER TABLE `__new_staff_reviews` RENAME TO `staff_reviews`;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `run_key` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `agent_version` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `setup_id` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `setup_label` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `run_index` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `answer_mode` text DEFAULT 'one_shot' NOT NULL;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `person_replies` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `asked_before_building` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `turns` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `cache_read_tokens` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `cache_write_tokens` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `cost_is_partial` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `outcome` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `end_reason` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `said_done` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `false_done` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `judges_agreed` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `needed_person` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `distinct_roles` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `single_role_run` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `files_changed` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `lines_added` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `lines_removed` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `raw_ref` text;--> statement-breakpoint
CREATE UNIQUE INDEX `benchmark_results_run_key_unique` ON `benchmark_results` (`run_id`,`run_key`);--> statement-breakpoint
CREATE INDEX `benchmark_results_task_idx` ON `benchmark_results` (`task_id`);--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `organization_id` text REFERENCES organizations(id);--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `label` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `kit_commit` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `ranking_id` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `app_version` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `policy_hash` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `driver` text;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `dry_run` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `benchmark_runs` ADD `published_at` integer;--> statement-breakpoint
CREATE INDEX `benchmark_runs_org_idx` ON `benchmark_runs` (`organization_id`);--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `task_done` integer;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `tests_pass` integer;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `tests_evidence` text;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `status` text;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `changed_its_copy` integer;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `rubric_version` text;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `seconds` integer;--> statement-breakpoint
ALTER TABLE `judge_reviews` ADD `cost_usd` integer;--> statement-breakpoint
CREATE INDEX `judge_reviews_result_idx` ON `judge_reviews` (`benchmark_result_id`);--> statement-breakpoint
ALTER TABLE `test_bank` ADD `format` text DEFAULT 'prompt' NOT NULL;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `slug` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `version` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `status` text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `project` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `regression_of` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `clarification` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `check_counts` text;--> statement-breakpoint
ALTER TABLE `test_bank` ADD `bad_variants` text;--> statement-breakpoint
CREATE UNIQUE INDEX `test_bank_slug_version_unique` ON `test_bank` (`slug`,`version`);--> statement-breakpoint
CREATE INDEX `test_bank_format_status_idx` ON `test_bank` (`format`,`status`);