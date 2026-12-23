// Choosing a mailbox's picture, in its settings and in Admin.

import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Mailbox } from "@flaremail/api";
import { api } from "../lib/api";
import { makePicture } from "../lib/pictures";
import { keys, mbPath, useRefreshAdmin } from "../lib/queries";
import { Avatar, Button, useToast } from "./ui";

/** A mailbox's picture, or its initial, with buttons that change it at once. */
export function MailboxPicture({ mailbox }: { mailbox: Pick<Mailbox, "id" | "display_name" | "picture"> }) {
  const input = useRef<HTMLInputElement>(null);
  const qc = useQueryClient();
  const refreshAdmin = useRefreshAdmin();
  const toast = useToast();
  const path = `${mbPath(mailbox.id)}/picture`;
  const done = {
    onSuccess: () => {
      refreshAdmin();
      // Its own mail shows it too.
      void qc.invalidateQueries({ queryKey: keys.mailbox(mailbox.id) });
    },
    onError: (err: unknown) => toast.error(err),
  };
  const upload = useMutation({
    mutationFn: async (file: File) => api<Mailbox>(path, { method: "PUT", body: await makePicture(file) }),
    ...done,
  });
  const remove = useMutation({ mutationFn: () => api(path, { method: "DELETE" }), ...done });
  const busy = upload.isPending || remove.isPending;
  return (
    <div className="flex items-center gap-4">
      <Avatar name={mailbox.display_name} picture={mailbox.picture} size="lg" />
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button size="sm" busy={upload.isPending} disabled={busy} onClick={() => input.current?.click()}>
            {mailbox.picture ? "Change picture" : "Upload picture"}
          </Button>
          {mailbox.picture && (
            <Button size="sm" variant="ghost" busy={remove.isPending} disabled={busy} onClick={() => remove.mutate()}>
              Remove
            </Button>
          )}
        </div>
        <p className="text-xs text-muted">Shows the middle of the image. People on this flaremail see it on mail from this mailbox.</p>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/*"
        hidden
        // A dialog starts on its first text field, which this is not.
        aria-hidden="true"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) upload.mutate(file);
        }}
      />
    </div>
  );
}
