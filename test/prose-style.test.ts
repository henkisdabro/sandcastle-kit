// The repository's prose style, held here rather than asked for in AGENTS.md: hyphens with spaces
// ( - ) stand in for em dashes, and prose is British English. Code keeps its own spelling, so
// fences, inline code, HTML tags and URLs are stripped before the words are matched.
//
//   pnpm test:file test/prose-style.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const KIT = dirname(dirname(fileURLToPath(import.meta.url)));
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: KIT, encoding: "utf8" }).split("\0").filter(Boolean);
const read = (p: string) => {
  try {
    return readFileSync(join(KIT, p), "utf8");
  } catch {
    return ""; // deleted in the working tree but still in the index
  }
};

// Built from its code point: written as the character, this file would fail its own check.
const EM_DASH = String.fromCodePoint(0x2014);
const TEXT = /\.(ts|tsx|mjs|sh|md|json|yml|yaml|html|css)$|^bin\/|^\.githooks\//;

test("no tracked text file holds an em dash", () => {
  const found = tracked.filter((p) => TEXT.test(p) && read(p).includes(EM_DASH));
  assert.deepEqual(found, [], "write a spaced hyphen ( - ) instead");
});

// US spellings a model reaches for first. A word that is also an identifier or a product's own
// state (`color:` in CSS, Linear's `canceled`) only matters in prose, which is all `prose` keeps.
const US = /\b(behaviors?|behavioral|analyz(e|ed|es|ing)|optimiz(e|ed|es|ing|ation)|organizations?|recogniz(e|ed|es|ing)|favor(s|ed|ite)?|colors?|colored|coloring|center(ed|s)?|initializ(e|ed|es|ing)|summariz(e|ed|es|ing)|prioritiz(e|ed|es|ing))\b/i;
const prose = (md: string) =>
  md
    // Blank a fence's lines rather than drop them, so a hit's line number stays the file's.
    .replace(/^(```|~~~)[\s\S]*?^\1/gm, (fence) => fence.replace(/[^\n]/g, ""))
    .replace(/`[^`\n]*`/g, "")
    .replace(/<[^>\n]*>/g, "")
    .replace(/\]\([^)\n]*\)/g, "]")
    .replace(/https?:\/\/\S+/g, "");

const usHits = (paths: string[], body: (p: string) => string) =>
  paths.flatMap((p) =>
    prose(body(p))
      .split("\n")
      .flatMap((line, i) => {
        const m = line.match(US);
        return m ? [`${p}:${i + 1}: ${m[0]}`] : [];
      }),
  );

test("a US spelling in prose is found, and one in code is not", () => {
  const files: Record<string, string> = {
    "a.md": "The behavior changed.\n`color: red` and <div align=\"center\"> are code.\n",
    "b.md": "```css\n.x { color: red }\n```\nWe analyse, and colour it.\nThe organization.\n",
  };
  assert.deepEqual(usHits(Object.keys(files), (p) => files[p]), ["a.md:1: behavior", "b.md:5: organization"]);
});

test("the tracked Markdown is written in British English", () => {
  // CHANGELOG.md quotes released text, which is never rewritten.
  const md = tracked.filter((p) => p.endsWith(".md") && p !== "CHANGELOG.md");
  assert.deepEqual(usHits(md, read), []);
});
