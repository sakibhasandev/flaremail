# Contributing to flaremail

Thanks for helping. This guide covers the rules every change follows, running flaremail on your machine, how the code is laid out, and how to send a change.

The [README](README.md) is the guide for people who run flaremail. [docs/system-design.md](docs/system-design.md) explains how it works and why; read its first three sections before a larger change.

## Ways to help

- **Report a bug.** Open an [issue](https://github.com/sakibhasandev/flaremail/issues) with what you did, what you expected, and what happened instead. Include the version (**Admin → Overview**), and say whether the web inbox, a mail app through the proxy, or the API was involved. Leave out tokens, app passwords and real addresses.
- **Suggest a feature.** Open an issue first, and describe the problem it solves. flaremail has a few hard rules (below), so it pays to agree on an approach before you write code.
- **Fix something.** A small, clear fix can go straight to a pull request.
- **Improve the docs.** The README is written for people who are not developers, so keep it plain. See [Writing docs](#writing-docs).

**Security problems:** please don't open a public issue. Report them privately, as the [security policy](SECURITY.md) describes.

Everyone who takes part follows the [code of conduct](CODE_OF_CONDUCT.md).

## Rules every change follows

1. **Mail and user data stay in the owner's Cloudflare account.** flaremail is software, not a service. Don't add a central server, or a third-party service that mail, addresses or settings pass through. The one central service is the install counter ([apps/counter](apps/counter/README.md)), which receives a random ID and a version and nothing more. Ask in an issue before sending anything else from deployments.
2. **Setup needs no dashboard steps.** flaremail configures Cloudflare itself, through the API, with the token the owner deployed with (`FLAREMAIL_CF_API_TOKEN`). A feature that needs new Cloudflare configuration does it the same way, as a step that says why it failed and can run again. If it needs a new token permission:
   - Add it in all four places that list them: `TOKEN_PERMISSIONS` in [apps/web/src/lib/onboarding.ts](apps/web/src/lib/onboarding.ts), the token link in the `cloudflare.bindings` description in [package.json](package.json), and the token link and the permissions table in the README.
   - Existing deployments have a token without it, so the feature must say which permission to add when it is missing, as search by meaning does for Vectorize (`checkVectorize`).
3. **AI features follow [the AI rules](docs/ai-features.md#1-rules-every-ai-feature-follows).** Each is opt-in per mailbox and starts off, and admins turn it on, not mailbox users. It fails open: when Workers AI is slow or down, mail is delivered as if the feature were off. A model only ever adds caution, and nothing it suggests is sent, saved or acted on until a person confirms it.
4. **Copies update to releases, and may skip some.** A migration must work on the data any earlier release left, and `main` must always deploy as it is ([design, section 10.4](docs/system-design.md#104-updates)).
5. **The web inbox follows Gmail.** When unsure how something should look or behave, do what Gmail does, with flaremail's own branding.
6. **Only `cloudflare/` knows Cloudflare.** The rest of the Worker reaches storage, queues, sending, sign-in and AI through a `Platform`, so that flaremail can run somewhere else one day ([below](#the-platform)).
7. **The web inbox, mail apps and the API share one mail store.** All three go through the same Worker API. A change to how mail is stored or flagged should make sense in all three: where IMAP has a standard keyword for something, such as `$Junk`, mail apps should see it.

## What you need

- Node.js 22 or later.
- pnpm, the version under `devEngines` in [package.json](package.json).
- Go 1.27 or later, for the proxy.
- Docker, only to build the proxy's image.

A Cloudflare account is not needed for most work: `pnpm dev` runs everything locally, and the tests never reach Cloudflare.

## Run it locally

```sh
pnpm install
pnpm --filter @flaremail/worker db:migrate:local
pnpm dev
```

`pnpm dev` starts two things:

- **The Worker** at http://localhost:8787. It serves the API and the last build of the web inbox (`apps/web/dist`); run `pnpm build` to refresh that build.
- **The web inbox on Vite** at http://localhost:5173, with live reload. It passes API calls to the Worker. Use this one while you work on the inbox.

Locally, `localhost` is the web hostname and you are signed in as `owner@example.com` without Cloudflare Access (`DEV_AUTH_EMAIL`, which only works on `localhost`). `127.0.0.1:8787` acts as the API hostname, where API keys work.

Local data (the database, mailboxes and stored mail) lives under `.wrangler/state`. Delete that folder to start over, then run the migrate command again.

Most work needs no secrets. When you need one, such as the API token for search by meaning, copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`, which git ignores, and fill it in.

### Try setup from the start

Run `pnpm dev:setup`. It builds the web inbox and starts a second Worker on http://localhost:8788 with an empty database of its own, pointed at a stand-in for the Cloudflare API ([scripts/dev-cloudflare.mjs](scripts/dev-cloudflare.mjs)) that logs what setup would change in a real account. Nothing reaches Cloudflare.

Paste `local-setup-token` as the token, pick the zone `flaremail.localhost`, and keep `owner@example.com` as your sign-in address. Afterwards the inbox opens at http://webmail.flaremail.localhost:8788 (browsers send names under `.localhost` to your machine). Each run starts over, and `pnpm dev` and its data are left alone.

### Deliver a test message

```sh
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=bob@example.org&to=alice@example.com" \
  --data-binary @message.eml
```

Mail sent locally is written as `.eml` files under `.wrangler/tmp/`, not delivered.

### Try the AI features

Workers AI, which the AI features use, has no local version. `pnpm dev` runs the Worker with `--local`, so it needs no Cloudflare login, and every AI feature acts as if it were off.

To try them, run the Worker with `pnpm --filter @flaremail/worker dev:ai` instead, signed in with `npx wrangler login`, and with `CLOUDFLARE_ACCOUNT_ID` set when the login reaches several accounts. Its model calls are made in, and billed to, that account. Turn the features on for a mailbox under **Admin → Mailboxes**.

Search by meaning also needs `FLAREMAIL_CF_API_TOKEN` in `.dev.vars`, with **Vectorize: Edit**, because it makes a real Vectorize index in that account for each mailbox that turns it on. Turning it off deletes the index.

## Commands

| Command | Does |
| --- | --- |
| `pnpm dev` | The Worker on :8787 and the web inbox on :5173. |
| `pnpm dev:setup` | A fresh local Worker on :8788 for trying setup, with a stand-in Cloudflare API. |
| `pnpm test` | Worker tests in the Workers runtime (`apps/worker/test`), flaremail in Node (`packages/core/test`), the web inbox's unit tests, and the update script's tests (`scripts`). |
| `pnpm check-types` | Type-checks every package. |
| `pnpm lint` | Lints every package with oxlint ([.oxlintrc.json](.oxlintrc.json)). |
| `pnpm build` | Builds the web inbox into `apps/web/dist`, which the Worker serves, and the API reference into `apps/web/dist/docs`. |
| `pnpm --filter @flaremail/web dev:docs` | The API reference on Vite, while you change the endpoints in `packages/api/src/routes`. |
| `pnpm --filter @flaremail/core db:generate` | Writes migrations after a schema change ([below](#database-schemas)). |
| `pnpm --filter @flaremail/worker types` | Regenerates `apps/worker/worker-configuration.d.ts` after a binding changes in `wrangler.jsonc`. |
| `cd apps/proxy && go test ./...` | The proxy's tests. |

The repository is a pnpm and Turborepo workspace, and the root commands run each package's task through Turborepo. Before changing [turbo.json](turbo.json), read the installed version's docs in `node_modules/turbo/docs`: its configuration differs between versions.

## Layout

```text
apps/
  worker/   flaremail on Cloudflare
    src/index.ts            the Worker's entry: hands what Cloudflare calls it with to packages/core
    src/cloudflare/         the services packages/core asks for, its Durable Objects, and setup
    migrations/directory/   D1 migrations, from the schema in packages/core
    test/                   tests of the Worker and of packages/core, in the Workers runtime
  web/      the web inbox: React, TanStack Router and TanStack Query, built by Vite
    src/routes/       one file per page (TanStack Router file routes)
    src/components/   what pages are made of: a folder for each part of the inbox (list/, reader/, compose/,
                      assistant/, mail/, import/, onboarding/), and ui/, the building blocks all of them use
    src/lib/          the inbox's logic, with its unit tests beside it
    docs/             the API reference at /docs/ (Scalar), and the OpenAPI document it shows
  proxy/    IMAP, POP3 and SMTP proxy in Go, shipped as a container
  counter/  the install counter at flaremail.sakibhasan.dev, run by the maintainer; not part of a deployment
packages/
  core/     flaremail itself, whatever runs it: receiving, sending, mailboxes, imports, HTTP API
    src/engine.ts           its entry points
    src/platform/           the services it needs from what runs it, as interfaces
    src/mailbox/            one mailbox: mailbox.ts is what callers can ask of it, the other files its parts
    src/http/routes/        the HTTP API's endpoints, a file for each part of it
    src/ai/                 AI features; model names in models.ts, calls through run.ts
    migrations/mailbox/     each mailbox object's migrations, from src/mailbox/schema.ts
    test/                   a platform for tests that is not Cloudflare, and flaremail running on it in Node
  api/      API request and response types and the rules shared by the server and the web inbox,
            and the list of endpoints that the API reference is built from
    src/index.ts            exports the types, from a file for each part of the API
    src/routes.ts           the list of endpoints, from the files in src/routes/
docs/
  system-design.md   how and why
  api.md             HTTP API reference
  ai-features.md     the AI features: rules, model tests, what is built and what is planned
scripts/
  dev-setup.mjs, dev-cloudflare.mjs   pnpm dev:setup and its stand-in Cloudflare API
  check-d1-baseline.mjs               stops a deploy onto a database too old to upgrade
  update-from-upstream.sh             updates a copy of flaremail; .github/workflows/update.yml runs it daily
  update-from-upstream.test.mjs       its tests, on small stand-in repositories
  release.mjs                         pnpm release: sets the version, commits and tags a release
.github/workflows/flaremail-ci.yml   checks pull requests and main
github/workflows/update.yml   the update workflow again, for copies: the Deploy button leaves .github out
wrangler.jsonc       the Worker's configuration, at the root so the Deploy button can build the whole workspace
```

## Making common changes

### Database schemas

- There are two kinds of database. The **directory** is one D1 database for the whole deployment ([packages/core/src/directory/schema.ts](packages/core/src/directory/schema.ts)). Each **mailbox** is an object, a Durable Object on Cloudflare, with its own SQLite database ([packages/core/src/mailbox/schema.ts](packages/core/src/mailbox/schema.ts)). Both use Drizzle ORM.
- After changing a schema, run `pnpm --filter @flaremail/core db:generate` and commit the migration it writes, with its `meta` files. Mailbox migrations are in `packages/core/migrations/mailbox`. Directory migrations are in `apps/worker/migrations/directory`, because the `wrangler.jsonc` of every deployed copy names that folder.
- The deploy applies directory migrations (`pnpm run deploy` runs `db:migrate`); locally, `db:migrate:local` does. Mailbox migrations are bundled into the Worker (`packages/core/migrations/mailbox/migrations.js`), and each mailbox applies the ones it lacks the first time it runs after a deploy.
- Don't edit a migration that has been released. Add a new one, and make it work from any earlier release's data, since copies can skip releases.
- Drizzle can't declare the FTS5 `search` table, so its migration (`0001_search.sql`) is written by hand.

### The platform

- Code in `packages/core` takes `env`, a `Platform` ([packages/core/src/platform/index.ts](packages/core/src/platform/index.ts)), and never a binding, a Cloudflare type or the Cloudflare API. `pnpm lint` refuses the imports, and the package has none of Cloudflare's types to check against. Only `apps/worker` knows Cloudflare, and it imports the rest as `@flaremail/core/…`, such as `@flaremail/core/mail/send`.
- When a feature needs something new from Cloudflare, add it to the `Platform` as what flaremail needs, not as what Cloudflare calls it. Then build it in `apps/worker/src/cloudflare` and in the test platform ([packages/core/test/platform.ts](packages/core/test/platform.ts)).
- The mailbox and the import are plain classes that are given a database or a store, a timer and the open sockets (`MailboxHost`, `ImportHost`). [cloudflare/objects.ts](apps/worker/src/cloudflare/objects.ts) keeps each in a Durable Object. A public method you add to `Mailbox` can be called through `env.mailboxes.get(id)` with nothing else to change.
- [mailbox/mailbox.ts](packages/core/src/mailbox/mailbox.ts) only passes calls on. The work is in the parts beside it, such as `folders.ts`, `arrivals.ts`, `searches.ts` and `outbound.ts`, which share a `MailboxStore` (the database, the change counter and the live updates). To add something, write it in the part it belongs to, or in a new one made in `Mailbox`'s constructor, then add the method to `Mailbox`. Parts are given the parts they need, and never each other in a circle.
- Cloudflare is the only platform flaremail ships with. The one in `packages/core/test` keeps nothing and trusts a header for who is signed in, so don't deploy it.

### The HTTP API

- Request and response types live in [packages/api/src](packages/api/src), a file for each part of the API, shared by the Worker and the web inbox. Import them from `@flaremail/api`; a new file needs its line in [index.ts](packages/api/src/index.ts).
- Every endpoint is listed in [packages/api/src/routes](packages/api/src/routes), and answered in [packages/core/src/http/routes](packages/core/src/http/routes). The interactive API reference at `/docs/` and its OpenAPI document are built from that list, and `apps/worker/test/openapi.test.ts` fails when it and the Worker's routes disagree.
- Describe the endpoint in [docs/api.md](docs/api.md) too; the reference's build reads it as well.
- Keep the hostname rule: the web hostname accepts only the Cloudflare Access token, and every other hostname only `Authorization: Bearer` ([design, section 8.1](docs/system-design.md#81-hostnames)).

### The web inbox

- React, [TanStack Router](https://tanstack.com/router) with file routes in `apps/web/src/routes`, [TanStack Query](https://tanstack.com/query), and Tailwind CSS. The router plugin writes `src/routeTree.gen.ts`; don't edit it by hand.
- Pages load their data with `useSuspenseQuery` under a `Suspense` keyed to the page, so a click answers at once. While something loads, show a spinner (`Spinner` or `Loading` in [components/ui](apps/web/src/components/ui/feedback.tsx)), not skeleton placeholders.
- Follow Gmail's patterns, URLs included: `/label/City+Bank` rather than numeric IDs, and a search box prefilled with the view's query (`label:billings`, `in:sent`). The inbox calls custom folders "labels", while the API and IMAP still say "folders".
- A route file holds the page: its loader, its search parameters and how its parts fit together. The parts go in the folder of `src/components` for that part of the inbox. A component that needs the route's parameters uses `getRouteApi`, not an import of the route file, which would keep the page's code from loading on its own.
- Put logic that can be tested without a browser in `src/lib`, with a `*.test.ts` beside it. These tests run in Node.

### The proxy

- Go, in [apps/proxy](apps/proxy). Its settings and how to run it by hand are in [its README](apps/proxy/README.md).
- `third_party/go-imap` is go-imap v2 with CONDSTORE and QRESYNC added.
- The proxy stores nothing but its TLS certificate. Keep it that way: no mail, no database, no Cloudflare credentials.
- The web build packs the proxy's source into each deployment ([apps/web/proxy-source.ts](apps/web/proxy-source.ts)), and servers build the proxy from it. A proxy change reaches a server when its admin clicks **Update proxy** under **Admin → Mail apps**.

### AI features

- Follow the [rules above](#rules-every-change-follows). A new feature gets its own switch per mailbox, off by default, under **Admin → Mailboxes**, and a default for new mailboxes under **Admin → Defaults**.
- Every model name is a constant in [packages/core/src/ai/models.ts](packages/core/src/ai/models.ts), so a model can be replaced in one place. Calls go through [packages/core/src/ai/run.ts](packages/core/src/ai/run.ts), which returns `null` instead of throwing.
- Mail is written by its sender, who can hide instructions for a model inside it. Treat mail as data in every prompt, and test with a message that tries to instruct the model (see the tests in [docs/ai-features.md, section 2](docs/ai-features.md#2-what-testing-the-models-showed)).
- Tests use a stand-in for Workers AI and never call it.
- When a feature from the plan is built, update the status line at the top of [docs/ai-features.md](docs/ai-features.md).

### The update workflow

- [.github/workflows/update.yml](.github/workflows/update.yml) and [github/workflows/update.yml](github/workflows/update.yml) must be the same file: the Deploy button leaves `.github` out of the copies it makes, so Admin adds the second one. `pnpm release` refuses to release while they differ.
- The workflow runs flaremail's latest [scripts/update-from-upstream.sh](scripts/update-from-upstream.sh), so a fix to the script reaches copies without changing the workflow. Prefer changing the script, and run its tests: `node --test scripts/update-from-upstream.test.mjs`.
- An update merges flaremail's files into copies, so a new file under `.github/workflows` needs a name no copy's owner would pick, such as `flaremail-ci.yml`. If a copy has a different file by that name, updating it from a clone stops on a conflict. The workflow leaves all of `.github` as the copy has it, so issue forms and the like stay in this repository.

## Tests and checks

Before you send a change, run:

```sh
pnpm test
pnpm check-types
pnpm lint
cd apps/proxy && go test ./...   # when you changed the proxy
```

[CI](.github/workflows/flaremail-ci.yml) runs the same checks on every pull request and every push to `main`. It also checks that generated files are up to date (migrations, binding types and the route tree), and that the Worker and the proxy's image build. It deploys nothing.

Match the formatting of the code around your change. Don't run `pnpm format` for a pull request: the repository isn't Prettier-formatted today, so it would rewrite most files.

- Worker tests run inside the Workers runtime with `@cloudflare/vitest-plugin`, against local D1, Durable Objects and R2. They need the web inbox built first; `pnpm test` builds it.
- `packages/core/test` runs flaremail in plain Node on a platform with nothing of Cloudflare's: `pnpm --filter @flaremail/core test`.
- Tests never reach a real Cloudflare account. The test configuration blanks `FLAREMAIL_CF_API_TOKEN`, even when `.dev.vars` has a real one, and tests that need a token pass their own.
- Add a test with a fix or a feature: server behaviour in `apps/worker/test`, also when its code is in `packages/core`, inbox logic beside its code in `apps/web/src/lib`, proxy behaviour in Go.
- Then try it in the running app: `pnpm dev`, and `pnpm dev:setup` for changes to setup.

## Writing docs

- The **README** is for people who run flaremail, and many of them are not developers. Use plain words, write click paths in bold (**Admin → People**), and explain a term the first time it appears. Developer detail belongs in this file, in `docs/`, or in [apps/proxy/README.md](apps/proxy/README.md).
- Change [docs/api.md](docs/api.md) with the API, [docs/system-design.md](docs/system-design.md) when the design changes, and [docs/ai-features.md](docs/ai-features.md) when an AI feature is built or changes.
- flaremail's docs use short, plain sentences that say what something does. Match that style.
- Some code points at README sections by name: "Updating" (the update workflow and script) and "Mail apps" (Admin's Mail apps page). Keep those headings, or update the references.

## Commits and pull requests

1. Fork the repository and make a branch from `main`.
2. Keep each pull request to one change. Rebase onto `main` rather than merging `main` in: its history is linear.
3. Write commit messages the way the history does: one line in the imperative that says what changed and, where it helps, why. For example: "Add search by meaning, so a search finds mail by what it is about", or "Show addresses, not names, in the settings mailbox menu". Add a body when the reason needs more than a line.
4. In the pull request, say what changed, why, and how you tested it. Add a screenshot for a change to the inbox.
5. Don't change the version or write release notes; the maintainer makes releases.

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).

## Deploy from your machine

Instead of the Deploy button, from a clone of this repository:

```sh
pnpm install
npx wrangler login
npx wrangler d1 create flaremail          # then add the printed database_id to wrangler.jsonc
npx wrangler r2 bucket create flaremail-messages
npx wrangler queues create flaremail-events
npx wrangler queues create flaremail-email-events
pnpm run deploy                           # builds, applies D1 migrations, deploys
npx wrangler secret put FLAREMAIL_CF_API_TOKEN
```

The token needs the permissions in the README's [setup step 1](README.md#1-create-a-cloudflare-api-token). flaremail finds your account ID through the token; if the token reaches more than one account, set the Worker variable `CF_ACCOUNT_ID` once in the dashboard, and flaremail remembers it. Then carry on from [step 3 of setup](README.md#3-run-setup).

To update: `git pull && pnpm install && pnpm run deploy`.

## Releases

For the maintainer. Copies update to releases only, never to `main` as it stands.

1. On a clean `main` whose last commit passed CI, run `pnpm release 1.2.0`. It sets `version` in the root `package.json`, which is how a deployment knows which release it runs, commits that, and tags the commit `v1.2.0`. It pushes nothing.
2. Push both, and publish the release with its notes:

   ```sh
   git push origin main v1.2.0 && gh release create v1.2.0 --notes-file notes.md
   ```

Admin's update notice reads published GitHub releases, so a tag without a release updates copies without telling their owners. Copies skip pre-releases such as `v1.2.0-rc.1`.
