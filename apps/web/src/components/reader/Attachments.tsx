// A message's attachments.

import { useState } from "react";
import { Download, Paperclip } from "../icons";
import type { AttachmentInfo } from "@flaremail/api";
import { formatBytes } from "../../lib/format";
import { FileIcon } from "../FileIcon";

const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

/** A message's attachments, with a preview of each picture unless `previews` is false, as for spam. */
export function Attachments({ base, attachments, previews = true }: { base: string; attachments: AttachmentInfo[]; previews?: boolean }) {
  return (
    <div className="mt-4 border-t border-line pt-3">
      <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted">
        <Paperclip className="size-3.5" /> {attachments.length} attachment{attachments.length === 1 ? "" : "s"}
      </p>
      <div className="flex flex-wrap gap-2">
        {attachments.map((a) => (
          <a
            key={a.index}
            href={`${base}/attachments/${a.index}`}
            download={a.filename ?? true}
            className="group flex w-52 items-center gap-2.5 rounded-md border border-line p-2 hover:bg-subtle"
          >
            <AttachmentThumb
              src={previews && PREVIEWABLE.has(a.content_type.toLowerCase()) ? `${base}/attachments/${a.index}?inline=1` : undefined}
              type={a.content_type}
              filename={a.filename ?? ""}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{a.filename ?? "attachment"}</span>
              <span className="block text-xs text-muted">{formatBytes(a.size)}</span>
            </span>
            <Download className="size-4 shrink-0 text-muted opacity-0 group-hover:opacity-100" />
          </a>
        ))}
      </div>
    </div>
  );
}

/** A picture's preview, or its file type's icon when there is none or it does not load. */
function AttachmentThumb({ src, type, filename }: { src?: string; type: string; filename: string }) {
  const [failed, setFailed] = useState(false);
  if (src && !failed) {
    return <img src={src} alt="" onError={() => setFailed(true)} className="size-10 shrink-0 rounded object-cover" loading="lazy" />;
  }
  return (
    <span className="flex size-10 shrink-0 items-center justify-center rounded bg-subtle">
      <FileIcon type={type} filename={filename} className="size-5" />
    </span>
  );
}
