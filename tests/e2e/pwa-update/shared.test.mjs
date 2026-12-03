// Unit tests for the harness helpers: node --test shared.test.mjs
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { localPath } from "./shared.mjs";

test("a Git Bash drive path names that drive on Windows", () => {
  assert.equal(localPath("/d/Temp/evidence", "win32"), "D:\\Temp\\evidence");
  assert.equal(localPath("/c", "win32"), "C:\\");
  assert.equal(localPath("D:\\Temp\\evidence", "win32"), "D:\\Temp\\evidence");
  assert.equal(localPath("D:/Temp/evidence", "win32"), "D:\\Temp\\evidence");
});

test("an absolute path without a drive is refused on Windows", () => {
  assert.throws(() => localPath("/tmp/evidence", "win32"), /has no drive/);
  assert.throws(() => localPath("\\Temp\\evidence", "win32"), /has no drive/);
});

test("a network share is kept on Windows", () => {
  assert.equal(localPath("\\\\server\\share\\x", "win32"), "\\\\server\\share\\x");
  assert.equal(localPath("//server/share/x", "win32"), "\\\\server\\share\\x");
});

test("an empty folder is refused", () => {
  for (const platform of ["win32", "linux"]) {
    assert.throws(() => localPath("", platform), /must not be empty/);
    assert.throws(() => localPath("  ", platform), /must not be empty/);
  }
});

test("other systems resolve the path as given", () => {
  assert.equal(localPath("/d/Temp/evidence", "linux"), resolve("/d/Temp/evidence"));
  assert.equal(localPath("evidence", "linux"), resolve("evidence"));
});
