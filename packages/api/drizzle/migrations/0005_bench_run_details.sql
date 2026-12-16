ALTER TABLE `benchmark_results` ADD `starter_sha256` text;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `acceptance_passed` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `acceptance_total` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `active_task_ms` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `time_limit_ms` integer;--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `total_elapsed_ms` integer;--> statement-breakpoint
ALTER TABLE `run_checks` ADD `passed_count` integer;--> statement-breakpoint
ALTER TABLE `run_checks` ADD `total_count` integer;
