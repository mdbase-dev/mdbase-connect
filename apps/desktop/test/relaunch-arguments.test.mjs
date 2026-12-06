import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { relaunchArguments } = createRequire(import.meta.url)("../dist/main/electron-update-backend.js");

test("an update the user installs relaunches the app with its window", () => {
  assert.deepEqual(relaunchArguments(["app", "--hidden", "mdbase-connect://paired"], false), ["mdbase-connect://paired"]);
  assert.deepEqual(relaunchArguments(["app"], false), []);
});

test("a scheduled install relaunches the app hidden, however it was started", () => {
  assert.deepEqual(relaunchArguments(["app"], true), ["--hidden"]);
  assert.deepEqual(relaunchArguments(["app", "--hidden"], true), ["--hidden"]);
});
