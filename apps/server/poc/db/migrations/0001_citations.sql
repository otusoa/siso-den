CREATE TABLE "siso_poc"."citations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "siso_poc"."citations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_id" integer NOT NULL,
	"version" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "siso_poc"."citations" ADD CONSTRAINT "citations_revision_fk" FOREIGN KEY ("source_id","version") REFERENCES "siso_poc"."revisions"("source_id","version") ON DELETE restrict ON UPDATE no action;