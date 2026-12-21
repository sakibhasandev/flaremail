ALTER TABLE `messages` ADD `ai` text;--> statement-breakpoint
CREATE INDEX `outbound_recipients_address` ON `outbound_recipients` (`address`);