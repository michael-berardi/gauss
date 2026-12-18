import test from "node:test";
import assert from "node:assert/strict";
import { claudeLoggedIn } from "../src/cli.js";

test("doctor counts a Claude login only on an affirmative answer", () => {
  assert.equal(claudeLoggedIn({ ok: true, detail: '{"loggedIn": true, "authMethod": "claude.ai"}' }), true);
  assert.equal(claudeLoggedIn({ ok: true, detail: '{"loggedIn": false, "authMethod": "none"}' }), false, "exit 0 while signed out");
  assert.equal(claudeLoggedIn({ ok: true, detail: "{}" }), false);
  assert.equal(claudeLoggedIn({ ok: true, detail: "Not logged in" }), false);
  assert.equal(claudeLoggedIn({ ok: true, detail: "Logged in as someone" }), true);
  assert.equal(claudeLoggedIn({ ok: false, detail: "command not found" }), false);
  assert.equal(claudeLoggedIn({ ok: true, detail: "Not currently logged in" }), false);
  assert.equal(claudeLoggedIn({ ok: true, detail: "Logged in: false" }), false);
  assert.equal(claudeLoggedIn({ ok: true, detail: "Logged in using Claude account" }), true);
});
