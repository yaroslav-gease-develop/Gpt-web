import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("the curator FAQ uses the approved support-link wording", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const answer = html.match(/Как написать куратору\?<\/span>\s*<strong>([\s\S]*?)<\/strong>/u);
  assert.ok(answer, "the curator FAQ answer is present");
  const supportLink = answer[1].match(/<a\b[^>]*href="#support-request-heading"[^>]*>([^<]*)<\/a>/u);
  assert.ok(supportLink, "the FAQ links to the support form");
  assert.equal(supportLink[1], "«Поддержку»");
});
