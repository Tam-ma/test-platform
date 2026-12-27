ALTER TABLE `benchmark_results` ADD `test_version` text;
--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `checks_version` text;
--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `effort` text;
--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `explicit_extra` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `benchmark_results` ADD `is_extra` integer DEFAULT 0 NOT NULL;
