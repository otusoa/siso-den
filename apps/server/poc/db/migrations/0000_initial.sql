CREATE TABLE "siso_poc"."revisions" (
	"source_id" integer NOT NULL,
	"version" integer NOT NULL,
	"body" text NOT NULL,
	"metadata" jsonb NOT NULL,
	CONSTRAINT "revisions_source_id_version_pk" PRIMARY KEY("source_id","version")
);
--> statement-breakpoint
CREATE TABLE "siso_poc"."sources" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "siso_poc"."sources_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"current_version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."revisions" ADD CONSTRAINT "revisions_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "siso_poc"."sources"("id") ON DELETE restrict ON UPDATE no action;