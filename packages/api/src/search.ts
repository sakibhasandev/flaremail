// How a search is written and ordered.

/** How search results are ordered: newest first, or the best matches first. */
export type SearchSort = "newest" | "relevance";
export const SEARCH_SORTS: readonly SearchSort[] = ["newest", "relevance"];

/** One term of a search: a word or `"a phrase"`, on its own or after an operator, as in `from:ana`. */
export interface SearchTerm {
  /** What is before the colon, lower case, if anything, whether or not search has such an operator. */
  op?: string;
  /** The word, or the phrase without its quotes. */
  value: string;
  /** Whether the value is in quotes. */
  phrase: boolean;
  /** As written. */
  raw: string;
}

/** Splits a search into its terms, the same way for the server that runs it and the web inbox that edits and highlights it. */
export function searchTerms(q: string): SearchTerm[] {
  return [...q.matchAll(/(?:(\w+):)?(?:"([^"]*)"|(\S+))/g)].map((m) => ({
    op: m[1]?.toLowerCase(),
    value: m[2] ?? m[3] ?? "",
    phrase: m[2] !== undefined,
    raw: m[0],
  }));
}
