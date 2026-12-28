create table "note" ("note_id" uuid primary key default gen_random_uuid(), "title" text not null unique, "is_test" boolean not null default false);
