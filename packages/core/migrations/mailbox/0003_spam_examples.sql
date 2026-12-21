CREATE TABLE `spam_examples` (
	`message_id` text PRIMARY KEY NOT NULL,
	`label` text NOT NULL,
	`labeled_at` integer NOT NULL,
	`model` text,
	`vector` blob
);
