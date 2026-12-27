ALTER TABLE "siso"."runs" ADD COLUMN "original_file_id" uuid;--> statement-breakpoint
ALTER TABLE "siso"."runs" ADD COLUMN "page_from" integer;--> statement-breakpoint
ALTER TABLE "siso"."runs" ADD COLUMN "page_to" integer;--> statement-breakpoint
ALTER TABLE "siso"."runs" ADD CONSTRAINT "runs_original_file_id_original_files_id_fk" FOREIGN KEY ("original_file_id") REFERENCES "siso"."original_files"("id") ON DELETE restrict ON UPDATE no action;