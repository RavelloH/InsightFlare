# InsightFlare in Docker (experimental)

Runs InsightFlare on one server without a Cloudflare account. This is
experimental: it has [gaps](#missing), no image is published, and it may change
in ways that need a new start. Do not keep data in it that you cannot lose.

## Start

From the repository root:

```bash
docker compose -f docker/compose.yaml up --build --detach --wait
docker compose -f docker/compose.yaml exec insightflare cat /data/first-password.txt
```

Open <http://localhost:8787> and sign in as `admin` with the password that the
second command shows. The first start made it. Change it after signing in.

Everything is kept on the volume `data`. Removing the container keeps it;
`docker compose down --volumes` deletes it.

## Settings

Set them in the shell or in a file `docker/.env`, and run `up --detach` again.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAIN_SECRET` | made on the first start | Signs sessions and API keys. At least 32 characters. A volume only works with the secret it was first used with. |
| `BOOTSTRAP_ADMIN_PASSWORD` | made on the first start | First password of `admin`. |
| `INSIGHTFLARE_PORT` | `8787` | Port on the server. `127.0.0.1:8787` lets only the server itself connect, such as a proxy on it. |
| `INSIGHTFLARE_TRUST_PROXY` | `0` | `1` behind your own HTTPS proxy, see [below](#behind-a-proxy). |
| `INSIGHTFLARE_CLIENT_IP_HEADER` | `x-forwarded-for` | Header with the visitor's address. Its last entry counts. |
| `INSIGHTFLARE_ALLOW_PRIVATE_NETWORK` | `0` | `1` lets the application call private addresses. |
| `INSIGHTFLARE_DB_READERS` | `2`, or `1` with fewer than 2 processors | Reports that can read at the same time. |
| `INSIGHTFLARE_DB_CACHE_MB` | `64` | Cache of each part of the database service: one that writes, one for short reads, and one for each report at the same time. |
| `INSIGHTFLARE_DB_TIMEOUT_SECONDS` | `30` | Longest time for one database request. A report that takes longer is ended. |
| `INSIGHTFLARE_DB_QUEUE_SECONDS` | `10` | Longest time a write or a short read waits for its turn. |
| `INSIGHTFLARE_DB_REPORT_QUEUE_SECONDS` | `30` | Longest time a report waits for its turn. |
| `INSIGHTFLARE_OBSERVABILITY` | `light` | How much is kept for the pages "Request observation" and "System performance", see [below](#requests-and-performance). `off` keeps nothing. |
| `INSIGHTFLARE_IMAGE` | `insightflare` | Image to run. |
| `INSIGHTFLARE_LOGS` | `0` | `1` also logs requests without a problem. |

The application calls public addresses only. Without HTTPS the session cookie is
sent without `Secure`, so that signing in works on a home network.

In tests with databases of up to 2.4 GB, the database service used 160 to 290 MB
of memory with one report at a time and about 320 MB with two. Each further one
adds about 100 MB.

## Behind a proxy

Put an HTTPS proxy in front of a public server. It should also compress
responses, which workerd does not do. With [Caddy](https://caddyserver.com) on
the same server:

```
stats.example.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:8787
}
```

and in `docker/.env`:

```
INSIGHTFLARE_PORT=127.0.0.1:8787
INSIGHTFLARE_TRUST_PROXY=1
```

Any other proxy has to keep the `Host` header, pass on WebSockets, and set
`X-Forwarded-Proto` and `X-Forwarded-For` itself, whatever a visitor sent. Never
set `INSIGHTFLARE_TRUST_PROXY` when visitors can reach the port directly: they
could then claim any address.

## Requests and performance

On Cloudflare, the pages "Request observation" and "System performance" read
from Analytics Engine. Here the server keeps the same data itself, in SQLite
files of their own beside the main database:

| `INSIGHTFLARE_OBSERVABILITY` | At most | Requests | Work of the application | Server |
| --- | --- | --- | --- | --- |
| `light` | 256 MB | 7 days | 14 days | 30 days |
| `standard` | 1 GB | 30 days | 90 days | 90 days |
| `detailed` | 4 GB | 90 days | 90 days | 365 days |
| `off` | nothing | | | |

Whichever ends first counts, and the oldest files are deleted. A page view takes
about 1 KB, so that `light` holds a week of a site with a million page views a
month.

- **Cost:** in a test with 100 page views a second on one processor, it took
  about 5% of that processor and 30 to 35 MB of memory. Opening one of the pages
  takes about 150 MB more for a few seconds. Of a week of that site, a page took
  2 to 8 seconds on one processor.
- **Collection goes first:** data points wait in memory and are dropped when
  there are too many, errors last. Nothing else waits for them. The page shows
  how many were dropped.
- **When something goes wrong:** a hard stop loses the last second or two of
  this data. Below 512 MB of free space, nothing more is recorded. A damaged
  file is set aside as `damaged-...`, and the other days stay readable.
- **Not in a backup.** A restore moves this data to `replaced-...` with the rest,
  and `restore --undo` brings it back.
- **What is not kept:** the query and fragment of addresses. The address of a
  visitor is kept only for a request that was blocked as a bot, as on Cloudflare.

The number of rows that a query read is missing, because SQLite does not count
them: the page says that it is not available.

## Backup

Saves everything into one file while the application runs:

```bash
docker compose -f docker/compose.yaml exec insightflare backup
```

The last lines name the file. Copy it to another machine, because a backup on
the same disk is lost with that disk:

```bash
docker compose -f docker/compose.yaml cp insightflare:/data/backups/NAME .
```

`backup -` sends the file to the standard output instead and leaves none on the
volume. `docker compose` needs `exec -T` for that, and PowerShell damages such
output:

```bash
docker compose -f docker/compose.yaml exec -T insightflare backup - > NAME.tar.zst
```

- **Content:** the main database, the Durable Objects, the site settings and the
  secret. Not the cache and not other backups.
- **Moment:** all parts are from the same moment, at which the application waits
  for some milliseconds. A restore gives back what a power cut at that moment
  would have left. Visits that were answered but not stored yet are missing:
  some milliseconds' worth, or a few seconds' on an overloaded server.
- **Space:** a running application needs room on the volume for a second,
  uncompressed copy of the databases while the command works, and 256 MB always
  stay free. Otherwise the command refuses. With the application stopped,
  `docker compose run --rm insightflare backup` needs no copy.
- **Time:** about a minute for a database of 2 GB and five to nine minutes for
  9 GB, mostly for checking the copy. Collection goes on; reports can take
  several times as long meanwhile.
- **Secret:** a secret that was made on the first start is in the file, so that
  the file alone is enough for a restore. Whoever has it can sign in as anybody:
  keep it private. `backup --without-secret` leaves the secret out; read it with
  `docker compose exec insightflare cat /data/secrets.json` and keep it
  elsewhere. A `MAIN_SECRET` of your own is never in the file.

Before an upgrade changes the database, the container saves the volume to
`/data/backups/before-...` in the same way. Nothing deletes old backups:
`docker compose exec insightflare rm /data/backups/NAME`.

## Restore

The application must be stopped. The same commands work on a new server:

```bash
docker compose -f docker/compose.yaml stop
docker compose -f docker/compose.yaml run --rm -T insightflare restore - < NAME.tar.zst
docker compose -f docker/compose.yaml up --detach
```

`restore NAME.tar.zst` takes a file from `/data/backups` instead, and
`restore --check` in the same place only reads a backup, looks for damage in its
databases too and changes nothing. It also works while the application runs.

The backup is unpacked and checked beside the data, so the volume needs room for
both. Then only names change: interrupted before that, nothing has changed;
interrupted later, the next start completes it. What was there before stays in
`/data/replaced-...` until you delete it, and this brings it back:

```bash
docker compose -f docker/compose.yaml run --rm insightflare restore --undo
```

- A backup of an older version is upgraded at the next start. One of a newer
  version is refused.
- If `MAIN_SECRET` was set when the backup was made, set the same value.
- To go back to an older version after an upgrade, restore the
  `before-...` backup with the older image.

## How it works

The image contains the same source as Cloudflare gets, with the parts that read
the data below. These programs run as an unprivileged user:

- `docker/runtime/start.mjs` prepares the volume, applies missing migrations,
  starts the other two and restarts them if they stop.
- [workerd](https://github.com/cloudflare/workerd) runs the application with its
  own Durable Objects, KV, cron triggers, static files and Cache API.
  `docker/runtime/config.mjs` writes its configuration.
  `docker/runtime/front.mjs` runs in front and sets the visitor's address.
- `docker/runtime/sqlite-service.mjs` answers the D1 binding from an ordinary
  SQLite file. One thread writes. Processes read: one for short requests, like
  those of a sign-in, and others for the reports, which have a lower priority.
  `docker/runtime/readers.mjs` tells them apart by the tables that SQLite says a
  statement reads. A new table has to be added there.
- `docker/runtime/observability.mjs` keeps the data about requests and
  performance, unless that is off. It has the lowest priority and may stop
  without any effect on the other two. `observability-binding.mjs` runs inside
  workerd and sends it what the application would write to Analytics Engine.
  `observability-queries.mjs` is a process that reads, started when somebody
  opens a page. The application sends it the name of a question and never SQL.

`docker/runtime/backup.mjs` and `restore.mjs` are the two commands. The Durable
Objects and the main database both count what was handed over, so a backup has to
show them at the same moment. All of them are SQLite files in WAL mode: workerd
is paused while a read begins in each, and the copies are made from those reads
while it goes on.

On the volume:

| Path | Content |
| --- | --- |
| `insightflare.sqlite` | Main database, in place of D1 |
| `objects/` | Durable Objects: data on its way to the database, tasks, conversations |
| `kv/` | Site settings that collection reads |
| `cache/` | Cache, can be deleted while stopped |
| `backups/` | Backups, also those before each upgrade |
| `observability/` | Requests and performance, can be deleted while stopped |
| `replaced-.../` | What a restore replaced |
| `secrets.json` | The secret, if you did not set one |
| `lock` | Keeps two containers from using the volume at once |

## Test

The unit tests in `docker/runtime/__tests__/` need Linux and Node 24 or later:

```bash
pnpm vitest run docker/runtime
```

This starts an image as Compose does, uses it, and starts it again with the same
volume. Given a second image, it starts with that one, like an upgrade:

```bash
docker build -f docker/Dockerfile -t insightflare .
node scripts/docker-image-smoke.mjs insightflare
```

CI does both for every pull request, the second with the image of `main`.

The E2E tests run against the image before it is published, and from the E2E
workflow with its option `docker`. They mount a test build of the application.
They also add a place for each visitor and an archive, both from
`e2e/self-hosted/`, which is not in the image:

```bash
docker build -f docker/Dockerfile -t insightflare .
pnpm test:e2e --self-hosted insightflare
```

## Missing

- No country, region or network of visitors. The tracking strength "Smart" can
  therefore not tell who is outside the EU and treats everyone like a visitor
  from the EU: whoever comes back on a later day counts as a new visitor.
  Choose "Strong" to recognise them, where the law allows it.
- No score for bots and no Workers AI.
- Backups are not made on a schedule and not sent to other storage.
- Smart Index does not build indexes, because SQLite does not report how many
  rows a query read.
- On a small server with a large database, reports wait for each other. Leaving
  a page does not end the reports that it has asked for.
- Where Docker hides the sender, as Docker Desktop can, every visitor has the
  address of Docker's gateway. Visitors without an ID then count as one.

On a full disk, `/collect` still answers 204 although visits are lost. The
health check therefore fails below 100 MB of free space.
