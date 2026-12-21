CREATE TABLE `deliveries` (
	`key` text PRIMARY KEY NOT NULL,
	`message_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `folders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`role` text,
	`uid_validity` integer NOT NULL,
	`uid_next` integer DEFAULT 1 NOT NULL,
	`highest_modseq` integer DEFAULT 0 NOT NULL,
	`subscribed` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `folders_name_unique` ON `folders` (`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `folders_role_unique` ON `folders` (`role`);--> statement-breakpoint
CREATE TABLE `imported` (
	`key` text PRIMARY KEY NOT NULL,
	`message_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`folder_id` integer NOT NULL,
	`uid` integer NOT NULL,
	`modseq` integer NOT NULL,
	`seen` integer DEFAULT 0 NOT NULL,
	`answered` integer DEFAULT 0 NOT NULL,
	`flagged` integer DEFAULT 0 NOT NULL,
	`deleted` integer DEFAULT 0 NOT NULL,
	`draft` integer DEFAULT 0 NOT NULL,
	`keywords` text DEFAULT '[]' NOT NULL,
	`received_at` integer NOT NULL,
	`date` integer,
	`size` integer NOT NULL,
	`r2_key` text NOT NULL,
	`header` text NOT NULL,
	`structure` text NOT NULL,
	`envelope` text NOT NULL,
	`thread_id` text NOT NULL,
	`thread_subject` text DEFAULT '' NOT NULL,
	`message_id` text,
	`in_reply_to` text,
	`refs` text DEFAULT '[]' NOT NULL,
	`from_json` text,
	`to_json` text DEFAULT '[]' NOT NULL,
	`cc_json` text DEFAULT '[]' NOT NULL,
	`subject` text DEFAULT '' NOT NULL,
	`snippet` text DEFAULT '' NOT NULL,
	`has_attachments` integer DEFAULT 0 NOT NULL,
	`category` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `messages_id_unique` ON `messages` (`id`);--> statement-breakpoint
CREATE INDEX `messages_folder_time` ON `messages` (`folder_id`,"received_at" DESC,"seq" DESC);--> statement-breakpoint
CREATE INDEX `messages_folder_category` ON `messages` (`folder_id`,`category`,"received_at" DESC,"seq" DESC);--> statement-breakpoint
CREATE INDEX `messages_modseq` ON `messages` (`modseq`);--> statement-breakpoint
CREATE INDEX `messages_message_id` ON `messages` (`message_id`);--> statement-breakpoint
CREATE INDEX `messages_thread` ON `messages` (`thread_id`);--> statement-breakpoint
CREATE INDEX `messages_thread_subject` ON `messages` (`thread_subject`);--> statement-breakpoint
CREATE INDEX `messages_r2_key` ON `messages` (`r2_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `messages_folder_uid` ON `messages` (`folder_id`,`uid`);--> statement-breakpoint
CREATE TABLE `meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `outbound` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`idempotency_key` text,
	`subject` text NOT NULL,
	`state` text NOT NULL,
	`result` text,
	`sent_message_id` text,
	`original_message_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbound_idempotency_key_unique` ON `outbound` (`idempotency_key`);--> statement-breakpoint
CREATE TABLE `outbound_recipients` (
	`outbound_id` integer NOT NULL,
	`address` text NOT NULL,
	`status` text NOT NULL,
	`detail` text,
	PRIMARY KEY(`outbound_id`, `address`)
);
--> statement-breakpoint
CREATE TABLE `outbound_refs` (
	`cloudflare_message_id` text PRIMARY KEY NOT NULL,
	`outbound_id` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `removed` (
	`id` text NOT NULL,
	`folder_id` integer NOT NULL,
	`uid` integer NOT NULL,
	`modseq` integer NOT NULL,
	`removed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `removed_modseq` ON `removed` (`modseq`);--> statement-breakpoint
CREATE TABLE `sender_rules` (
	`pattern` text PRIMARY KEY NOT NULL,
	`action` text NOT NULL,
	`created_at` integer NOT NULL
);
