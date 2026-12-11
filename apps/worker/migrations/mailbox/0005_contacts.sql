CREATE TABLE `contacts` (
	`address` text PRIMARY KEY NOT NULL,
	`name` text,
	`sent_count` integer DEFAULT 0 NOT NULL,
	`received_count` integer DEFAULT 0 NOT NULL,
	`last_at` integer NOT NULL
);
