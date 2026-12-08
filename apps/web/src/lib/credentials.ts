// Creating and deleting what Settings lists as credentials: API keys, app
// passwords and webhooks. Every change refetches all three (keys.credentials).

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "../components/ui";
import { api } from "./api";
import { keys } from "./queries";

type Collection = "api-keys" | "app-passwords" | "webhooks";

/** Creates one from what `body` returns when it runs. */
export function useCreateCredential<T>(collection: Collection, body: () => unknown) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<T>(`/v1/${collection}`, { method: "POST", body: body() }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.credentials }),
  });
}

/** Deletes one by ID, and says `done` afterwards when given. */
export function useDeleteCredential(collection: Collection, done?: string) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (id: string) => api(`/v1/${collection}/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      if (done) toast.info(done);
      void qc.invalidateQueries({ queryKey: keys.credentials });
    },
    onError: (e) => toast.error(e),
  });
}
