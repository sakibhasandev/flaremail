import { createApp } from "../engine";
import { cloudflareRoutes } from "./routes";

/** The HTTP app of a deployment on Cloudflare. */
export const app = createApp(cloudflareRoutes);
