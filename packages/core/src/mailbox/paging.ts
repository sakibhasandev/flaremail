// Pages of a mailbox's lists: how many rows, and the cursor that names where the next one starts.

import { badRequest } from "../lib/errors";

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 500;

/** How many rows a page of a list or a search holds: as many as asked, from 1 to MAX_PAGE. */
export function pageSize(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE);
}

export function encodeCursor(values: (string | number)[]): string {
  return btoa(JSON.stringify(values)).replace(/=+$/, "");
}

export function decodeCursor(cursor: string | undefined | null): (string | number)[] | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(atob(cursor)) as unknown;
    return Array.isArray(parsed) ? (parsed as (string | number)[]) : null;
  } catch {
    throw badRequest("Invalid cursor.");
  }
}
