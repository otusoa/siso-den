CREATE TABLE "siso_poc"."ai_poc_artifact" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid,
	"input_version" integer NOT NULL,
	"seq" integer NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."ai_poc_attempt" ADD COLUMN "result" text;--> statement-breakpoint
ALTER TABLE "siso_poc"."ai_poc_run" ADD COLUMN "input_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "siso_poc"."ai_poc_artifact" ADD CONSTRAINT "ai_poc_artifact_run_fk" FOREIGN KEY ("run_id") REFERENCES "siso_poc"."ai_poc_run"("id") ON DELETE set null ON UPDATE no action;