CREATE TABLE "siso"."artifact_adoptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"artifact_id" uuid NOT NULL,
	"source_id" integer NOT NULL,
	"version" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "artifact_adoptions_artifact_unique" UNIQUE("artifact_id")
);
--> statement-breakpoint
CREATE TABLE "siso"."editorial_series" (
	"source_artifact_id" uuid PRIMARY KEY NOT NULL,
	"source_id" integer NOT NULL,
	"current_artifact_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso"."artifacts" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "siso"."artifacts" ADD COLUMN "parent_artifact_id" uuid;--> statement-breakpoint
ALTER TABLE "siso"."artifacts" ADD COLUMN "edited_by" text;--> statement-breakpoint
ALTER TABLE "siso"."artifact_adoptions" ADD CONSTRAINT "artifact_adoptions_artifact_id_artifacts_id_fk" FOREIGN KEY ("artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifact_adoptions" ADD CONSTRAINT "artifact_adoptions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "siso"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifact_adoptions" ADD CONSTRAINT "artifact_adoptions_created_by_auth_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifact_adoptions" ADD CONSTRAINT "artifact_adoptions_revision_fk" FOREIGN KEY ("source_id","version") REFERENCES "siso"."source_revisions"("source_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."editorial_series" ADD CONSTRAINT "editorial_series_source_artifact_id_artifacts_id_fk" FOREIGN KEY ("source_artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."editorial_series" ADD CONSTRAINT "editorial_series_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "siso"."sources"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."editorial_series" ADD CONSTRAINT "editorial_series_current_artifact_id_artifacts_id_fk" FOREIGN KEY ("current_artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifacts" ADD CONSTRAINT "artifacts_edited_by_auth_user_id_fk" FOREIGN KEY ("edited_by") REFERENCES "siso"."auth_user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "siso"."artifacts" ADD CONSTRAINT "artifacts_parent_artifact_fk" FOREIGN KEY ("parent_artifact_id") REFERENCES "siso"."artifacts"("id") ON DELETE restrict ON UPDATE no action;