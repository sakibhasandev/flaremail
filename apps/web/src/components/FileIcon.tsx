// An icon for an attachment, shaped and colored by its kind of file, so a PDF,
// a photo and a spreadsheet can be told apart at a glance.

import {
  File,
  FileArchive,
  FileAudio,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
} from "./icons";
import { cx } from "./ui";

/** A file type's icon and color, from its MIME type or, failing that, its extension. */
function fileKind(type: string, filename: string): { Icon: typeof File; color: string } {
  const t = type.toLowerCase();
  const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  if (t === "application/pdf" || ext === "pdf") return { Icon: FileText, color: "text-red-500" };
  if (t.startsWith("image/")) return { Icon: FileImage, color: "text-rose-500" };
  if (t.startsWith("video/")) return { Icon: FileVideo, color: "text-red-500" };
  if (t.startsWith("audio/")) return { Icon: FileAudio, color: "text-violet-500" };
  if (/spreadsheet|excel|csv/.test(t) || ["csv", "xls", "xlsx", "ods", "numbers"].includes(ext)) {
    return { Icon: FileSpreadsheet, color: "text-green-600" };
  }
  if (/word|opendocument\.text|rtf/.test(t) || ["doc", "docx", "odt", "rtf", "pages"].includes(ext)) {
    return { Icon: FileText, color: "text-blue-500" };
  }
  if (/zip|compressed|x-tar|gzip|x-7z|rar/.test(t) || ["zip", "gz", "tgz", "7z", "rar"].includes(ext)) {
    return { Icon: FileArchive, color: "text-amber-500" };
  }
  return { Icon: File, color: "text-muted" };
}

export function FileIcon({ type, filename, className }: { type: string; filename: string; className?: string }) {
  const { Icon, color } = fileKind(type, filename);
  return <Icon aria-hidden className={cx("shrink-0", color, className ?? "size-4")} />;
}
