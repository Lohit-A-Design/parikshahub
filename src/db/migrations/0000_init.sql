CREATE SCHEMA "allocation";
--> statement-breakpoint
CREATE SCHEMA "applications";
--> statement-breakpoint
CREATE SCHEMA "scoring";
--> statement-breakpoint
CREATE SEQUENCE "applications"."applicant_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 5000001 CACHE 1;--> statement-breakpoint
CREATE TABLE "allocation"."admit_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"version" integer NOT NULL,
	"run_id" integer NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"object_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"generated_at" timestamp with time zone,
	"invalid_reason" text,
	"replaced_by" uuid
);
--> statement-breakpoint
CREATE TABLE "allocation"."processed_messages" (
	"consumer" text NOT NULL,
	"message_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"stream" text NOT NULL,
	"type" text NOT NULL,
	"v" integer NOT NULL,
	"trace_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."allocation_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_id" text NOT NULL,
	"status" text NOT NULL,
	"input_hash" text,
	"result_hash" text,
	"candidate_count" integer,
	"allocated_count" integer,
	"unallocated" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "allocation_runs_request_id_unique" UNIQUE("request_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."answer_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"stage" text NOT NULL,
	"note" text,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "applications"."applicants" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"districts" text[] NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"fee_waiver" boolean DEFAULT false NOT NULL,
	"photo_version" integer DEFAULT 1 NOT NULL,
	"status" text NOT NULL,
	"applied_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "applications"."processed_messages" (
	"consumer" text NOT NULL,
	"message_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "applications"."outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"stream" text NOT NULL,
	"type" text NOT NULL,
	"v" integer NOT NULL,
	"trace_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."batch_sheets" (
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	CONSTRAINT "batch_sheets_batch_id_sheet_id_pk" PRIMARY KEY("batch_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."batches" (
	"id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"shift" integer NOT NULL,
	"expected" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "allocation"."candidates" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"districts" text[] NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"photo_version" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "allocation"."centres" (
	"id" text PRIMARY KEY NOT NULL,
	"district" text NOT NULL,
	"name" text NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor_seats" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	CONSTRAINT "centre_capacity" CHECK ("allocation"."centres"."capacity" > 0 AND "allocation"."centres"."ground_floor_seats" BETWEEN 0 AND "allocation"."centres"."capacity")
);
--> statement-breakpoint
CREATE TABLE "scoring"."key_items" (
	"key_id" integer NOT NULL,
	"q" integer NOT NULL,
	"correct" text[] NOT NULL,
	"dropped" boolean DEFAULT false NOT NULL,
	CONSTRAINT "key_items_key_id_q_pk" PRIMARY KEY("key_id","q")
);
--> statement-breakpoint
CREATE TABLE "scoring"."marks" (
	"normalisation_id" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"raw" numeric(7, 2) NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" numeric(8, 2) NOT NULL,
	CONSTRAINT "marks_normalisation_id_applicant_id_pk" PRIMARY KEY("normalisation_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."normalisations" (
	"id" serial PRIMARY KEY NOT NULL,
	"key_signature" text NOT NULL,
	"key_ids" jsonb NOT NULL,
	"stats" jsonb,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "normalisations_key_signature_unique" UNIQUE("key_signature")
);
--> statement-breakpoint
CREATE TABLE "applications"."payment_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"payment_id" uuid NOT NULL,
	"source" text NOT NULL,
	"report" text NOT NULL,
	"applied" boolean NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "applications"."payments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"amount" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_txn_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"captured_at" timestamp with time zone,
	CONSTRAINT "payments_applicant_id_unique" UNIQUE("applicant_id"),
	CONSTRAINT "payments_status" CHECK ("applications"."payments"."status" IN ('INITIATED','CAPTURED','FAILED'))
);
--> statement-breakpoint
CREATE TABLE "scoring"."scores" (
	"sheet_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"sheet_sha256" text NOT NULL,
	"raw" numeric(7, 2) NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"details" jsonb NOT NULL,
	"scored_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scores_sheet_id_key_id_pk" PRIMARY KEY("sheet_id","key_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."processed_messages" (
	"consumer" text NOT NULL,
	"message_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_messages_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "scoring"."outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"stream" text NOT NULL,
	"type" text NOT NULL,
	"v" integer NOT NULL,
	"trace_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "allocation"."seat_assignments" (
	"run_id" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor" boolean NOT NULL,
	"pref_rank" integer NOT NULL,
	CONSTRAINT "seat_assignments_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id"),
	CONSTRAINT "seat_within_capacity" CHECK ("allocation"."seat_assignments"."seat_no" BETWEEN 1 AND "allocation"."seat_assignments"."capacity"),
	CONSTRAINT "shift_valid" CHECK ("allocation"."seat_assignments"."shift" BETWEEN 1 AND 3)
);
--> statement-breakpoint
CREATE TABLE "scoring"."sheets" (
	"id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"upload_count" integer DEFAULT 1 NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "card_version_unique" ON "allocation"."admit_cards" USING btree ("applicant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_card" ON "allocation"."admit_cards" USING btree ("applicant_id") WHERE status <> 'INVALID';--> statement-breakpoint
CREATE INDEX "cards_pending" ON "allocation"."admit_cards" USING btree ("status");--> statement-breakpoint
CREATE INDEX "alloc_outbox_unpublished" ON "allocation"."outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "key_version_unique" ON "scoring"."answer_keys" USING btree ("shift","version");--> statement-breakpoint
CREATE INDEX "apps_outbox_unpublished" ON "applications"."outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE INDEX "scores_key" ON "scoring"."scores" USING btree ("key_id");--> statement-breakpoint
CREATE INDEX "scoring_outbox_unpublished" ON "scoring"."outbox" USING btree ("seq") WHERE published_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "seat_unique" ON "allocation"."seat_assignments" USING btree ("run_id","centre_id","shift","seat_no");--> statement-breakpoint
CREATE UNIQUE INDEX "one_sheet_per_candidate" ON "scoring"."sheets" USING btree ("applicant_id","shift");--> statement-breakpoint
CREATE INDEX "sheets_shift" ON "scoring"."sheets" USING btree ("shift");