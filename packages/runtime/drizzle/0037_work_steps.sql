CREATE TABLE IF NOT EXISTS `work_steps` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`connection_id` text,
	`work_id` text NOT NULL,
	`station` text NOT NULL,
	`step_id` text NOT NULL,
	`kind` text NOT NULL,
	`round` integer DEFAULT 1 NOT NULL,
	`input_digest` text NOT NULL,
	`replay_policy` text NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`max_attempts` integer DEFAULT 3 NOT NULL,
	`action_id` text,
	`flight_id` text,
	`branch_ref` text,
	`head_sha` text,
	`result_json` text,
	`error` text,
	`lease_generation` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `work_runs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`action_id`) REFERENCES `durable_actions`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "work_steps_kind_check" CHECK("work_steps"."kind" IN ('agent_turn', 'capture', 'check', 'integrate', 'operator_gate')),
	CONSTRAINT "work_steps_round_check" CHECK("work_steps"."round" >= 1),
	CONSTRAINT "work_steps_replay_policy_check" CHECK("work_steps"."replay_policy" IN ('safe', 'reconcile_only')),
	CONSTRAINT "work_steps_state_check" CHECK("work_steps"."state" IN ('intent', 'running', 'completed', 'failed', 'interrupted')),
	CONSTRAINT "work_steps_attempts_check" CHECK("work_steps"."attempts" >= 0),
	CONSTRAINT "work_steps_max_attempts_check" CHECK("work_steps"."max_attempts" >= 1),
	CONSTRAINT "work_steps_lease_generation_check" CHECK("work_steps"."lease_generation" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `work_steps_run_id_work_id_station_step_id_round_input_digest_unique` ON `work_steps` (`run_id`,`work_id`,`station`,`step_id`,`round`,`input_digest`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_steps_run_state` ON `work_steps` (`run_id`,`state`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_work_steps_work_round_step` ON `work_steps` (`work_id`,`round`,`step_id`);
