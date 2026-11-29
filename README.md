# ETCD Adminer

A web interface for [etcd](https://etcd.io), with caller-scoped RBAC, safe key
editing, lazy project browsing, remembered logins and isolated workspaces.

## Features

| Area            | Features                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connections     | Named profiles, server-configured backends, connection diagnostics, password-manager autofill, automatic 7-day remembered login, per-profile revocation and Disconnect all                      |
| Navigation      | Up to four isolated workspaces, real bookmarkable URLs, browser Back/Forward, refresh/reopen restoration, saved prefix/List view/selected key, keyboard shortcuts                               |
| Key browsing    | Backend immediate-child folder discovery, project-scoped subtree prefetch, lazy branch rendering, bounded List pagination, automatic debounced server-side prefix queries, one folder scrollbar |
| Editor          | YAML/JSON/text, JSON formatting, exact full-path creation, revision-checked create/update, conflict-safe drafts, copy/reload, lease preservation/attachment/removal, right-aligned actions      |
| Bulk operations | Bounded export/import, preview, exact-key batches, create-only folder duplication, typed destructive confirmations, cancellation and explicit partial-outcome reporting                         |
| Key history     | Read-only previous values, snapshot-pinned bounded pagination, exact-key RBAC, binary-safe display/copy and explicit compaction notices                                                         |
| Live data       | Exact/prefix SSE watches, optional List-prefix updates, revision-based reconnect/resync warnings, separate live-change workspace page                                                           |
| Leases          | TTL inspection, create, one-shot renewal, optional bounded workspace auto-renewal, typed revocation confirmation                                                                                |
| Administration  | Caller-owned user/role management, permission inspection, protected-account guards, cluster inventory and partial maintenance metrics                                                           |
| Safety          | Per-request etcd authorization, fail-closed capability hints, server-enforced read-only mode, same-origin/CSRF protection, bounded reads, non-root runtime, verified etcd TLS/mTLS              |
| UI              | Original blue palette, light/dark themes, responsive layouts, adjustable browser width, accessible navigation, draft/background-task indicators                                                 |

Limits and behavior are detailed below. Remembered login does not grant additional
etcd permissions, and stopping a browser task cannot undo already committed writes.

## Screenshots

Captured from the production UI with deterministic demo API fixtures, not real
cluster data or login credentials.

### Connections

![Saved connection cards in the dark blue theme](resources/screenshots/connections-dark.png)

### Folder browser and editor

![Project folder browser with right-aligned editor actions](resources/screenshots/keys-folder-dark.png)

### List view in the light theme

![Paginated key list and value editor in the light theme](resources/screenshots/keys-list-light.png)

To regenerate these screenshots safely, run `UPDATE_SCREENSHOTS=1 npm run test:browser`
from `ui/`. This uses only the simulated API fixture; it never connects to configured etcd backends.

## Configuration

The application configuration uses YAML; start from [config.default.yaml](config.default.yaml).

```yaml
http:
  port: 8080

logger:
  level: "INFO"

etcd:
  - name: "LOCAL"
    endpoints:
      - "http://127.0.0.1:23791"
      - "http://127.0.0.1:23792"
      - "http://127.0.0.1:23793"
```

## How to run

### Persistent audit log (optional)

The Audit log page and `GET /api/v1/audit` require the caller's verified etcd
**root role**. Auditing is disabled by default. To enable it:

```yaml
audit:
  enabled: true
  path: /var/lib/etcd-adminer/audit/audit.sqlite
  maxSizeMiB: 256
```

Mount a writable persistent volume at `/var/lib/etcd-adminer/audit`, owned by
UID/GID `65532`. Use one replica and a non-overlapping rollout (`Recreate`);
do not share the SQLite file across pods. The read-only container root remains
supported with this separate writable mount. Existing deployments need an
audit-compatible image before adding these configuration fields.

Records contain the authenticated etcd username, key bytes/scope, operation,
timestamps, revision, direct connected peer and outcome. They never contain key
values or passwords. Shared accounts cannot identify individual people. Only
future Adminer key writes/deletes, prefix deletes, import/copy/delete batches
and explicit lease revocations are covered; other tools, automatic expiry,
login activity and user/role administration are not captured.

A durable intent is required before submitting an audited mutation; unavailable
or full storage blocks that mutation. SQLite and etcd cannot commit atomically:
`pending_or_unknown` or `unknown` is not proof of success or failure. If outcome
recording fails after an acknowledged commit, the response retains the mutation
result and includes `X-Audit-Warning`; inspect etcd before retrying.

The configured size limit applies to the SQLite database, not total volume usage;
allow additional space for WAL and filesystem overhead. Monitor capacity. There
is no purge endpoint or automatic retention. Back up using a SQLite-consistent
backup, or stop the application before copying the database and its WAL files.
Rotate offline by archiving the complete store and starting a new one; retain
archives securely. Append-only triggers protect normal application writes, not
against an operator who can modify the database files.

### Local development cluster

The Compose fixture uses etcd 3.7.4, separate project-scoped volumes per node,
and loopback-only client ports. It is intended for a **host-run API**, not a
production deployment. It does not touch or migrate the previous shared
`/srv/docker/etcd` directory; do not mount old 3.2 data directly into a newer
server as an upgrade shortcut.

```sh
docker compose up -d
# Check readiness before initializing auth:
docker compose exec etcd1 etcdctl --endpoints=http://127.0.0.1:2379 endpoint health
# First initialization only; user add prompts for a password:
docker compose exec etcd1 etcdctl user add root
docker compose exec etcd1 etcdctl user grant-role root root
docker compose exec etcd1 etcdctl auth enable
cp config.default.yaml config.yaml
```

Enter the actual etcd username/password when opening a connection in the UI.
No shared root password belongs in `config.yaml`, and the API can start while
etcd is offline. Endpoint/TLS configuration is still validated at startup. The
development cluster is not a production deployment.
`docker compose down` stops the fixture while retaining its named
volumes. Do not delete volumes unless you explicitly intend to discard their
development data. The generated-certificate integration fixtures are separate
disposable containers and never use these volumes.

### Using Docker

#### Build this checkout

The features documented here describe this source checkout. Build it rather than
assuming an older registry tag or the legacy upstream image includes these changes.

```sh
docker build -t etcd-adminer:local .
docker run -d --name etcd-adminer \
  --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  -p 127.0.0.1:8080:8080 \
  -v /absolute/path/to/config.yaml:/app/config.yaml:ro \
  etcd-adminer:local
```

The image runs as a non-root user. The default configuration is only a template;
provide endpoints reachable from the container. Expose deployed instances through
an HTTPS reverse proxy, not an unrestricted public HTTP listener.

#### Legacy upstream image

The original upstream image is available below, but is not a release guarantee
for the features in this checkout:

```bash
docker run -d --name etcd-adminer -p 8080:8080 srimaln91/etcd-adminer:latest
```

#### Run the application using a custom configuration file

You can mount the config file as a bind mount.

For a containerized API, configure etcd URLs reachable **inside that container**;
the sample loopback endpoints are for a host-run API. Mount configuration and
TLS secrets read-only with permissions for the non-root runtime user.

```bash
docker run -d --name etcd-adminer -p 8080:8080 -v /path/to/config.yaml:/app/config.yaml srimaln91/etcd-adminer:latest
```

### Build and run

#### Backend API

Requires Go 1.27.4 (the version declared in `go.mod`).

```bash
# clone the project
git clone https://github.com/srimaln91/etcd-adminer.git
cd etcd-adminer

# download go modules
go mod download

# build it!
go build
```

Use a supported etcd server; the client/API modules are pinned to 3.7.4.
Compatibility with older server releases must be integration-tested before deployment.

Run `go test -race ./...` and `go vet ./...` for backend checks. With Docker
available, `sh scripts/test-integration.sh` creates an isolated etcd 3.7.4
container, verifies real RBAC behavior, and removes only that container on exit.
It does not use your configured cluster or mount any host etcd data.

#### React UI

The project uses React with Vite. Use Node.js 24.22.3 (`ui/.nvmrc`).

```bash
cd ./ui

# install node modules
npm ci

# start the development server with auto reload/compilation enabled
npm run start
```

Vite proxies `/api` requests to the Go API on port 8080. Run `npm test`,
`npm run lint`, and `npm run build` in `ui/` to validate frontend changes.
The production output remains `ui/build/`, compatible with the Go static server.

### Safe key writes

`PUT /api/keys` now requires `expectedRevision` as a decimal string. Send `"0"`
to create a key only if absent, or the key's `modRevision` returned by a read
to update it. Stale writes return HTTP 409 without changing the value. Updates
preserve an existing lease. Revision/version/lease fields are JSON strings to
avoid JavaScript integer precision loss; clients must not coerce them to numbers.

### Leases and TTL

Use **Leases / TTL** to create a lease (1 second to 7 days), inspect attached
keys and remaining TTL, renew it once, or revoke it with typed confirmation.
Cluster-wide lease listing/administration requires the etcd **root role** and
uses the caller's credentials. There is no shared privileged metadata client.

In the key editor, **Expiration on save** can preserve the current lease,
remove expiration, or attach a decimal lease ID. These changes share the
revision-checked key transaction. The API accepts optional `"lease":"0"` to
detach or another signed decimal ID to attach; omission preserves an existing
lease. Revoking/expiring a lease deletes its attached keys; detaching does not
revoke the lease. Renewal is explicitly one-shot, not an automatic background
keepalive unless optional workspace auto-renewal is enabled (see below). Read-only mode
disables lease/key mutations. Lease lists cap displayed IDs at 1,000 and details
show at most 100 attached keys while confirming the full affected count.

### Live changes / watch

The application now opens up to four independent connection workspaces. Each
workspace binds requests to its own backend/user and keeps its own navigation,
key draft, selection, cached pages and watches when switching tabs or feature
pages. Profile editing/deletion and disconnect close affected workspaces;
closing a workspace explicitly warns about discarded drafts and stopped watches
and renewal. Browser URLs identify the selected connection and feature page, such
as `/workspaces/Production/keys?view=list&prefix=%2Fsystem%2F&key=%2Fsystem%2Fexample`.
Each workspace keeps an isolated router and draft state while the active one is
synchronized with browser history. With a valid remembered session, refresh and
browser reopening restore open workspace metadata and the requested page/view,
prefix and selected key. Bookmarks and Back/Forward work independently of the
in-memory workspace IDs. Expired sessions prompt for the saved connection and
return to the original destination after authentication.

Unsaved values, virtual drafts, running watches, renewals and in-flight writes are
not persisted or automatically restarted after a full reload. Signed List cursors
are not stored in URLs; the listing restarts at its first snapshot page while the
selected key is re-read. Closing a workspace stops its tasks but is not logout;
use **Disconnect all** or delete its profile to revoke remembered authentication.

Open **Live updates** in the key-browser panel to watch a nonempty prefix from
the loaded snapshot revision. The current live state remains visible when collapsed.
It patches visible puts/deletes without replacing editor drafts. Partial pages,
compaction or uncertain membership require an explicit refresh; these states
are visibly marked. CAS checks remain authoritative when saving.

Lease auto-renewal is optional and owned by the open workspace, with a 15-minute
maximum. It continues across feature/tab switches, stops on teardown, and stops
after any unconfirmed renewal. Browser sleep/throttling can still cause expiry;
this is not a durable server-side keepalive service. Stopping renewal does not
revoke a lease, but its attached keys may expire.

Access hints refresh on focus/every 30 seconds; unavailable capability checks
fail closed for mutations/admin pages. etcd still authorizes every operation.
Profile **Edit / diagnose** requires a fresh authentication test before saving,
labels the measured roundtrip, and explains server-side transport troubleshooting.
F1 opens shortcut help; Alt+1–4 switches workspaces; focused key browsers support
Alt+F (prefix) and Alt+R (refresh), and the focused editor supports Ctrl/Cmd+S.
The shell includes a skip link, labeled tabs and keyboard-accessible controls.

Frontend components are grouped by feature under `ui/src/components/`; see
[`ui/src/components/README.md`](ui/src/components/README.md). Backend route
groups and service boundaries are documented in [`http/README.md`](http/README.md).

For production-bundle browser smoke tests: from `ui/`, run `npm ci`,
`npx playwright install --with-deps chromium`, then `npm run test:browser`.
The deterministic browser fixture checks workspace isolation, drafts, capability
controls, live updates, renewal, bulk confirmation and keyboard help. It does
not replace the disposable real-etcd plaintext/mTLS integration suite.

Open **Live changes**, or use **Watch this key** in the key browser. Choose an
exact key or prefix, then Start/Stop explicitly. The screen shows new changes
only (not an initial snapshot), connection/retry status, the last complete
revision, and the latest 500 events. Values are hidden unless explicitly
requested and are never persisted by this UI. The active backend/user is shown
in the application header.

The authenticated SSE endpoint is `GET /api/v1/watch?key=...&mode=exact|prefix`;
`afterRevision` resumes after a completed revision. Browser requests use auth
headers, not credentials in URLs. Reconnects remain bound to their starting
connection. Transaction events are delivered in complete batches before the
revision is acknowledged; partial frames are retried from the prior revision.
Each stream lasts up to 45 seconds and reconnects automatically, with bounded
backoff for network failures. Stop or closing/disconnecting the workspace cancels
the upstream watch; switching feature pages retains it.

Limits: two streams per user/backend, 16 per instance, 8 KiB key/prefix input,
2 MiB gRPC/frame messages, and a 4 MiB pending-response budget. Slow consumers,
oversized events, permission changes, and compacted history surface a resync
warning rather than silently dropping events. Inspect the keys again or restart
from a known retained revision after such a warning. Watch is available in
read-only mode. Reverse proxies must disable response buffering for the watch
endpoint and permit long-lived responses; `X-Accel-Buffering: no` is sent.

### Users, roles, and permissions

**Import / export** supports readable UTF-8 `key` / `value` strings. For example,
import this JSON array directly, without manually base64-encoding anything:

```json
[
  { "key": "/system/common/example", "value": "hello" },
  { "key": "/system/common/config", "value": "{\"enabled\":true}" }
]
```

Select **YAML** to export the same key/value list with literal multiline values:

```yaml
- key: /system/common/events
  value: |
    - name: "TripCreated"
      version: 23
- key: /system/common/enabled
  value: "true"
```

Import accepts `.yaml` / `.yml` lists and version-1 YAML records envelopes.
Keys/values must be strings: quote number/boolean-looking values and keep embedded
YAML/JSON inside a literal value block rather than a nested object. Export uses
`|`, `|-` or `|+` as needed to preserve trailing newlines exactly. Single-line
values are quoted. Binary fields retain their base64 fallback. YAML imports
reject duplicate fields, aliases, anchors, explicit tags and multiple documents;
they only read the shallow scalar record schema and never expand tagged objects.

**Plain .out** uses the raw key-line / value-block format:

```text
/system/common/client_id
demo-client
/system/common/events
- name: TripCreated
  version: 23
```

Every unindented line starting with `/` is interpreted as a new absolute key.
Exactly one separator newline after each value is removed; all other value
newlines/whitespace are retained. Empty values use a blank line after the key.
Imports support consistent LF or CRLF record separators. This legacy format is
inherently ambiguous if a value contains a line starting with `/`: review all
inferred keys before confirmation. Export rejects such values, binary/control
data, relative keys and multiline keys rather than emitting a corrupt backup.
Use YAML or JSON for those cases. `.out` has no embedded revision metadata; the
export filename still contains the snapshot revision.

The file chooser detects JSON/YAML/.out from the extension by default. Select an
explicit import format to read a differently named file. All formats use the same
bounded preview, destination revision checks, typed confirmation and audit flow.

Version-1 `{ "version": 1, "records": [...] }` envelopes are also accepted,
including legacy `keyBase64` / `valueBase64` records. Each field must use exactly
one encoding. JSON/YAML content belongs in a value string, not a nested object;
values are never implicitly coerced or reformatted. Binary fields fall back to
the corresponding `keyBase64` or `valueBase64` field without losing bytes.

**Export all under this prefix** downloads one version-1 JSON file containing all
the caller's readable matching keys. The browser follows signed cursor pages
automatically (20 records / about 1 MiB each) at one fixed snapshot revision.
The UI bounds a complete export/import file to 10,000 keys / 32 MiB; export also
limits pagination to 1,000 pages. Each phase has a five-minute limit. Exports
use raw byte-prefix matching: add a trailing `/` for folder-only matching.
Compaction, cursor expiry, cancellation or a size limit discards the incomplete
export rather than downloading a misleading partial file. Values above 128 KiB
need external etcd tooling. Files contain secrets—store them securely.

Import and exact-key bulk deletion require a preview, an explicit create-only
or overwrite policy, and typed `IMPORT N` / `DELETE N` confirmation. Batches
are automatically split into sequential requests of at most 50 unique keys /
768 KiB decoded data. The API still enforces 50 keys, 1 MiB decoded data, and a
2 MiB JSON request; its transport uses base64 internally to preserve byte keys.
Each batch is one revision-checked transaction: any conflict rejects all its
mutations. All batches must be previewed before confirming the whole record count.
Multiple batches are not globally atomic: failure stops later submissions, reports
confirmed commits, and requires a fresh preview before retrying. Existing leases are
preserved on overwrite; new keys are unleased. Source revisions/lease IDs are
not restored. Cancellation of a submitted transaction does not prove rollback;
inspect keys and preview again before retrying. List view supports selection
of up to 50 exact keys for deletion preview.

**New key** in the key-browser header works in both Folder and List views. Paste
the full path (for example,
`/system/automation-services/driver-simulator/common/redis/pool-timeout`) and enter
its value directly. Parent folders are virtual and need no separate creation.
The write is create-only (`expectedRevision: "0"`): an existing key is never
overwritten. Empty values are allowed, and text is stored exactly without format
conversion. This form supports keys up to 8 KiB and values up to 128 KiB of UTF-8.
New keys have no lease/TTL. The current editor selection and unsaved draft remain
unchanged, including when creating outside the displayed prefix/page. Cancellation
cannot undo a submitted write; inspect the exact key before retrying an unknown
outcome. Errors preserve the entered key and value.

**Duplicate folder…** is available from a persisted folder's context menu in the
key browser (right-click or Shift+F10). Choose a different destination path, preview
all readable source keys, then type `COPY N` to apply. For example, copy
`/system/automation-services/driver-simulator/v1/t0002/` to the corresponding
`t0003/` prefix. This includes readable keys beyond the current browser page, not
unsaved drafts or keys outside your read permissions. The source is unchanged;
only key prefixes are rewritten. Values (including embedded IDs/paths) are copied
byte-for-byte, and new keys have **no lease/TTL**.

Copies are create-only: destination collisions stop the operation rather than
overwrite data. Preview is bounded to 1,000 keys / 16 MiB of source records / 100
export pages, with a two-minute limit for each preview/copy phase. Values remain
limited to 128 KiB. Pages use one source snapshot and are applied in separate
atomic batches of at most 20 keys; a whole folder is **not globally atomic**.
Failures/cancellation can leave a partial copy. Confirmed progress is reported;
inspect the destination before retrying an uncertain batch. No automatic rollback
or retry occurs. Use etcd tooling for larger copies.

**Overview** provides root-authorized maintenance metrics from configured
endpoints: availability, DB size/in-use/quota (when reported), leader, Raft lag,
and alarms. It keeps at most 60 local trend samples, pauses polling in hidden
browser tabs, backs off after errors, and retains visibly stale samples during
outages. Status availability is not a write-quorum test. Throughput/latency and
WAL/commit rates require a future configured Prometheus integration; no arbitrary
metrics URL fetching or inferred rates are used.

Use **Roles** to create roles and grant or revoke read, write, or read/write
permissions for exact keys, prefixes, or half-open byte-ordered ranges. Scope
previews explain the affected keys: `/app` and `/app/` are different prefixes,
not filesystem directories. Existing binary permissions can be inspected and
revoked losslessly; new rules use UTF-8 text inputs. All assigned roles combine.
Deleting a role removes its assignments, not keys, and requires its typed name.

Use **Users** to create accounts, inspect role chips, assign/remove roles, and
change passwords (1–72 UTF-8 bytes). Administrative mutations require the
caller's etcd root role. Users cannot receive root during creation; explicit
promotion requires typing `GRANT ROOT`. The built-in root role cannot be edited
or deleted. The canonical `root` user and accounts optionally listed in
`protectedUsers` cannot be deleted or lose their root role through either API
generation. Protected accounts must have passwords rotated externally; other
root-authorized password changes can use the UI. Confirmed own-password changes update
the matching tab-memory profile where possible; otherwise reauthenticate.
Passwords are not persisted in browser storage.

The versioned RBAC API uses JSON bodies and query-based user/role detail routes,
supporting names containing slashes. Mutations use caller credentials, bounded
RPC deadlines, same-origin enforcement, and the read-only guard.

### Bounded key browsing

The UI uses `GET /api/v1/keys?prefix=...&limit=100&cursor=...` (default 100,
maximum 1,000 keys). Results contain `items`, `revision`, `hasMore`, and an
optional `nextCursor`; values are fetched only when selecting a key. Continue
with the same prefix/limit and the returned cursor. Cursors are signed, scoped
to the backend/user/credentials/query, expire after 10 minutes, and become
invalid after an adminer restart. Compacted snapshots return HTTP 409; restart
the listing. Prefixes are limited to 8 KiB and cursor tokens to 64 KiB.

List view shows **one 100-key server page**. Folder view instead uses
`GET /api/v1/folders?prefix=...&limit=100&cursor=...` to discover only immediate
children (default 100, maximum 200 entries). The backend makes keys-only,
limit-one seeks inside the caller's readable ranges, skipping each discovered
directory's entire subtree. It does not scan or transfer all descendant key
summaries. Expanding a folder fetches that branch; **Load more in …** continues
only that folder. Each branch's signed cursor pins its own snapshot and is
scoped to the caller, backend, credentials, prefix, limit and folder API.
Permission, cursor and compaction errors are shown with an explicit retry;
values are only fetched when selecting a key. A displayed folder means at least
one readable descendant, not permission to read everything beneath it.
Directories render before keys and collapsed branches are unmounted. Opened
branches are cached for the current browse session; the top-right refresh icon
clears that cache without changing editor drafts. Collapsing a loading branch,
switching tabs or changing the prefix cancels outstanding requests. Folder view
has one scrollbar. List view retains its separate pagination and live-prefix
updates; refresh folders to discover new/deleted children.

Project directories (the third nonempty path segment, such as
`/system/driver-services/backend-meter/`) load all readable descendant key
summaries when expanded, using the existing prefix-scoped key-page API. Nested
folders such as `v1` then expand from that project cache without more requests.
Ancestor namespaces still use immediate-child discovery, so opening `system`
does not scan every project. Automatic project loading is capped at ten
1,000-key pages per batch; incomplete projects are explicitly marked with a
continuation action. Collapsing the project cancels pending reads, and refresh
clears its cache. Values remain on-demand; large cached branches render 100
children at a time with **Show more**.
Substring filtering in List view applies only to that page; use the prefix field
for server-side queries. The prefix is applied automatically after a 350 ms typing pause (Enter
applies immediately); there is no Apply button. Changing it cancels stale reads,
resets pagination/selection and pauses the old live stream without replacing
editor drafts. Clearing it restarts the unfiltered listing. IME composition is
allowed to finish before querying. Binary keys are encoded as base64 in API metadata and excluded from
the text-editing view with an explicit notice. Binary editing remains planned.
Draft files/directories stay local until a file is saved; no whole-cluster scan
is needed to create a draft. The legacy unbounded `GET /api/keys` tree endpoint
is deprecated and retained only for compatibility; new clients must not use it.

The key workspace uses a compact header and top-aligned browser/editor panels.
Browser width is adjustable in the header on desktop; live-update controls and
editor **Expiration on save** settings expand on demand. Read-only users still see
the key's current lease metadata, but no inactive expiration controls.
Save/Discard and the other editor controls sit above a shorter, internally
scrollable editor so actions do not require scrolling below the value.
YAML/Format stay on the left; Save, Discard, Reload and Copy draft align right.
Copy actions use the browser clipboard API when available and a user-triggered,
temporary-selection fallback on HTTP pages. The fallback restores focus/selection
and removes its temporary field; if the browser blocks both methods, select the
text and copy manually. Copying never saves an editor draft or writes to etcd.
List pagination's **Next page** button is right-aligned below the key table.

### Read-only key history

Click **History** beside the editor revision to inspect and copy previous values.
It is available to read-only users and uses their exact-key etcd read permissions;
there is no restore/save action, and the current value and unsaved draft are untouched.
Historical values are not persisted in browser storage.

- Etcd revisions are cluster-wide transaction numbers, not timestamps or consecutive
  per-key versions. History follows each returned `modRevision - 1` backwards,
  skipping unrelated cluster changes instead of scanning a global revision range.
- The loaded key revision pins the history snapshot across pagination/concurrent
  writes. Only retained versions in that key lifetime are listed; traversal stops
  at its creation revision and does not cross deletion/recreation boundaries.
- Compacted history cannot be recovered. Partial retained results remain visible
  with an explicit compaction notice; a compacted starting snapshot is reported as
  unavailable. This is not a durable audit log or a backup/restore feature.
- `GET /api/v1/keys/history?key=...&revision=...&beforeRevision=...&limit=10`
  performs only exact-key reads under a ten-second request deadline. The revision
  and continuation are decimal int64 strings. Pages default to 10 values, allow
  at most 20, and have a 4 MiB raw-value budget. The dialog retains at most 100
  versions or 8 MiB of displayed UTF-8 text. **Load older revisions** is explicit.
- Empty values remain empty. Non-UTF-8 values are displayed/copied as base64,
  clearly marked as binary. API responses use `Cache-Control: no-store`.

![Read-only key history with a retained previous value (demo fixture)](resources/screenshots/key-history-dark.png)

For a reproducible disposable-cluster 100k-key API benchmark, run
`ETCD_TEST_LARGE=1 sh scripts/test-integration.sh -v`. This reports 20 first-page
samples, not a browser benchmark or multi-node production performance guarantee.

### Credential and origin handling

Saved browser profiles contain metadata only. Passwords are never placed in
localStorage, sessionStorage, URLs or cookies; legacy stored passwords are scrubbed.

Legacy profiles with blank, overlong or invalid-Unicode names are repaired to a
unique **Recovered connection** label automatically. Backend, username and endpoints
are retained, but cached login references are cleared and fresh authentication is
required. Profile names must be non-empty and at most 512 UTF-8 bytes, matching
the server's remembered-login validation. Successful authentication clears the
repair notice. No password is recovered from browser storage.

After a login error, or for a recovered profile, the authentication dialog offers
**Edit / repair connection** for correcting a stale backend or username without
deleting and recreating the saved profile. It stays hidden during normal login.
Adminer does not silently select a different backend, delete profiles for invalid
passwords or network/server failures, or retry writes after reauthentication.
Unknown-backend, invalid-profile, session-capacity, Origin and timeout errors are
reported separately instead of all appearing as a generic network failure.

Browser logins are **remembered for 7 days automatically** where cookie sessions
are enabled; no checkbox is required. After verifying the supplied etcd
credentials, Adminer retains them in server memory and issues an opaque,
host-only **HttpOnly, SameSite=Strict** cookie with a seven-day lifetime. HTTPS
cookies also carry **Secure** and use the `__Host-` prefix.
The UI stores only a non-secret connection reference and expiry alongside the
profile; that reference cannot authenticate without the matching cookie. On
startup, references must be confirmed by `GET /api/v1/sessions` before use.
Each API request still uses and is authorized as that connection's etcd caller.
Cookie-authenticated mutations additionally require an exact, nonempty Origin.

- By default, non-local remembered login requires HTTPS. Behind TLS termination, set
  `http.publicOrigin` to the actual HTTPS origin; arbitrary forwarded-protocol
  headers are not trusted. Secure production cookies use the `__Host-` prefix.
- A separate non-Secure, HttpOnly cookie is permitted on loopback hosts
  (`localhost`/loopback IPs) for local development. Non-local HTTP connections
  fall back to tab-memory credentials unless the explicit opt-in below is enabled.
- Expiry is seven days per remembered connection, not extended by normal reads.
  Reauthentication explicitly renews it. Logout/deletion revokes the applicable
  server reference; **Disconnect all** revokes all connections in that browser
  session and clears its cookie. Logout remains available in read-only mode.
- Server restart/redeployment invalidates all remembered logins. State is not
  persisted to disk. Use a single replica or sticky routing to the same process;
  a shared durable session store is not implemented.
- State is bounded: 4,096 browser sessions, 16 remembered connections per browser,
  16 KiB per credential record and a 32 MiB aggregate credential-byte budget.
- Non-local HTTP without opt-in falls back to tab-memory credentials and HTTP Basic for API
  requests. CLI Basic authentication and API-level remembered-session opt-out
  remain supported. Password-manager autofill is available in either mode.

#### Explicit HTTP session opt-in (insecure)

When HTTPS cannot be provided on a tightly controlled internal/VPN network, an
operator can explicitly allow remembered sessions over HTTP:

```yaml
http:
  port: 8080
  publicOrigin: "http://adminer.internal:8080"
  allowInsecureSessions: true
```

This setting defaults to **false** and requires an explicit `publicOrigin`.
The configured `publicOrigin` is authoritative even when a reverse proxy strips
the public port or forwards an internal Host. Login and cookie-authenticated
mutations still require that exact nonempty Origin, including its public port;
arbitrary forwarded headers never enable cookie sessions. The browser receives a separate
`etcd-adminer-http` cookie: HttpOnly, host-only, SameSite=Strict, seven-day expiry,
but **not Secure**. Passwords remain in server memory and never in browser storage.
HTTPS connections retain their Secure cookie policy even if this flag is enabled.

**HTTP does not encrypt passwords, session cookies, values or responses. Anyone
able to intercept this traffic can steal a session or tamper with the application.**
HttpOnly/SameSite do not prevent network interception. Restrict access to trusted
VPN/internal clients, use least-privilege etcd accounts, and prefer HTTPS whenever
possible. A startup warning records this opt-in. Logout/revocation and seven-day
absolute expiry still apply; server restart/redeployment still signs users out.
Turning the flag off makes remote HTTP sessions unavailable. This is an explicit
security tradeoff, not equivalent protection to HTTPS.

Seven-day admin sessions are a convenience/security tradeoff: prefer restricted
etcd accounts, avoid remembered login on shared devices, protect process memory
and proxy logs, and disconnect when finished. HttpOnly reduces token/password
exposure to JavaScript but does not stop a malicious same-origin script from
performing actions. These controls are not a claim of complete production hardening.

The API no longer enables wildcard CORS and rejects cross-origin browser
mutations. For TLS termination at a reverse proxy, set `http.publicOrigin`
to the exact external origin, such as `https://adminer.example.com` (no trailing
slash). Forward the correct Host header. Do not trust arbitrary forwarded
scheme headers. The Vite development proxy handles same-origin development
requests without weakening the production origin policy. JSON mutations
require `Content-Type: application/json`; form/plaintext bodies are rejected.

The same `publicOrigin` setting is needed if a proxy changes the Host or public
port, even without TLS termination. Include any non-default public port. A 403
with code `invalid_origin` is a policy rejection before etcd authentication, not
evidence of an incorrect password; the connection UI reports it separately.

### Upstream TLS / mTLS

All etcd handlers use the selected backend's transport policy, including
authentication, RBAC, key operations, and discovered-member status calls.
For private CAs or client-certificate authentication, configure each backend:

```yaml
etcd:
  - name: secure
    endpoints: ["https://etcd.example.com:2379"]
    tls:
      enabled: true
      caFile: /run/secrets/etcd-ca.pem
      certFile: /run/secrets/etcd-client.pem
      keyFile: /run/secrets/etcd-client-key.pem
      # Optional override, still verified against the server certificate:
      serverName: etcd.example.com
```

TLS requires certificate/hostname verification and TLS 1.2 or newer; insecure
verification and plaintext fallback are not supported. Use explicit `https://`
URLs for every configured/discovered client endpoint. Without `caFile`, system
trust roots are used. A configured CA file replaces the system pool. Client
certificate/key fields are optional but must be supplied together; relative
paths resolve beside the configuration file. Configuration rejects unknown
fields and multiple YAML documents instead of silently ignoring them.

**Caller isolation:** a shared client certificate must have an **empty Common
Name**. etcd can derive user identity from the TLS CN instead of the supplied
username/token; accepting a shared `root` certificate could bypass per-user
RBAC. Such certificates are deliberately rejected. Use an empty-CN certificate
for transport-level mTLS and username/password for each caller. Dedicated
per-user certificate identities are not supported yet.

Mount private key files read-only with permissions allowing the non-root
runtime user to read them; never commit certificates/private keys. Run
`ETCD_TEST_TLS=1 sh scripts/test-integration.sh` to verify real mTLS/RBAC behavior
against a disposable cluster with generated, short-lived test certificates.

### Connection credentials, account protection and read-only deployments

Backends configure endpoints and transport policy only. Startup never connects
to etcd or authenticates with a shared administrator account. Each browser
connection supplies its own credentials; all permission discovery, reads,
mutations and administrative RPCs use that caller's etcd identity. A restricted
user can inspect their own assigned roles/permissions, but cannot acquire
administrator capabilities through Adminer.

Optionally protect externally managed accounts without storing their passwords:

```yaml
http:
  port: 8080
  readOnly: true
etcd:
  - name: production
    endpoints: ["https://etcd.example.com:2379"]
    protectedUsers: [service-admin]
    tls:
      enabled: true
      caFile: /run/secrets/etcd-ca.pem
```

`protectedUsers` prevents account deletion, root-role removal and in-app password
changes. It grants no access and is not used to connect. The canonical `root`
account always retains deletion/root-role-removal protection, even if this list
is omitted. Admin RPCs still require the caller's etcd root role.

**Migration:** remove the old `superadmin` block and any Adminer-only secret
mount/environment variable used for it. Legacy blocks are accepted with a
non-secret startup warning; `password`, `passwordFile` and `passwordEnv` are
ignored (files/environment values are not read). The legacy username is treated
as an additional protected account for compatibility. Move it to `protectedUsers`
if that guard is still wanted. The configuration API does not expose this policy
or legacy credentials. TLS certificate/key mounts remain required when configured.

`http.readOnly: true` rejects all mutating API methods except authentication,
including key writes/deletes and RBAC changes. The UI displays a read-only banner
and disables mutation controls; if settings cannot be loaded, it fails closed.
This is an additional application guard, not a substitute for etcd RBAC or
protecting users' connection credentials. It does not make an exposed instance safe
without HTTPS, authorization, and appropriate network access controls.

## Contributions

Contributions are welcome. Please free free to open PRs if you have anything to contribute with.
