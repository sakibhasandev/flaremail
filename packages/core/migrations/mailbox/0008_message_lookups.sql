DROP INDEX `messages_message_id`;--> statement-breakpoint
CREATE INDEX `messages_message_folder` ON `messages` (`message_id`,`folder_id`);--> statement-breakpoint
CREATE INDEX `messages_in_reply_to` ON `messages` (`in_reply_to`);