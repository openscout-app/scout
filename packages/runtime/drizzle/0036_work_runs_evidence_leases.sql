CREATE TABLE IF NOT EXISTS `work_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`connection_id` text,
	`lifecycle_id` text NOT NULL,
	`lifecycle_version` integer NOT NULL,
	`lifecycle_hash` text NOT NULL,
	`root_work_id` text NOT NULL,
	`base_sha` text,
	`brief_rev` text,
	`capture_settings_hash` text,
	`params_json` text DEFAULT '{}' NOT NULL,
	`state` text NOT NULL,
	`failure_count` integer DEFAULT 0 NOT NULL,
	`max_failures` integer DEFAULT 2 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "work_runs_lifecycle_version_check" CHECK("work_runs"."lifecycle_version" >= 1),
	CONSTRAINT "work_runs_state_check" CHECK("work_runs"."state" IN ('active', 'paused', 'completed', 'cancelled')),
	CONSTRAINT "work_runs_failure_count_check" CHECK("work_runs"."failure_count" >= 0),
	CONSTRAINT "work_runs_max_failures_check" CHECK("work_runs"."max_failures" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_runs_root_work` ON `work_runs` (`root_work_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_runs_connection_state` ON `work_runs` (`connection_id`,`state`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `work_evidence` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`work_id` text,
	`round` integer DEFAULT 1 NOT NULL,
	`kind` text NOT NULL,
	`ref` text NOT NULL,
	`sha256` text NOT NULL,
	`produced_by_step_id` text,
	`superseded_by` text,
	`metadata_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `work_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "work_evidence_round_check" CHECK("work_evidence"."round" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_evidence_work_round` ON `work_evidence` (`work_id`,`round`,`kind`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_evidence_run_kind` ON `work_evidence` (`run_id`,`kind`);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `host_resource_leases` (
	`resource` text NOT NULL,
	`slot` text NOT NULL,
	`owner_run_id` text NOT NULL,
	`owner_step_id` text NOT NULL,
	`generation` integer NOT NULL,
	`token_hash` text NOT NULL,
	`owner_pgid` integer,
	`pid_start_token` text,
	`boot_id` text NOT NULL,
	`state` text NOT NULL,
	`acquired_at` integer NOT NULL,
	`lease_expires_at` integer NOT NULL,
	`released_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`resource`, `slot`),
	CONSTRAINT "host_resource_leases_generation_check" CHECK("host_resource_leases"."generation" >= 1),
	CONSTRAINT "host_resource_leases_state_check" CHECK("host_resource_leases"."state" IN ('active', 'released'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_host_resource_leases_state_expiry` ON `host_resource_leases` (`state`,`lease_expires_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_host_resource_leases_run` ON `host_resource_leases` (`owner_run_id`,`state`);
