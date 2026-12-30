CREATE TABLE `filter_rules` (
	`id` text PRIMARY KEY NOT NULL,
	`position` integer NOT NULL,
	`conditions` text NOT NULL,
	`actions` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
