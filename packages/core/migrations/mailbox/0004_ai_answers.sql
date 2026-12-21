CREATE TABLE `ai_answers` (
	`kind` text NOT NULL,
	`key` text NOT NULL,
	`covers` text NOT NULL,
	`content` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`kind`, `key`)
);
--> statement-breakpoint
CREATE INDEX `ai_answers_created` ON `ai_answers` (`created_at`);