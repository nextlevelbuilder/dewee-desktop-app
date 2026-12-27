# Chat file open

Status: the server route is served upstream behind a server flag that is off by default. Every host keeps the feature dark until the server reports it on for the workspace.

An agent's reply may name a file the server stores for the conversation by a server-relative path (`/v1/files/...`). The client never holds a signed link or token for it. When the person clicks the file, the client asks the server for it again, naming the conversation and the path exactly as the agent wrote it, and the server decides.

## Capability

- `features.chat.children["chat.files"].state` in the workspace capability read. The client's feature id is `agent-files`; it is live only when both `chat` and its `files` child are `on`.
- `supports.chat_files` in `/meta` (server check; informational for the client).

While the capability is off, agent file paths render as their label only, as any other unopenable link does.

## Files a run delivered

A run may also deliver files without naming them in its text (an agent's `write_file` with delivery on). The client reads them from two places and accepts either shape, so it works before and after the relay sends a structured list:

- the stream's final `message.completed` event: `media` beside `message` (today `[{path, content_type, size}]`) or inside it (proposed `[{path, filename, mime_type, kind}]`);
- a history turn's `media_refs` (`[{path, mime_type, kind}]`, with `filename` when sent).

Each path loses its `ft` token, and the rest of its query and fragment, before it is checked under the path rule above; the rule itself never relaxes. A path whose file name is written as it is (a space, say, and no `%`) is percent-encoded once per segment, as the server decodes a path before it compares it. Only an agent's own turn keeps a path; any other file, or one whose path is refused, is shown by name only. The client keeps at most 20 files per turn.

Under the agent's message each file is a button named after the file that opens it through the request below; a file the text already links is shown once, where the text puts it. Where opening is off, files stay named cards. A reply of files only is kept, while it is the newest message on the device, until history lists its files; a streamed reply's files are carried onto its history copy while history lists none. A relay that returns no `media_refs` for a turn leaves no control for its files after a reload (or, for a reply of files only, a later turn). A screen reader hears a new reply as plain words with file names, never Markdown, a path or a token.

No `ft` token is kept on the client: the shared relay parsing takes it off every string of a stream event, a history turn and a refusal before anything else sees them, and each host takes it off once more before the page sees anything: the web Worker from the chat stream and history answers as text (so numbers keep every digit), and the desktop host from every stream frame and the history answer (`apps/desktop/src-tauri/src/auth/file_tokens.rs`). The relay sending no token at all is tracked upstream (nextlevelbuilder/dewee#4319).

### Images

A delivered file that is a raster image also shows as a thumbnail above its button, which opens a larger preview. An image the text already links gets the thumbnail alone. This uses the request below and nothing else, so it exists only where opening a file does.

- **Which.** PNG, JPEG, GIF and WebP only, never SVG or HTML. The type (or, when none came, the name) in the list of delivered files only decides whether to ask. The answer decides whether to show: it must be served as one of those types and its bytes must begin as that same type.
- **Size.** At most 10 MiB. The host stops reading past it. An image whose header gives more than 40 million pixels is not decoded either, as a small file can hold a very large picture. The file's button still opens both, up to the limit below.
- **When.** An image is read once its place comes within 400 px of the message log's visible part, and the read stops when it leaves again or its message is gone. At most three are read at once and at most 30 start in a minute, because the server counts each against the same limit as a click. After a `429` none start for a minute; then the images still near are read again. The server refuses a file until the reply that delivered it is saved, so a `403` is asked once more after five seconds. An image that got no answer (a lost connection, a `503`) is read again when its place next comes near or the device is back online. No other failure is retried while the message stays in view.
- **Kept.** In memory only, for the verified account and the open conversation: at most 60 answers and 40 MiB, so a row that scrolls back does not ask again. All are dropped when the conversation, workspace or account changes, and on sign-out. An image already shown therefore stays until then, even if the server would refuse it now.
- **Otherwise.** The thumbnail's place has one fixed size and says why there is no image (no access, no longer available, too large, can't reach Dewee, too many requests, no preview). The button stays.
- **Still.** The thumbnail shows an animated image's first frame; it plays in the larger preview.

Files a person attached are not covered: the server returns no path for them after a reload (nextlevelbuilder/dewee#4774).

A link in an agent's text to `/v1/files/...` on exactly the origin of the server the active account signed in to opens through the request below, as a relative path does; any other host, port, scheme or route (`/v1/media/` included) stays a link that opens as shown, without a token.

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
| Headers | Rebuilt: the type above, `attachment` with a safe name, `nosniff`, `default-src 'none'; sandbox`, `no-store`. No other upstream header is passed on. | Not applicable: the bytes of a file that is opened never reach the WebView. |
| Shown as | A passive file opens in a new tab cut off from the app (`opener` cleared); anything else is downloaded. | The file is saved in the app cache under a per-account folder, marked as downloaded from the internet (Windows mark of the web, macOS quarantine; Linux has no such mark). A passive file opens with the system viewer; anything else is shown in its folder and never run, and the person is told when it could not be marked. The folder is cleared on sign-out and account switch. |
| Image in the conversation | The page reads at most 10 MiB of the same answer and checks its bytes. | A separate command (`client_chat_file_image`) reads at most 10 MiB, checks the bytes, saves nothing and hands them to the WebView. The app can cancel it. |

Every click asks the server again; nothing is cached between opens. Refusals map to plain copy in English and Vietnamese (denied, gone, too large, off, offline with Try again, rate limited, not saved on this device, an answer that is not a file, a workspace switched away from, a link that can't be opened); only offline offers Try again; an ended sign-in goes through the app's own sign-in flow.

## Not covered yet

Shared rooms: the request names the person's own conversation only. Opening files from a room needs a room-scoped server operation first.
