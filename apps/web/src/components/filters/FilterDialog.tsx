// Making a filter, or changing one.

import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CATEGORIES, type ApplyFilterResult, type Category, type FilterRule, type Folder } from "@flaremail/api";
import { api, errorMessage } from "../../lib/api";
import { useDebounced } from "../../lib/debounce";
import { EMPTY_FILTER, filterFolders, filterForm, formActions, formConditions, messageCount, type FilterForm } from "../../lib/filters";
import { folderPathLabel, sortFolders } from "../../lib/format";
import { filterMatchesQuery, filtersQuery, keys, mbPath } from "../../lib/queries";
import { CATEGORY_META } from "../categories";
import { FolderDialog } from "../mail/FolderDialog";
import { Button, CheckboxControl, Dialog, ErrorBox, Field, Form, Input, Select, Spinner, useToast } from "../ui";

/** The value of the "New label…" choice under Move to. */
const NEW_LABEL = "new";

const checkClass = "flex w-fit cursor-pointer items-center gap-2 text-sm";

export function FilterDialog({
  mailboxId,
  folders,
  rule,
  like,
  open,
  onClose,
}: {
  mailboxId: string;
  folders: Folder[];
  /** The filter to change; a new one without it. */
  rule?: FilterRule | null;
  /** For a new filter: what its fields start with. */
  like?: Partial<FilterForm>;
  open: boolean;
  onClose: () => void;
}) {
  const [form, setForm] = useState<FilterForm>(EMPTY_FILTER);
  const [applyNow, setApplyNow] = useState(false);
  const [creatingLabel, setCreatingLabel] = useState(false);
  // Each opening starts afresh, so what was typed before Cancel does not come back.
  const [wasOpen, setWasOpen] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setForm(rule ? filterForm(rule) : { ...EMPTY_FILTER, ...like });
      setApplyNow(false);
    }
  }
  const set = (change: Partial<FilterForm>) => setForm((f) => ({ ...f, ...change }));

  const conditions = formConditions(form);
  const actions = formActions(form);
  const settled = useDebounced(conditions);
  const matches = useQuery({ ...filterMatchesQuery(mailboxId, settled), enabled: open && settled !== null, placeholderData: keepPreviousData });
  const count = conditions && settled ? matches.data : undefined;
  // A label deleted since the filter was made is not among the choices; another must be picked.
  const labelGone = form.folder !== "inbox" && !folders.some((f) => String(f.id) === form.folder);

  const close = () => {
    save.reset();
    onClose();
  };
  const save = useMutation({
    mutationFn: async () => {
      const path = `${mbPath(mailboxId)}/filters`;
      const body = { conditions, actions };
      const saved = rule
        ? await api<FilterRule>(`${path}/${rule.id}`, { method: "PATCH", body })
        : await api<FilterRule>(path, { method: "POST", body });
      if (!applyNow || !count) return null;
      try {
        return (await api<ApplyFilterResult>(`${path}/${saved.id}/apply`, { method: "POST" })).applied;
      } catch (err) {
        // The filter is saved: failing here would have a second try make it twice.
        toast.error(err);
        return null;
      }
    },
    onSuccess: (applied) => {
      const done = rule ? "Filter saved" : "Filter created";
      toast.info(applied === null ? `${done}.` : `${done}, and applied to ${messageCount(applied)}.`);
      void qc.invalidateQueries({ queryKey: applied === null ? filtersQuery(mailboxId).queryKey : keys.mailbox(mailboxId) });
      close();
    },
  });
  const ready = conditions !== null && actions !== null && !labelGone;

  return (
    <>
      <Dialog
        open={open}
        onClose={close}
        title={rule ? "Edit filter" : "New filter"}
        footer={
          <>
            <Button onClick={close}>Cancel</Button>
            <Button variant="primary" busy={save.isPending} disabled={!ready} onClick={() => save.mutate()}>
              {rule ? "Save" : "Create filter"}
            </Button>
          </>
        }
      >
        <Form
          className="flex flex-col gap-4"
          onSubmit={() => {
            if (ready && !save.isPending) save.mutate();
          }}
        >
          <Field label="From" hint="Addresses, whole domains such as @example.com, or names. Separate several with commas.">
            <Input value={form.from} onChange={(e) => set({ from: e.target.value })} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="To">
            <Input value={form.to} onChange={(e) => set({ to: e.target.value })} autoComplete="off" spellCheck={false} />
          </Field>
          <Field label="Subject">
            <Input value={form.subject} onChange={(e) => set({ subject: e.target.value })} autoComplete="off" />
          </Field>
          <Field label="Has the words" hint={'Whole words, in any order. Use "quotes" for a phrase, and OR between words when either will do.'}>
            <Input value={form.words} onChange={(e) => set({ words: e.target.value })} autoComplete="off" />
          </Field>
          <label className={checkClass}>
            <CheckboxControl checked={form.attachment} onCheckedChange={(attachment) => set({ attachment })} />
            Has an attachment
          </label>
          <p aria-live="polite" className="min-h-5 text-[13px] text-muted">
            {conditions === null ? (
              "Fill in at least one. A message must match all that you fill in."
            ) : matches.error ? (
              <span className="text-danger">{errorMessage(matches.error)}</span>
            ) : count === undefined ? (
              <Spinner />
            ) : count === 0 ? (
              "Nothing in your Inbox or Archive matches yet."
            ) : (
              `Matches ${messageCount(count)} in your Inbox and Archive.`
            )}
          </p>

          <div className="flex flex-col gap-4 border-t border-line pt-4">
            <Select
              label="Move to"
              value={labelGone ? null : form.folder}
              placeholder="Choose a label"
              hint={labelGone ? "The label this filter used was deleted. Choose another." : undefined}
              onValueChange={(folder) => (folder === NEW_LABEL ? setCreatingLabel(true) : set({ folder }))}
              items={[
                { value: "inbox", label: "Keep in Inbox" },
                ...sortFolders(filterFolders(folders)).map((f) => ({ value: String(f.id), label: folderPathLabel(f) })),
                { value: NEW_LABEL, label: "New label…" },
              ]}
            />
            <Select<Category | "primary" | "auto">
              label="Categorize as"
              value={form.category}
              onValueChange={(category) => set({ category })}
              items={[
                { value: "auto", label: "Choose for me" },
                ...(["primary", ...CATEGORIES] as const).map((c) => ({ value: c, label: CATEGORY_META[c].label })),
              ]}
            />
            <label className={checkClass}>
              <CheckboxControl checked={form.read} onCheckedChange={(read) => set({ read })} />
              Mark as read
            </label>
            <label className={checkClass}>
              <CheckboxControl checked={form.star} onCheckedChange={(star) => set({ star })} />
              Star it
            </label>
          </div>
          {count !== undefined && count > 0 && (
            <div className="border-t border-line pt-4">
              <label className={checkClass}>
                <CheckboxControl checked={applyNow} onCheckedChange={setApplyNow} />
                Also apply to the {messageCount(count)} that {count === 1 ? "matches" : "match"} now
              </label>
            </div>
          )}
          {/* Lets Enter in a field submit: the visible button is outside the form. */}
          <button type="submit" hidden />
        </Form>
        {save.error && <ErrorBox error={save.error} />}
      </Dialog>
      <FolderDialog
        mailboxId={mailboxId}
        folders={folders}
        open={creatingLabel}
        onClose={() => setCreatingLabel(false)}
        onCreated={(folder) => {
          // Among the choices at once, before the folders are read again.
          qc.setQueryData<Folder[]>(keys.folders(mailboxId), (old) => old && [...old, folder]);
          set({ folder: String(folder.id) });
        }}
      />
    </>
  );
}
