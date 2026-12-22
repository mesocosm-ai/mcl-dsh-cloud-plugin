# Authentication and token lifecycle

## What is used

The **Mesocosm account API** at `apiBase` (`/auth/*`, `/spaces`, runtime
routes). This is deliberately not the MCP OAuth flow for
`/api/cloud/v1/spaces`: MCP OAuth is a separate client/grant mechanism and is
not mixed into this bundle. No MCP tools are exposed by this plugin.

## Login, register and reset paths

1. **Email + password (default)** — the browser posts `{email, password}` to
   `POST /api/cloud-space/auth/login`. The Host hashes the password with
   SHA-256 and forwards the 64-hex digest to `POST /auth/login/password`,
   receives `access_token`, `refresh_token`, expiry, and `user_info`, and
   stores a grant record.
2. **Register** — the browser requests a code through
   `POST /api/cloud-space/auth/send-code` (`purpose: "register"`), then posts
   `{email, code, password}` to `POST /api/cloud-space/auth/register`. The Host
   hashes the password before forwarding to `/auth/register`; the returned
   session is stored like a login.
3. **Forgot password** — the code uses `purpose: "reset_password"`, then the
   browser posts `{email, code, newPassword}` to
   `POST /api/cloud-space/auth/reset-password`; the Host forwards a SHA-256
   digest as `new_password`. No session is created by this call.
4. **Past access token (advanced)** — the browser posts
   `{accessToken}` (typed into a password field, never persisted by the
   browser) to `POST /api/cloud-space/auth/token`. The Host verifies it with
   `GET /auth/me`, then stores a record with no refresh token. A pasted token
   cannot be refreshed; once it expires the user is asked to sign in again.

The browser only ever posts the plaintext password to this loopback Host over
the authenticated DSH same-origin bridge. The Host sends the SHA-256 digest to
the cloud, matching the website and desktop clients, so the cloud never
receives a plaintext password from this plugin.

### Local debug codes

When the local Cloud API is started with
`MESOCOSM_DEBUG_VERIFICATION_CODES=1`, `POST /auth/send-code` returns the
generated code as `debug_code`; the Host normalizes it to `debugCode` and the
panel shows it inline (and fills the code input). This flag is for local
debugging only and must never be set on a shared deployment. Without the flag
the response carries no `debug_code` field at all.

Browser OAuth and device authorization are **not implemented**: the cloud does
not currently expose a device authorization endpoint, and the browser OAuth
callback is pending upstream. The UI says so explicitly; it does not fake a
flow.

## Storage

- Service: `ctx.credentials` (DSH's durable credential store; survives DSH
  restart and refresh).
- Key: `mcl-cloud-space/account` — DSH requires `<scope>/<id>` (two lowercase
  hyphenated segments joined by `/`), and the scope must be the plugin name.
  Development builds before 2026-12-19 used `mcl.cloud-space.account`; that key
  makes the local credentials document unreadable on the next Host start, so
  delete or rename that record before using this build.
- Record: `{ kind: 'grant', payload: { version, apiBase, accessToken,
  refreshToken, expiresAt, refreshTokenExpiresAt, user, scope, sessionId } }`.
- `apiBase` is stored with the session. A session is ignored if the configured
  `apiBase` changes, so a token is never sent to a different deployment.
- No password, no token, and no part of a token is written to plugin files,
  logs, localStorage, or HTTP responses.

## Refresh and expiry

- Before an authenticated request, a token within 60 s of `expires_at` is
  refreshed. A 401 triggers one refresh and one replay of the same request.
- Refresh writes go through `ctx.credentials.modifyRecord`, which serializes
  read-decide-replace across DSH processes; an in-process promise deduplicates
  concurrent callers. If another process already rotated the token, its newer
  token is used instead of refreshing twice.
- A refresh rejected with 400/401/403 (invalid/revoked refresh token) deletes
  the record and returns `401 AUTH_REQUIRED`. Transport/timeout/5xx failures
  during refresh keep the record and return a retryable upstream error, so a
  temporary cloud outage does not log the user out.
- After a 401 replay is rejected again, the record is deleted and
  `AUTH_REQUIRED` is returned.

## Local persistence

Nothing about the session is browser state: the credential record is written
through `ctx.credentials`, and the DSH credentials provider watches
`$DSH_HOME/.credentials.yaml`. A page refresh, a bundle reinstall and a DSH
restart therefore all restore the same session through `GET /auth/status`.
The local dev launcher additionally keeps the Cloud API's SQLite DB and JWT
secret under `~/.dsh/mcl-cloud-dev/`, so restarting the API does not invalidate
the stored refresh token. Logging out is the only operation that deliberately
removes this persistent record.

The Agent tools (`cloud_space_*`) use the same `TokenStore` and `CloudClient`.
They never read a cookie or token from the browser; once the sidebar session is
valid, `cloud_space_list` / `inspect` / `invoke` / `compile` / `diagnostics`
work in the same DSH session and after a DSH restart.

## Logout

`POST /api/cloud-space/auth/logout` calls `POST /auth/logout` with the stored
refresh token (best effort, short timeout), then deletes the local record. A
failed cloud call does not prevent the local deletion. Pasting a token leaves
no refresh token, so logout only deletes locally.

## Response safety

- `/auth/status` and login responses contain only `authenticated`, safe user
  fields (`id`, `email`, `displayName`, `preferredLanguage`), expiry strings,
  `hasRefreshToken`, and deployment metadata (`apiBase`, `webOrigin`,
  `clientVersion`, `pendingOAuth`).
- Error messages are scrubbed of the current access/refresh token and of
  JWT/Bearer-shaped substrings before they leave the Host.
- Errors never include request headers, request URLs with credentials, or raw
  upstream bodies.
