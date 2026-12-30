// Making a label, or renaming one.

import { useState } from "react";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Folder } from "@flaremail/api";
import { keys, mbPath } from "../../lib/queries";
import { api } from "../../lib/api";
import { findFolder, folderSlug, STARRED } from "../../lib/format";
import { Button, Dialog, Field, Form, Input, useConfirm, useToast, ErrorBox } from "../ui";

export function FolderDialog({
  mailboxId,
  folders,
  folder,
  open,
  onClose,
  onCreated,
}: {
  mailboxId: string;
  folders: Folder[];
  folder?: Folder | null;
  open: boolean;
  onClose: () => void;
  /** Given a new label once it is made. */
  onCreated?: (folder: Folder) => void;
}) {
  const [name, setName] = useState("");
  const [deleteBlocked, setDeleteBlocked] = useState(false);
  // The opening the form shows: false while closed, null for a new label. Each opening starts
  // afresh, so reopening after Cancel does not bring back what was typed.
  const [shownFor, setShownFor] = useState<Folder | null | false>(false);
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const params = useParams({ strict: false });
  const current = params.folder;
  const target = open ? (folder ?? null) : false;
  if (shownFor !== target) {
    setShownFor(target);
    if (target !== false) {
      setName(target?.name ?? "");
      setDeleteBlocked(false);
    }
  }
  const close = () => {
    save.reset();
    remove.reset();
    onClose();
  };
  const done = () => {
    void qc.invalidateQueries({ queryKey: keys.folders(mailboxId) });
    close();
  };
  // The URL holds a folder's name, so a rename moves the open folder to its new URL. The
  // folders inside it are renamed too. The cache takes the new names before the move, as the
  // route checks the slug against it.
  const renamed = (from: string, to: string) => {
    const rename = (n: string) => (n === from ? to : n.startsWith(`${from}/`) ? to + n.slice(from.length) : n);
    qc.setQueryData<Folder[]>(keys.folders(mailboxId), (old) => old?.map((f) => ({ ...f, name: rename(f.name) })));
    const viewing = current ? findFolder(folders, current) : undefined;
    if (!viewing || viewing.role || viewing.id === STARRED.id || rename(viewing.name) === viewing.name) return;
    const slug = folderSlug({ ...viewing, name: rename(viewing.name) });
    if (params.messageId) {
      void navigate({ to: "/$mailboxId/$folder/$messageId", params: { mailboxId, folder: slug, messageId: params.messageId }, search: (prev) => prev, replace: true });
    } else {
      void navigate({ to: "/$mailboxId/$folder", params: { mailboxId, folder: slug }, search: (prev) => prev, replace: true });
    }
  };
  const save = useMutation({
    mutationFn: () =>
      folder
        ? api<Folder>(`${mbPath(mailboxId)}/folders/${folder.id}`, { method: "PATCH", body: { name: name.trim() } })
        : api<Folder>(`${mbPath(mailboxId)}/folders`, { method: "POST", body: { name: name.trim() } }),
    onSuccess: (saved) => {
      if (folder && saved.name !== folder.name) renamed(folder.name, saved.name);
      if (!folder) onCreated?.(saved);
      done();
    },
  });
  const remove = useMutation({
    mutationFn: () => api(`${mbPath(mailboxId)}/folders/${folder!.id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.info(`Deleted the label "${folder!.name}".`);
      if (current === folderSlug(folder!)) void navigate({ to: "/$mailboxId/$folder", params: { mailboxId, folder: "inbox" } });
      done();
    },
  });
  const clean = name.trim();
  const problem = labelNameProblem(clean, folders, folder);
  const hasLabelsInside = !!folder && folders.some((f) => f.name.startsWith(`${folder.name}/`));
  return (
    <Dialog
      open={open}
      onClose={close}
      title={folder ? "Edit label" : "New label"}
      footer={
        <>
          {folder && (
            <Button
              variant="danger"
              className="mr-auto"
              busy={remove.isPending}
              onClick={async () => {
                if (hasLabelsInside) {
                  setDeleteBlocked(true);
                  return;
                }
                const ok = await confirm({
                  title: `Delete the label "${folder.name}"?`,
                  description: "Every message with this label is deleted too. This cannot be undone.",
                  confirmLabel: "Delete label",
                  danger: true,
                });
                if (ok) remove.mutate();
              }}
            >
              Delete
            </Button>
          )}
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            busy={save.isPending}
            disabled={!clean || !!problem || clean === folder?.name}
            onClick={() => save.mutate()}
          >
            {folder ? "Save" : "Create"}
          </Button>
        </>
      }
    >
      <Form
        onSubmit={() => {
          if (clean && !problem && clean !== folder?.name) save.mutate();
        }}
      >
        <Field
          label="Label name"
          hint="Use / for a label inside another, such as Projects/2026."
          error={problem}
        >
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={255} />
        </Field>
      </Form>
      {save.error && <ErrorBox error={save.error} />}
      {remove.error && <ErrorBox error={remove.error} />}
      {deleteBlocked && <ErrorBox error={new Error("Delete or move the labels inside this one first.")} />}
    </Dialog>
  );
}

/** The server's rules for a label name, said in the dialog's words: its own messages speak of folders. */
function labelNameProblem(clean: string, folders: Folder[], folder?: Folder | null): string | undefined {
  if (!clean) return undefined;
  if (folders.some((f) => f.name.toLowerCase() === clean.toLowerCase() && f.id !== folder?.id)) return "A label with this name already exists.";
  if (/^inbox(\/|$)/i.test(clean)) return "Inbox is taken. Choose another name.";
  if (/[\x00-\x1f\x7f*%]/.test(clean)) return "Label names can't contain * or %.";
  if (clean.startsWith("/") || clean.endsWith("/") || clean.includes("//")) return "Use / only between two names, such as Projects/2026.";
  if (folder && clean.startsWith(`${folder.name}/`)) return "A label can't go inside itself.";
  return undefined;
}
