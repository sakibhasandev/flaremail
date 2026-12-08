// The directory database (D1), through Drizzle.

import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "./schema";

export type Db = DrizzleD1Database<typeof schema>;

const instances = new WeakMap<D1Database, Db>();

/** The Drizzle client for `env.DB`, made once per binding. */
export function db(env: { DB: D1Database }): Db {
  let client = instances.get(env.DB);
  if (!client) {
    client = drizzle(env.DB, { schema });
    instances.set(env.DB, client);
  }
  return client;
}
