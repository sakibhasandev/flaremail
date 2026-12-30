// Request and response types for the flaremail HTTP API (`/v1`), one file for
// each part of it, and the rules that the server and the web inbox share.
//
// The Worker, the web inbox and any TypeScript client share these types.
// docs/api.md describes the endpoints that use them, and routes.ts lists them.

export * from "./common";
export * from "./people";
export * from "./domains";
export * from "./folders";
export * from "./messages";
export * from "./sending";
export * from "./senders";
export * from "./filters";
export * from "./contacts";
export * from "./search";
export * from "./ai";
export * from "./details";
export * from "./assistant";
export * from "./events";
export * from "./imports";
export * from "./setup";
export * from "./proxy";
export * from "./updates";
