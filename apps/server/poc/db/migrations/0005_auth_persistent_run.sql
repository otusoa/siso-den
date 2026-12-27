CREATE TABLE "siso_poc"."auth_poc_run" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"result" text
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."auth_poc_run" ADD CONSTRAINT "auth_poc_run_actor_id_auth_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "siso_poc"."auth_user"("id") ON DELETE no action ON UPDATE no action;