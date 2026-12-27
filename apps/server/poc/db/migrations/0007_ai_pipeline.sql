CREATE TABLE "siso_poc"."ai_poc_attempt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"provider" text NOT NULL,
	"outcome" text NOT NULL,
	"usage_units" integer DEFAULT 0 NOT NULL,
	"cost_cents" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siso_poc"."ai_poc_budget" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"label" text NOT NULL,
	"limit_cents" integer NOT NULL,
	"reserved_cents" integer DEFAULT 0 NOT NULL,
	"used_cents" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siso_poc"."ai_poc_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"input" text NOT NULL,
	"budget_id" uuid NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"result" text
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."ai_poc_attempt" ADD CONSTRAINT "ai_poc_attempt_run_fk" FOREIGN KEY ("run_id") REFERENCES "siso_poc"."ai_poc_run"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso_poc"."ai_poc_run" ADD CONSTRAINT "ai_poc_run_budget_fk" FOREIGN KEY ("budget_id") REFERENCES "siso_poc"."ai_poc_budget"("id") ON DELETE restrict ON UPDATE no action;