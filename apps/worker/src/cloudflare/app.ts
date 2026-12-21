import { createApp } from "@flaremail/core/engine";
import { cloudflareRoutes } from "./routes";

/** The HTTP app of a deployment on Cloudflare. */
export const app = createApp(cloudflareRoutes);
