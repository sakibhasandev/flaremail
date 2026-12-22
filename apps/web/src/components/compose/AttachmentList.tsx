// The files attached to the message being written.

import { FileText, X } from "../icons";
import type { ComposeAttachment } from "../../lib/compose";
import { formatBytes } from "../../lib/format";
import { IconButton } from "../ui";

/** The attachments under the message, each with its size and a button to remove it. */
export function AttachmentList({ attachments, onRemove }: { attachments: ComposeAttachment[]; onRemove: (a: ComposeAttachment) => void }) {
  return (
    <div className="flex flex-wrap gap-2 px-4 pb-3">
      {attachments.map((a) => (
        <span key={a.key} className="flex items-center gap-2 rounded-md border border-line py-1 pr-1 pl-2 text-[13px]">
          <FileText className="size-4 text-muted" />
          <span className="max-w-48 truncate">{a.filename}</span>
          <span className="text-xs text-muted">{formatBytes(a.size)}</span>
          <IconButton label={`Remove ${a.filename}`} className="size-6" onClick={() => onRemove(a)}>
            <X className="size-3.5" />
          </IconButton>
        </span>
      ))}
    </div>
  );
}
