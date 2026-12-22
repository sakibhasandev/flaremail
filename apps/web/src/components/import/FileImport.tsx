// Importing from export files, which the browser reads and uploads.

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { FileArchive } from "../icons";
import { importFiles, type FileImportProgress } from "../../lib/fileImport";
import { formatBytes } from "../../lib/format";
import { keys } from "../../lib/queries";
import { Button, Card, ErrorBox, Field, IconTile, Input, Notice, Section, Select, cx } from "../ui";
import { count, ProgressBar } from "./progress";

type Where = "inbox" | "archive" | "sent" | "named";

type FileImportState = "idle" | "running" | "done" | "stopped" | "failed";

function baseName(fileName: string): string {
  return fileName.replace(/\.(mbox|mbx|eml)$/i, "").trim();
}

export function FileImport({ mailboxId }: { mailboxId: string }) {
  const [files, setFiles] = useState<File[]>([]);
  const [where, setWhere] = useState<Where>("inbox");
  const [folderName, setFolderName] = useState("");
  const [progress, setProgress] = useState<FileImportProgress | null>(null);
  const [state, setState] = useState<FileImportState>("idle");
  const [error, setError] = useState<unknown>(null);
  const [dragging, setDragging] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();

  // Ask before leaving while files upload, and stop when this page goes away.
  useEffect(() => {
    if (state !== "running") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state]);
  useEffect(() => () => abort.current?.abort(), []);

  const choose = (list: FileList | null) => {
    const picked = [...(list ?? [])];
    if (picked.length === 0) return;
    setFiles(picked);
    setFolderName(picked.length === 1 ? baseName(picked[0]!.name) : "");
    setState("idle");
    setProgress(null);
    setError(null);
  };

  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setState("running");
    setError(null);
    try {
      const final = await importFiles({
        mailboxId,
        files,
        target: where === "named" ? { folder_name: folderName.trim() } : { folder: where },
        signal: controller.signal,
        onProgress: setProgress,
      });
      setProgress(final);
      setState(controller.signal.aborted ? "stopped" : "done");
    } catch (err) {
      if (controller.signal.aborted) {
        setState("stopped");
      } else {
        setError(err);
        setState("failed");
      }
    } finally {
      void qc.invalidateQueries({ queryKey: keys.mailbox(mailboxId) });
    }
  };

  const running = state === "running";
  const total = files.reduce((n, f) => n + f.size, 0);

  return (
    <Section
      title="From a file"
      description="Import an .mbox or .eml file, such as a Google Takeout export of Gmail, a mailbox exported from Apple Mail (Mailbox, Export Mailbox) or a Thunderbird folder file."
    >
      <Card
        className={cx("p-4 transition-colors", dragging && "border-accent bg-accent-soft/40")}
      >
        <div
          className="flex flex-col gap-4"
          onDragOver={(e) => {
            if (running) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!running) choose(e.dataTransfer.files);
          }}
        >
          <div className="flex flex-wrap items-center gap-3">
            <IconTile tone="neutral">
              <FileArchive />
            </IconTile>
            <div className="min-w-0 flex-1 text-sm">
              {files.length === 0 ? (
                <span className="text-muted">Choose files, or drop them here.</span>
              ) : (
                <>
                  <span className="font-medium break-all">
                    {files.length === 1 ? files[0]!.name : `${files.length} files`}
                  </span>
                  <span className="block text-[13px] text-muted">{formatBytes(total)}</span>
                </>
              )}
            </div>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                choose(e.target.files);
                e.target.value = "";
              }}
            />
            <Button disabled={running} onClick={() => input.current?.click()}>
              {files.length ? "Choose other files" : "Choose files"}
            </Button>
          </div>

          {files.length > 0 && (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <Select
                  label="Put messages in"
                  hint="Messages from Google Takeout keep their Gmail label instead."
                  disabled={running}
                  value={where}
                  onValueChange={setWhere}
                  items={[
                    { value: "inbox", label: "Inbox" },
                    { value: "archive", label: "Archive" },
                    { value: "sent", label: "Sent" },
                    { value: "named", label: "A label named…" },
                  ]}
                />
                {where === "named" && (
                  <Field label="Label name" hint="Created if it doesn't exist. Use / for a label inside another.">
                    <Input value={folderName} disabled={running} onChange={(e) => setFolderName(e.target.value)} maxLength={255} />
                  </Field>
                )}
              </div>

              {progress && <FileProgress progress={progress} running={running} />}
              {state === "done" && <Notice tone="ok">Import finished.</Notice>}
              {state === "stopped" && (
                <Notice>Stopped. Choose the same file again to continue where it stopped.</Notice>
              )}
              {state === "failed" && <ErrorBox error={error} title="The import stopped" />}

              <FileImportFooter
                state={state}
                startDisabled={where === "named" && folderName.trim() === ""}
                onStop={() => abort.current?.abort()}
                onStart={() => void run()}
              />
            </>
          )}
        </div>
      </Card>
    </Section>
  );
}

/** A file import's progress: a bar while it runs, and what it has read and imported. */
function FileProgress({ progress, running }: { progress: FileImportProgress; running: boolean }) {
  const percent = progress.bytesTotal > 0 ? Math.round((progress.bytesRead / progress.bytesTotal) * 100) : 0;
  return (
    <div className="flex flex-col gap-2">
      {running && <ProgressBar value={percent} label="Importing files" />}
      <p className="text-[13px] text-muted">
        {[
          running && progress.fileCount > 1 && `File ${progress.fileIndex + 1} of ${progress.fileCount}`,
          running && `${formatBytes(progress.bytesRead)} of ${formatBytes(progress.bytesTotal)} read`,
          `${count(progress.imported)} imported`,
          progress.duplicates > 0 && `${count(progress.duplicates)} already here`,
          progress.skipped > 0 && `${count(progress.skipped)} skipped`,
          progress.resumed > 0 && `${count(progress.resumed)} done in an earlier try`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}

/** Under a file import: what to expect, and Stop while it runs, or Start (Continue after it stopped) until it is done. */
function FileImportFooter({
  state,
  startDisabled,
  onStop,
  onStart,
}: {
  state: FileImportState;
  startDisabled: boolean;
  onStop: () => void;
  onStart: () => void;
}) {
  const running = state === "running";
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs text-muted">
        {running
          ? "Keep this page open while the files upload."
          : "Your browser reads the file and uploads it message by message. Keep this page open until it finishes."}
      </p>
      {running ? (
        <Button variant="danger" onClick={onStop}>
          Stop
        </Button>
      ) : (
        state !== "done" && (
          <Button variant="primary" disabled={startDisabled} onClick={onStart}>
            {state === "stopped" || state === "failed" ? "Continue import" : "Start import"}
          </Button>
        )
      )}
    </div>
  );
}
