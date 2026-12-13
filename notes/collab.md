# collab

**Goal:** share a link to the local Kaizen instance so others join a PR live: they see who is on the PR and where, type chat bubbles anywhere on the screen, and collaborate on the review.

**Status:** planned, not started.

**Decisions**
- 12-13 guests collaborate (comment, follow up, request rounds), not only watch (user's choice)
- 12-13 exposure = a cloudflared quick tunnel (user's choice)
- 12-13 the owner approves every request to join a session (user's choice)
- 12-13 opt-in: off by default in the config (user's choice)
- 12-13 guests sign in with their GitHub account (user's choice)
- 12-13 sign-in uses Kaizen's own OAuth App by default; the config can name another (user's choice)

## Constraint

Never tunnel port 4101 or 4100. The Vite proxy adds `X-Kaizen-Token` to every `/api` request, so a tunnel to 4101 gives anyone the owner's powers: rounds, push, GitHub posts, approvals, the test command (free text run with `sh -c`), open in editor. `refuse` in `guard.ts` stays as it is.

## Config

`$XDG_CONFIG_HOME/kaizen/config.json` (else `~/.config`), beside `agents.json`:

```json
{ "collab": { "enabled": true, "allow": ["alice", "@my-org"] } }
```

- `enabled` missing or false: no 4102 listener, no cloudflared, no share or join routes, no presence socket. The server enforces it; the UI hides Share from `/api/me` `collab: false`.
- `githubClientId` (optional): defaults to Kaizen's OAuth App, whose client ID `Ov23liZropZTsTmfGBjZ` ships in the source. Set it to use an OAuth App of your own with device flow on. A client ID is public and the device flow needs no secret, so the config never holds one.
- `allow` (optional): GitHub logins and `@org`s that may ask to join; others are refused before the owner sees them. The owner still approves each one.
- Document it in `docs/configuration.md`.

## Architecture

- **Guest listener** `127.0.0.1:4102`, in the server's process so it shares pub/sub with 4100. cloudflared points only at it.
  - Host must equal the tunnel hostname read at session start; Origin, `Sec-Fetch-Site` and JSON content-type checks as in `refuse`.
  - Routes are an allowlist, each bound to the session cookie and the one shared PR.
  - Serves the built `web/dist`. Never proxy to the Vite dev server: its `/@fs/` serves files from disk.
  - Sends the same CSP as 4101: move `policy()` out of `web/vite.config.ts` into a module both use.
- **PR reads for guests** query the DB only. `GET /api/prs/:id` runs `showPullRequest`, which starts triage (a `claude` call), so guests never reach it.
- **One app, two roles.** `GET /api/me` → `{ collab, role: 'owner'|'guest', login, prId }`. The UI hides owner actions; the server refuses them.
- **Realtime** = Bun's built-in WebSocket pub/sub, topic `pr:<id>`, no dependency, nothing stored.
  - Owner: `/api/live` on 4100 through the Vite proxy with `ws: true`. Guest: same path on 4102.
  - Messages: `join {login, avatar, color}`, `where {view, file}`, `cursor {file, x, y}`, `chat {text, file, x, y}`, `leave`, `invalidate {comments|runs|discussion|…}`.
  - `invalidate` replaces the six polling loops (`PullRequestView.tsx` 158, 179, 220; `Discussion.tsx` 75; `Rounds.tsx` 464; `TestCheck.tsx` 24).
  - WebSocket, not SSE: quick tunnels are said not to carry SSE (unchecked).
- **Cursors and bubbles** anchor to the content, not the viewport: x as a fraction of the nearest `[data-file]` element's width, y in pixels from its top; outside the diff, relative to the page. `/` opens a bubble at the cursor (j, k, n, v are taken), text streams as typed, Esc closes, it fades after a few seconds. Bubbles render as plain text.
- **Presence UI:** avatars in the PR header, and beside the file each person views in the file tree.

## Session

1. **Start.** Share on the PR page spawns `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:4102`, reads `https://<words>.trycloudflare.com` from stderr, and shows the link with a random path secret appended. Sessions live in memory: a server restart ends them.
2. **Sign in.** The guest opens the link. The guest server starts GitHub's device flow; the guest enters the code at `github.com/login/device`. The server polls for the token, calls `GET /user` once for login, id and avatar, and drops the token. No scopes.
   - Device flow, not the web flow: the web flow needs a registered callback URL, and a quick tunnel's hostname changes each start.
3. **Request.** The guest waits in a lobby with an `__Host-` cookie (HttpOnly, Secure, SameSite=Strict). One pending request per browser, a cap on the total; refused at once when `allow` is set and the login is not in it.
4. **Approve.** The owner gets a prompt and a desktop notification (`notify.ts`) with the login, avatar, the login's permission on the repo (`gh api` as the owner), and `CF-Connecting-IP` / `CF-IPCountry`. Admit or Deny.
5. **During.** The owner removes one guest, or ends the session: cloudflared stops and every guest cookie is void.

## Permissions

| Guest | Owner only |
|---|---|
| Read the PR, diff, rounds, discussion | Send a round, push, discard |
| Presence, cursors, chat bubbles | Approve gates (mise and others) |
| Add, edit, delete own comments, follow-ups, kinds | Test check, code review, ask the agent, triage, grouping |
| Request a round (owner approves) | Post to GitHub, open in editor, set the test command or clone |

Viewed files stay the owner's; a guest keeps their own in localStorage.

## Data

- `review_comments.author TEXT`: GitHub login, null = owner. The agent prompt names the author; the agent already writes replies to the comment's author.
- The pending round marks guest comments with their author, so the owner sees who wrote what before Send.

## Risks

- **Prompt injection.** Guest comments reach the agent, which runs as the owner. Trust an admitted guest like a PR author.
- **Device-code phishing.** Someone holding the link can send the device code to another person, who then signs in with their account for the sender's session. The owner's approval, the repo-permission line and the IP/country line limit it.
- **Private code.** Anyone admitted reads the PR's diff. The repo-permission line shows whether the guest can already read it on GitHub.
- **Quick tunnels:** new URL each start, no uptime guarantee, `cloudflared` must be installed (mise can install it). A named tunnel with Cloudflare Access is a later option.

## Kaizen OAuth App

- Registered by the maintainer on NexPB as an OAuth App, client ID `Ov23liZropZTsTmfGBjZ` (12-13): device flow on, no scopes asked; the callback URL is required by the form but unused.
- The device flow never redirects, so the tunnel's changing hostname needs no registered callback. GitHub's device code answer has no `verification_uri_complete`: the guest types the code at `github.com/login/device` (checked 12-13).
- The guest's GitHub authorize page names "Kaizen" and NexPB, not the owner; the grant stays in the guest's GitHub settings under Authorized OAuth Apps until they revoke it.
- If GitHub suspends the app or the maintainer deletes it, every instance on the default loses sign-in; `githubClientId` is the way out.

## Slices

0. Config file and the opt-in, enforced on the server. (The Kaizen OAuth App is registered.)
1. Presence and chat bubbles between the owner's own tabs (`/api/live` on 4100).
2. Guest listener on 4102: `web/dist`, shared CSP, `/api/me`, DB-only PR reads. Test without a tunnel.
3. GitHub device-flow sign-in, lobby, approve/deny, remove guest, end session.
4. Spawn cloudflared, read its URL, pin Host to it.
5. Guest comments with `author`, plus the `invalidate` broadcast.
6. Request a round.

Each slice is user-visible: get the user's OK before it lands on master. Update `SECURITY.md` ("The API listens on 127.0.0.1 only") and `PRODUCT.md` (one owner) in the slice that ships guests.

## Open

- Does `GET /repos/{owner}/{repo}/collaborators/{user}/permission` need push access from the owner? If so, the permission line only shows on repos the owner can push to.
- Do guests see the run log and the discussion live, or only finished results?
- GitHub's rate limits on the device flow apply per app, so every instance on the default client ID shares them. Check the limits before shipping the default.
