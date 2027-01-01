// A scripted OpenAI-compatible model on the loopback. A chat message holding `[e2e:NAME]` runs
// the script NAME: each model call of that turn gets the script's next step, either one call of
// a tool or a final text. Every other request (titles, summaries) gets a plain "ok".
//
// The stub records what the Gateway sent it, so the harness can check what a real model would
// have seen: the tools offered, each tool result, and whether an image reached the model.
import { createServer } from "node:http";

const MARKER = /\[e2e:([a-z0-9-]+)\]/;

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";

const imagesOf = (content) =>
  Array.isArray(content) ? content.filter((part) => part?.type === "image_url").map((part) => part.image_url?.url ?? "") : [];

export async function startStubModel() {
  const scripts = new Map();
  let calls = 0;

  async function answer(body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const tools = (body.tools ?? []).map((t) => t?.function?.name).filter(Boolean);
    let at = -1;
    let name;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role !== "user") continue;
      name = MARKER.exec(textOf(messages[i].content))?.[1];
      if (name) {
        at = i;
        break;
      }
    }
    const script = name && scripts.get(name);
    if (!script || tools.length === 0) return { text: "ok" };
    const turn = messages.slice(at + 1);
    const step = turn.filter((m) => m.role === "assistant" && m.tool_calls?.length).length;
    const results = turn.filter((m) => m.role === "tool").map((m) => textOf(m.content));
    // Images the Gateway handed to the model during this turn: pixels, not a file path.
    const images = turn.flatMap((m) => imagesOf(m.content));
    const seen = { step, tools, results, last: results.at(-1) ?? "", images };
    script.seen.push(seen);
    if (step >= script.steps.length) return { text: "done" };
    const next = script.steps[step];
    // A step may wait before it answers, to order two turns against each other.
    return (await (typeof next === "function" ? next(seen) : next)) ?? { text: "done" };
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = (req.url ?? "").split("?")[0];
    const json = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "GET" && path.endsWith("/models")) {
      return json(200, { object: "list", data: [{ id: "gpt-4o", object: "model", owned_by: "e2e" }] });
    }
    if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
      return json(404, { error: { message: "not found", type: "invalid_request_error" } });
    }
    let body;
    let reply;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      reply = await answer(body);
    } catch (error) {
      console.error(`stub model: ${error.stack}`);
      return json(500, { error: { message: "stub failed", type: "server_error" } });
    }

    calls += 1;
    const message = reply.tool
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: `call_e2e_${calls}`, type: "function", function: { name: reply.tool, arguments: JSON.stringify(reply.args ?? {}) } },
          ],
        }
      : { role: "assistant", content: reply.text };
    const finish = reply.tool ? "tool_calls" : "stop";
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const base = { id: `chatcmpl-e2e-${calls}`, created: Math.floor(Date.now() / 1000), model: body.model };
    if (!body.stream) {
      return json(200, { ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage });
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (choices, extra = {}) =>
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`);
    const delta = reply.tool ? { ...message, tool_calls: [{ index: 0, ...message.tool_calls[0] }] } : message;
    send([{ index: 0, delta, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: finish }]);
    send([], { usage });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    /** Registers the steps of one turn; returns what the model saw at each call of it. */
    script(name, steps) {
      const script = { steps, seen: [] };
      scripts.set(name, script);
      return script.seen;
    },
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
