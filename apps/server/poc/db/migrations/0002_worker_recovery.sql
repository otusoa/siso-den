CREATE TABLE "siso_poc"."recovery_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"result" text
);
