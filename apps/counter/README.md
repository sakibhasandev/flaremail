# flaremail install counter

A small Worker at `flaremail.sakibhasan.dev`, run by flaremail's maintainer, that counts flaremail deployments. It is not part of a deployment: the Deploy button builds the root `wrangler.jsonc` only.

## What it receives

Once a day, after setup, each deployment sends:

```http
PUT /v1/installs/<id>
Content-Type: application/json

{"version": "1.2.0"}
```

The ID is a random UUID the deployment made for this ([packages/core/src/install-count.ts](../../packages/core/src/install-count.ts)). Nothing else is sent: no domains, addresses, names or mail. The request comes from the deployment's Worker, so the address it arrives from is Cloudflare's, not the owner's.

When the owner turns counting off in **Admin → Overview → Install count**, the deployment sends `DELETE /v1/installs/<id>`, and the row is deleted.

## What it keeps

One row per ID in D1: the version, and when it was first and last heard from ([migrations/0001_installs.sql](migrations/0001_installs.sql)). Workers logs are off.

## What it shows

- `GET /v1/count`: `{"active": 12, "total": 15, "versions": {"1.2.0": 10, "1.1.0": 2}}`. `active` counts installs heard from in the last 7 days, and `versions` breaks them down. `total` counts every install that has sent its count and not turned counting off since.
- `GET /v1/badge`: the active count for a [shields.io endpoint badge](https://shields.io/badges/endpoint-badge): `https://img.shields.io/endpoint?url=https://flaremail.sakibhasan.dev/v1/badge`.

Anyone can send a made-up ID, so treat the count as an estimate.

## Deploy

```sh
pnpm --filter @flaremail/counter run deploy
```

It applies the D1 migrations, then deploys. It needs a Wrangler login for the account that holds the `sakibhasan.dev` zone; when the login reaches several accounts, set `CLOUDFLARE_ACCOUNT_ID` to that one.
