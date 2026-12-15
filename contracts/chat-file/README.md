# Chat file open (proposal)

Status: **proposal**. The client side is built and switched off; the server route is not merged upstream yet. Every host keeps the feature dark until the server reports it on.

An agent's reply may name a file the server stores for the conversation by a server-relative path (`/v1/files/...`). The client never holds a signed link or token for it. When the person clicks the file, the client asks the server for it again, naming the conversation and the path exactly as the agent wrote it, and the server decides.

## Capability

- `features.chat.children["chat.files"].state` in the workspace capability read. The client's feature id is `agent-files`; it is live only when both `chat` and its `files` child are `on`.
- `supports.chat_files` in `/meta` (server check; informational for the client).

While the capability is off, agent file paths render as their label only, as any other unopenable link does.

## Request

`POST /api/client/v1/workspaces/{workspace}/chat/files/open`

```json
{ "session_key": "<the person's own conversation>", "path": "/v1/files/..." }
```

- `session_key` follows the one session key rule (`packages/core/src/session-key.ts`).
- `path` is an agent file path (`isAgentFilePath` in `packages/core/src/chat-file.ts`, `is_agent_file_path` in the desktop host): exactly `/v1/files/` and more, at most 1024 characters, with no `..`, empty segment, backslash, query, fragment, space or control character, and percent escapes that are well formed, decode to UTF-8 and add no `/`. `path-vectors.json` lists the accepted and refused paths every host tests.
- No other key is sent, and the route takes no query.

## Answer

- `200`: the file's bytes, with `Content-Type`, `Content-Disposition: attachment` with a file name, and `Content-Length`.
- `403 file_forbidden`, `404 file_not_found` (gone or expired), `413 file_too_large`, `429` with `Retry-After`, `503`.
- `404 not_found` while the server's route is switched off.

## What each host does with it

| | Web (Worker BFF) | Desktop (native host) |
| --- | --- | --- |
| Request | Same-origin POST with the session cookie and CSRF token; the Worker checks the exact body shape before any upstream call and adds the bearer. | The host checks the request again and sends it with the stored bearer. Redirects are never followed. |
| Size | At most 50 MiB, counted as the bytes pass, whatever length was declared. A larger file gets exactly 50 MiB through before the download fails, so the page tells it from a lost connection. | The same. |
| Type | Only `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `application/pdf`, `text/plain`, `text/markdown` and `text/csv` keep their type; anything else, `text/html` and `image/svg+xml` included, is served as `application/octet-stream`. | The same list decides; the saved name's extension must also be passive (`png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`, `txt`, `md`, `csv`). |
| Headers | Rebuilt: the type above, `attachment` with a safe name, `nosniff`, `default-src 'none'; sandbox`, `no-store`. No other upstream header is passed on. | Not applicable: the bytes never reach the WebView. |
| Shown as | A passive file opens in a new tab cut off from the app (`opener` cleared); anything else is downloaded. | The file is saved in the app cache under a per-account folder, marked as downloaded from the internet (Windows mark of the web, macOS quarantine; Linux has no such mark). A passive file opens with the system viewer; anything else is shown in its folder and never run, and the person is told when it could not be marked. The folder is cleared on sign-out and account switch. |

Every click asks the server again; nothing is cached between opens. Refusals map to plain copy in English and Vietnamese (denied, gone, too large, off, offline with Try again, rate limited, not saved on this device, an answer that is not a file, a workspace switched away from, a link that can't be opened); only offline offers Try again; an ended sign-in goes through the app's own sign-in flow.

## Not covered yet

Shared rooms: the request names the person's own conversation only. Opening files from a room needs a room-scoped server operation first.
