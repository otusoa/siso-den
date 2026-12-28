CREATE TABLE "siso"."artifact_input_relations" (
	"child_artifact_id" uuid NOT NULL,
	"parent_artifact_id" uuid NOT NULL,
	"relation" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_input_relations_child_artifact_id_parent_artifact_id_relation_pk" PRIMARY KEY("child_artifact_id","parent_artifact_id","relation"),
	CONSTRAINT "artifact_input_no_self" CHECK ("siso"."artifact_input_relations"."child_artifact_id" <> "siso"."artifact_input_relations"."parent_artifact_id")
);
--> statement-breakpoint
CREATE TABLE "siso"."attempt_transfer_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"event_seq" integer NOT NULL,
	"comm_state" text NOT NULL,
	"cost_state" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attempt_transfer_events_uniq" UNIQUE("attempt_id","event_seq"),
	CONSTRAINT "attempt_transfer_events_comm_state" CHECK ("siso"."attempt_transfer_events"."comm_state" in ('denied','failed_before_dispatch','dispatch_started','response_received','unknown')),
	CONSTRAINT "attempt_transfer_events_cost_state" CHECK ("siso"."attempt_transfer_events"."cost_state" in ('reserved','uncertain','settled','released'))
);
--> statement-breakpoint
CREATE TABLE "siso"."budget_ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"reservation_id" uuid,
	"budget_id" uuid,
	"kind" text NOT NULL,
	"reserved_delta" integer DEFAULT 0 NOT NULL,
	"spent_delta" integer DEFAULT 0 NOT NULL,
	"uncertain_delta" integer DEFAULT 0 NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_ledger_entries_idempotency_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "budget_ledger_entries_kind_check" CHECK ("siso"."budget_ledger_entries"."kind" in ('reserve','release','settle','uncertain','adjust'))
);
--> statement-breakpoint
CREATE TABLE "siso"."budget_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"attempt_id" uuid,
	"budget_id" uuid NOT NULL,
	"reserved_cents" integer NOT NULL,
	"charged_cents" integer,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_reservations_run_unique" UNIQUE("run_id"),
	CONSTRAINT "budget_reservations_state_check" CHECK ("siso"."budget_reservations"."state" in ('reserved','released','settled','uncertain'))
);
--> statement-breakpoint
CREATE TABLE "siso"."evaluation_previews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"requested_by" text NOT NULL,
	"preview_digest" text NOT NULL,
	"payload_digest" text NOT NULL,
	"immutable" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consented_at" timestamp with time zone,
	"consented_by" text,
	"consumed_at" timestamp with time zone,
	"consumed_by" text,
	"consumed_run_id" uuid,
	"idempotency_key" text,
	CONSTRAINT "evaluation_previews_digest_unique" UNIQUE("preview_digest"),
	CONSTRAINT "evaluation_previews_idempotency_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "siso"."provider_profile_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_key" text NOT NULL,
	"revision_no" integer NOT NULL,
	"body" jsonb NOT NULL,
	"content_sha256" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_profile_revisions_uniq" UNIQUE("profile_key","revision_no")
);
--> statement-breakpoint
CREATE TABLE "siso"."rights_rule_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" integer NOT NULL,
	"artifact_id" uuid,
	"revision_no" integer NOT NULL,
	"rules" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"content_sha256" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rights_rule_revisions_uniq" UNIQUE NULLS NOT DISTINCT("source_id","artifact_id","revision_no")
);
--> statement-breakpoint
CREATE TABLE "siso"."transfer_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"preview_id" uuid,
	"run_id" uuid,
	"attempt_id" uuid,
	"stage" text NOT NULL,
	"allowed" boolean NOT NULL,
	"reason_codes" jsonb NOT NULL,
	"policy_version" text NOT NULL,
	"context_sha256" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso"."budgets" ADD COLUMN "uncertain_cents" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "siso"."artifact_input_relations" ADD CONSTRAINT "artifact_input_relations_child_artifact_id_artifacts_id_fk" FOREIGN KEY ("child_artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifact_input_relations" ADD CONSTRAINT "artifact_input_relations_parent_artifact_id_artifacts_id_fk" FOREIGN KEY ("parent_artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."attempt_transfer_events" ADD CONSTRAINT "attempt_transfer_events_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "siso"."attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."budget_ledger_entries" ADD CONSTRAINT "budget_ledger_entries_reservation_id_budget_reservations_id_fk" FOREIGN KEY ("reservation_id") REFERENCES "siso"."budget_reservations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."budget_ledger_entries" ADD CONSTRAINT "budget_ledger_entries_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "siso"."budgets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."budget_reservations" ADD CONSTRAINT "budget_reservations_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "siso"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."budget_reservations" ADD CONSTRAINT "budget_reservations_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "siso"."attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."budget_reservations" ADD CONSTRAINT "budget_reservations_budget_id_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "siso"."budgets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."evaluation_previews" ADD CONSTRAINT "evaluation_previews_requested_by_auth_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."evaluation_previews" ADD CONSTRAINT "evaluation_previews_consented_by_auth_user_id_fk" FOREIGN KEY ("consented_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."evaluation_previews" ADD CONSTRAINT "evaluation_previews_consumed_by_auth_user_id_fk" FOREIGN KEY ("consumed_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."evaluation_previews" ADD CONSTRAINT "evaluation_previews_consumed_run_id_runs_id_fk" FOREIGN KEY ("consumed_run_id") REFERENCES "siso"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."provider_profile_revisions" ADD CONSTRAINT "provider_profile_revisions_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."rights_rule_revisions" ADD CONSTRAINT "rights_rule_revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "siso"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."rights_rule_revisions" ADD CONSTRAINT "rights_rule_revisions_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."rights_rule_revisions" ADD CONSTRAINT "rights_rule_revisions_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."transfer_decisions" ADD CONSTRAINT "transfer_decisions_preview_id_evaluation_previews_id_fk" FOREIGN KEY ("preview_id") REFERENCES "siso"."evaluation_previews"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."transfer_decisions" ADD CONSTRAINT "transfer_decisions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "siso"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."transfer_decisions" ADD CONSTRAINT "transfer_decisions_attempt_id_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "siso"."attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "artifact_input_relations_parent_idx" ON "siso"."artifact_input_relations" USING btree ("parent_artifact_id");--> statement-breakpoint
CREATE UNIQUE INDEX "evaluation_previews_consumed_run_uniq" ON "siso"."evaluation_previews" USING btree ("consumed_run_id") WHERE "siso"."evaluation_previews"."consumed_run_id" is not null;