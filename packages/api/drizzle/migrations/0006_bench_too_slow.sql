ALTER TABLE `benchmark_results` ADD `too_slow` integer;--> statement-breakpoint
UPDATE `benchmark_results` SET `too_slow` = 1 WHERE `too_slow` IS NULL AND (`outcome` = 'timeout' OR `end_reason` = 'harness_timeout');
