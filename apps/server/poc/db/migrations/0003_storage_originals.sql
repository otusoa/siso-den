CREATE TABLE "siso_poc"."original_files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_id" integer NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."original_files" ADD CONSTRAINT "original_files_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "siso_poc"."sources"("id") ON DELETE restrict ON UPDATE no action;