/**
 * Takes the server's `ft` file token off a chat answer before it reaches the browser. The server
 * signs every file URL in a message it delivers (`/v1/files/...?ft=...`), in the text and in the
 * list of files a run delivered; the token opens the file for whoever holds it, and the app opens
 * an agent's file through the relay's open route instead, by its path alone. The app takes the
 * token off too: this is the same rule applied once more, where the answer leaves the server side.
 *
 * Every string in the answer is cleaned as a JSON value, not as raw bytes: the server writes `&`
 * in JSON as `&`, which a pattern over the raw text would not see.
 */
import { withoutFileTokens } from "@dewee/core/chat-file";

/** The longest stream line held while waiting for its end; past it, the held text goes on cleaned as text. */
const MAX_LINE = 4 * 1024 * 1024;

/** `value` with the token taken off every string in it, at any depth. */
export function withoutTokensDeep(value: unknown): unknown {
  if (typeof value === "string") return withoutFileTokens(value);
  if (Array.isArray(value)) return value.map(withoutTokensDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = withoutTokensDeep(v);
    return out;
  }
  return value;
}

/** A JSON text with the token taken off every string in it; text that is not JSON is cleaned as text. */
export function withoutTokensJson(text: string): string {
  if (!text.includes("ft=")) return text;
  try {
    return JSON.stringify(withoutTokensDeep(JSON.parse(text)));
  } catch {
    return withoutFileTokens(text);
  }
}

/** One stream line (its end of line taken off) cleaned: a `data:` field's JSON as JSON, anything else as text. */
function cleanLine(line: string): string {
  if (!line.startsWith("data:")) return withoutFileTokens(line);
  const value = line.slice(5).replace(/^ /, "");
  return `data: ${withoutTokensJson(value)}`;
}

/**
 * An event stream with the token taken off every `data:` field, line by line as lines end, so a
 * token split across two chunks is still found. Lines keep their own end of line.
 */
export function withoutTokensStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let held = "";
  const flushLines = (controller: TransformStreamDefaultController<Uint8Array>, final: boolean) => {
    let out = "";
    for (let end = held.indexOf("\n"); end >= 0; end = held.indexOf("\n")) {
      const line = held.slice(0, end);
      const cr = line.endsWith("\r");
      out += `${cleanLine(cr ? line.slice(0, -1) : line)}${cr ? "\r\n" : "\n"}`;
      held = held.slice(end + 1);
    }
    if (final || held.length > MAX_LINE) {
      out += cleanLine(held);
      held = "";
    }
    if (out) controller.enqueue(encoder.encode(out));
  };
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        held += decoder.decode(chunk, { stream: true });
        flushLines(controller, false);
      },
      flush(controller) {
        held += decoder.decode();
        flushLines(controller, true);
      },
    }),
  );
}

/**
 * `res` with the token taken off its body: an event stream as it streams, a JSON answer whole.
 * Any other answer, or one without a body, is returned as it is.
 */
export async function withoutFileTokensResponse(res: Response): Promise<Response> {
  if (!res.body) return res;
  const type = res.headers.get("content-type") ?? "";
  const init = { status: res.status, statusText: res.statusText, headers: res.headers };
  if (/^text\/event-stream\b/i.test(type)) return new Response(withoutTokensStream(res.body), init);
  if (/^application\/json\b/i.test(type)) return new Response(withoutTokensJson(await res.text()), init);
  return res;
}
