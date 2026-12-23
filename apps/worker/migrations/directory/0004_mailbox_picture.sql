ALTER TABLE `mailboxes` ADD `picture` text;--> statement-breakpoint
CREATE UNIQUE INDEX `mailboxes_picture` ON `mailboxes` (`picture`);