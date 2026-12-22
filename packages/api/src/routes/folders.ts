// Endpoints: folders.

import type { RouteDoc } from "./types";

export const FOLDER_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders",
    tag: "Folders",
    summary: "List folders",
    description:
      "Every folder, Inbox first, with its message counters (`total`, `unseen`) and its conversations (`threads`) as a list with `group=thread` counts them. The inbox also carries `categories`: message and unread counts for each category that has mail. All in one page.",
    access: "read",
    response: { type: "Page<Folder>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/folders",
    tag: "Folders",
    summary: "Create a folder",
    description:
      "`name` is the full path, with `/` between levels, such as `Projects/2026`; missing parents are created. Names are 1 to 255 characters, without control characters, `*` or `%`, and `INBOX` is reserved. `409` when the folder exists.",
    access: "manage",
    body: { type: "CreateFolderRequest" },
    response: { type: "Folder", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Get a folder",
    description: "One folder with its counters.",
    access: "read",
    response: { type: "Folder" },
  },
  {
    method: "PATCH",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Rename or subscribe to a folder",
    description:
      "Renaming moves the folders inside it too. The inbox cannot be renamed, and a folder cannot move inside itself. `409` when the new name is taken. `subscribed` is the folder's IMAP subscription.",
    access: "manage",
    body: { type: "UpdateFolderRequest" },
    response: { type: "Folder" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/folders/:folder",
    tag: "Folders",
    summary: "Delete a folder",
    description:
      "Deletes the folder and every message in it, permanently. `400` for role folders (Inbox, Drafts, Sent, Archive, Junk, Trash), and `409` while there are folders inside it.",
    access: "manage",
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/folders/:folder/empty",
    tag: "Folders",
    summary: "Empty Trash or Junk",
    description:
      "Deletes every message in the folder permanently, as Gmail's Empty Trash now does. Only for Trash and Junk: `400` for any other folder. A large folder is emptied in steps, each its own change, so live updates and IMAP see it shrink as it goes.",
    access: "manage",
    response: { type: "EmptyFolderResult" },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/folders/:folder/uids",
    tag: "Folders",
    summary: "List a folder's UIDs",
    description:
      "What IMAP SELECT needs: UIDVALIDITY, UIDNEXT, HIGHESTMODSEQ, counts, the first unseen UID, and every UID as an IMAP sequence set such as `1:40,42`.",
    access: "read",
    query: [
      {
        name: "removed_since",
        type: "integer",
        description:
          "A modseq: also return `removed`, the UIDs that left the folder after it (QRESYNC). `removed` is null when the modseq is older than the 30 days of removal records kept.",
      },
    ],
    response: { type: "FolderUids" },
  },

];
