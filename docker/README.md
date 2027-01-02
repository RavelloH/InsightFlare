# InsightFlare in Docker (prototype)

Runs InsightFlare on one server without a Cloudflare account. This is a
prototype for trying out the approach: do not keep data in it that you need.

## Start

From the repository root:

```bash
docker compose -f docker/compose.yaml up --build --detach
docker compose -f docker/compose.yaml logs
```

Open <http://localhost:8787>. The first start makes a password for the user
`admin` and writes it to the log. Change it after signing in.

Everything is kept on the volume `data`. Removing the container keeps it;
`docker compose down --volumes` deletes it.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAIN_SECRET` | made on the first start | Signs sessions and API keys. At least 32 characters. A volume only works with the secret it was first used with. |
| `BOOTSTRAP_ADMIN_PASSWORD` | made on the first start | First password of `admin`. |
| `INSIGHTFLARE_TRUST_PROXY` | `0` | `1` behind your own HTTPS proxy: takes the visitor's address and the protocol from it. Never set it when visitors can reach the port directly. |
| `INSIGHTFLARE_CLIENT_IP_HEADER` | `x-forwarded-for` | Header with the visitor's address. Its last entry counts. |
| `INSIGHTFLARE_ALLOW_PRIVATE_NETWORK` | `0` | `1` lets the application call private addresses. |
| `INSIGHTFLARE_DB_READERS` | `2` | Reports that can read at the same time. |
| `INSIGHTFLARE_DB_CACHE_MB` | `64` | Cache of each database thread. |
| `INSIGHTFLARE_DB_TIMEOUT_SECONDS` | `30` | Longest time for one database request. |
| `INSIGHTFLARE_LOGS` | `0` | `1` also logs requests without a problem. |
| `PORT` | `8787` | Port inside the container. |

Without HTTPS the session cookie is sent without `Secure`, so that signing in
works on a home network. Put an HTTPS proxy in front of a public server; it
should also compress responses, which workerd does not do.

## How it works

The image contains the same build as Cloudflare gets. Three processes run as an
unprivileged user:

- `scripts/docker/start.mjs` prepares the volume, applies missing migrations,
  starts the other two and restarts them if they stop.
- [workerd](https://github.com/cloudflare/workerd) runs the application with its
  own Durable Objects, KV, cron triggers, static files and Cache API.
  `scripts/docker/config.mjs` writes its configuration.
  `scripts/docker/front.mjs` runs in front and sets the visitor's address.
- `scripts/docker/sqlite-service.mjs` answers the D1 binding from an ordinary
  SQLite file, with one thread that writes and several that read.

On the volume:

| Path | Content |
| --- | --- |
| `insightflare.sqlite` | Main database, in place of D1 |
| `objects/` | Durable Objects: data on its way to the database, tasks, conversations |
| `kv/` | Site settings that collection reads |
| `cache/` | Cache, can be deleted while stopped |
| `backups/` | Copy of the main database before each upgrade |
| `secrets.json` | The secret, if you did not set one |

## Test

```bash
docker build -f docker/Dockerfile -t insightflare .
pnpm test:e2e --self-hosted insightflare
```

## Missing

- No country, region or network of visitors. The tracking strength "Smart" can
  therefore not tell visitors from the EU and treats everyone as outside it:
  choose "Weak" for a site that needs the EU rule.
- No score for bots, no Workers AI and no performance figures from Analytics
  Engine.
- No command for backup and restore.
- Smart Index does not build indexes, because SQLite does not report how many
  rows a query read.
- Long reports share their threads with short requests, so that on a small
  server with a large database a page can wait for another page's reports.

`/collect` answers 204 also when a visit could not be stored, for example on a
full disk. The health check therefore fails below 100 MB of free space.
