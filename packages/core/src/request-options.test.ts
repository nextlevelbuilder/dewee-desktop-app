import { describe, expect, it, vi } from "vitest";
import { classifyError } from "./classify-error";
import { createFixtureTransport } from "./fixture-transport";
import { ClientError, clientReasonOf, isAbortError, isNoAnswer, NoAnswerError, RpcError } from "./transport";

describe("no-answer marker", () => {
  it("marks a transport's no-answer error, and keeps its code and classification", () => {
    const lost = new NoAnswerError();
    expect(isNoAnswer(lost)).toBe(true);
    expect(lost).toBeInstanceOf(RpcError);
    expect(lost.name).toBe("NoAnswerError");
    // Read exactly as an unflagged UNAVAILABLE from the server was, so no existing caller changes.
    expect(classifyError(lost)).toEqual(classifyError(new RpcError({ code: "UNAVAILABLE", message: "x" })));
    // A side effect's no-answer keeps the code its host gave it.
    const effect = new NoAnswerError({ code: "INTERNAL", message: "No answer; the outcome is unknown." });
    expect(isNoAnswer(effect)).toBe(true);
    expect(classifyError(effect)).toMatchObject({ kind: "unknown", code: "INTERNAL", serverRetryable: false });
  });

  it("an error with no code that is not a server error is still no answer, as before", () => {
    expect(isNoAnswer(new TypeError("Failed to fetch"))).toBe(true);
    expect(isNoAnswer({ code: "" })).toBe(true);
  });

  it("a server's answer and a caller's cancellation are not", () => {
    expect(isNoAnswer(new RpcError({ code: "UNAVAILABLE", message: "busy" }))).toBe(false);
    expect(isNoAnswer(new RpcError({ code: "", message: "no code" }))).toBe(false);
    expect(isNoAnswer({ code: "INTERNAL" })).toBe(false);
    const abort = new DOMException("stop", "AbortError");
    expect(isAbortError(abort)).toBe(true);
    expect(isNoAnswer(abort)).toBe(false);
    // A deadline is not the caller's cancellation.
    expect(isAbortError(new DOMException("late", "TimeoutError"))).toBe(false);
  });
});

describe("client-written failure marker", () => {
  it("names a failure this client wrote, keeps its code for the classifier, and survives a copy", () => {
    const err = new ClientError("no-workspace", { code: "NOT_FOUND", message: "No workspace is open.", retryable: true });
    expect(err).toBeInstanceOf(RpcError);
    expect(clientReasonOf(err)).toBe("no-workspace");
    expect(clientReasonOf({ ...err })).toBe("no-workspace");
    expect(classifyError(err)).toMatchObject({ kind: "not-found", retryable: true });
    expect(isNoAnswer(err)).toBe(false);
  });

  it("is absent from a server's error and from anything that only looks like one", () => {
    expect(clientReasonOf(new RpcError({ code: "NOT_FOUND", message: "gone" }))).toBeUndefined();
    expect(clientReasonOf({ clientReason: "made-up" })).toBeUndefined();
    expect(clientReasonOf(null)).toBeUndefined();
    expect(clientReasonOf("no-workspace")).toBeUndefined();
  });
});

describe("fixture transport request options", () => {
  it("passes the options to the handler", async () => {
    const handler = vi.fn(() => "ok");
    const t = createFixtureTransport({ "agents.list": handler });
    const signal = new AbortController().signal;
    await t.request("agents.list", { a: 1 }, { signal, fresh: true });
    expect(handler).toHaveBeenCalledWith({ a: 1 }, expect.any(Function), { signal, fresh: true });
  });

  it("rejects with an AbortError as soon as the signal aborts, even if the handler never answers", async () => {
    const t = createFixtureTransport({ "agents.list": () => new Promise(() => {}) });
    const controller = new AbortController();
    const answer = t.request("agents.list", undefined, { signal: controller.signal });
    controller.abort();
    await expect(answer).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses a request whose signal has already aborted without asking the handler", async () => {
    const handler = vi.fn(() => "ok");
    const t = createFixtureTransport({ "agents.list": handler });
    await expect(t.request("agents.list", undefined, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers normally when the signal never aborts", async () => {
    const t = createFixtureTransport({ "agents.list": () => Promise.resolve({ agents: [] }) });
    await expect(t.request("agents.list", undefined, { signal: new AbortController().signal })).resolves.toEqual({ agents: [] });
  });
});
