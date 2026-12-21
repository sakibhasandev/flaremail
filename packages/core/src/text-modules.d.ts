// Files the Worker bundles as text (the "rules" in wrangler.jsonc).

declare module "*.yml" {
  const text: string;
  export default text;
}
