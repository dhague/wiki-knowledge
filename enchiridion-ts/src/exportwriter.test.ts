/** Integration tests for exportwriter.ts, against real temporary git repos. */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as git from "isomorphic-git";
import {
  runExport,
  vaultPageRefs,
  ExportDirtyError,
  ExportRawCollisionError,
  ExportStartPageError,
  ExportTargetIsDirectoryError,
  ExportTargetNotEmptyError,
} from "./exportwriter.js";
import { setOutputSink } from "./output.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "export-writer-test-"));
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function initRepo(root: string): Promise<void> {
  await git.init({ fs, dir: root });
  // Set up minimal git config so commits work
  await git.setConfig({ fs, dir: root, path: "user.name", value: "test" });
  await git.setConfig({
    fs,
    dir: root,
    path: "user.email",
    value: "test@example.com",
  });
}

async function commitAll(root: string, message: string): Promise<void> {
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message,
    author: { name: "test", email: "test@example.com" },
    committer: { name: "test", email: "test@example.com" },
  });
}

const CONCEPT_A = `---
title: Alpha Concept
summary: The first concept.
tags:
  - alpha
kind: concept
---

Body of alpha concept.
`;

const CONCEPT_B = `---
title: Beta Concept
summary: The second concept.
tags:
  - beta
kind: concept
---

See [Alpha Concept](alpha-concept.md).
`;

async function setupVault(root: string): Promise<void> {
  await initRepo(root);
  writeFile(root, "wiki/concepts/alpha-concept.md", CONCEPT_A);
  writeFile(root, "wiki/concepts/beta-concept.md", CONCEPT_B);
  await commitAll(root, "initial");
}

// ---------------------------------------------------------------------------
// runExport — basic output
// ---------------------------------------------------------------------------

test("runExport: produces index.html and page HTML files", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });
  assert.ok(fs.existsSync(outDir), "output dir should exist");
  assert.ok(
    fs.existsSync(path.join(outDir, "index.html")),
    "should have index.html",
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "wiki", "concepts", "alpha-concept.html")),
    "should have alpha-concept.html",
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "tags", "alpha.html")),
    "should have tags/alpha.html",
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "wiki", "concepts", "index.html")),
    "should have wiki/concepts/index.html",
  );
});

test("runExport: index.html mentions total page count", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });
  const idx = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.ok(idx.includes("2 pages"), "index should show '2 pages'");
});

// ---------------------------------------------------------------------------
// runExport — dirty-tree check
// ---------------------------------------------------------------------------

test("runExport: refuses a dirty exported subtree, naming the files", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(root, "wiki/concepts/alpha-concept.md", "dirty"); // tracked, modified
  writeFile(root, "wiki/concepts/new-page.md", "untracked"); // untracked
  await assert.rejects(
    () => runExport(root, { out: path.join(root, "web") }),
    (err: unknown) => {
      if (!(err instanceof ExportDirtyError)) {
        assert.fail(`expected ExportDirtyError, got ${String(err)}`);
      }
      assert.deepEqual(
        [...err.dirtyFiles].sort(),
        ["wiki/concepts/alpha-concept.md", "wiki/concepts/new-page.md"],
        "the error carries every dirty path in the exported subtree",
      );
      for (const file of err.dirtyFiles) {
        assert.ok(
          err.message.includes(file),
          `the refusal message names ${file}`,
        );
      }
      return true;
    },
  );
});

test("runExport: --allow-dirty bypasses dirty check", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(root, "wiki/concepts/alpha-concept.md", "dirty");
  const outDir = path.join(root, "web");
  await assert.doesNotReject(() =>
    runExport(root, { out: outDir, allowDirty: true }),
  );
  assert.ok(fs.existsSync(path.join(outDir, "index.html")));
});

test("runExport: raw/ dirty check only when --raw is set", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(root, "raw/doc.md", "untracked raw");
  await assert.doesNotReject(
    () => runExport(root, { out: path.join(root, "web1") }),
    "raw/ dirty file should not block export without --raw",
  );
  await assert.rejects(
    () => runExport(root, { out: path.join(root, "web2"), raw: true }),
    (err: unknown) => err instanceof ExportDirtyError,
    "raw/ dirty file should block export with --raw",
  );
});

// ---------------------------------------------------------------------------
// runExport — non-empty target
// ---------------------------------------------------------------------------

test("runExport: throws ExportTargetNotEmptyError when target is non-empty", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  fs.mkdirSync(outDir);
  writeFile(root, "web/existing.html", "old content");
  await assert.rejects(
    () => runExport(root, { out: outDir, allowDirty: true }),
    (err: unknown) => err instanceof ExportTargetNotEmptyError,
    "should refuse non-empty target without --force",
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "existing.html")),
    "old content preserved on failure",
  );
});

test("runExport: --force overwrites non-empty target", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  fs.mkdirSync(outDir);
  writeFile(root, "web/existing.html", "old content");
  await assert.doesNotReject(() =>
    runExport(root, { out: outDir, allowDirty: true, force: true }),
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "index.html")),
    "new index.html should exist",
  );
  assert.ok(
    !fs.existsSync(path.join(outDir, "existing.html")),
    "old content should be gone",
  );
});

// ---------------------------------------------------------------------------
// runExport — atomic write (partial failure leaves existing site intact)
// ---------------------------------------------------------------------------

test("runExport: existing site untouched when vault has no wiki/ directory", async () => {
  const root = tmpDir();
  // Create a git repo with an existing site but no wiki/
  await initRepo(root);
  await commitAll(root, "empty");
  const outDir = path.join(root, "web");
  fs.mkdirSync(outDir);
  writeFile(root, "web/existing.html", "old content");
  await runExport(root, { out: outDir, allowDirty: true, force: true });
  assert.ok(fs.existsSync(path.join(outDir, "index.html")));
});

// ---------------------------------------------------------------------------
// runExport — starters override
// ---------------------------------------------------------------------------

test("runExport: starters override front page get-started block", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    starters: [
      { pageRef: "wiki/concepts/beta-concept.md", annotation: "Start here" },
    ],
  });
  const idx = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.ok(
    idx.includes("Beta Concept"),
    "should show Beta Concept in starters",
  );
  assert.ok(idx.includes("Start here"), "should show annotation");
});

// ---------------------------------------------------------------------------
// runExport — mobile-responsive output
// ---------------------------------------------------------------------------

/** Every file under `dir`, as [relative path, bytes]. */
function readAllFiles(dir: string): Array<[string, Buffer]> {
  const found: Array<[string, Buffer]> = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else
        found.push([
          path.relative(dir, abs).split(path.sep).join("/"),
          fs.readFileSync(abs),
        ]);
    }
  };
  walk(dir);
  return found;
}

/** Every .html file under `outDir`, as [output-relative path, content]. */
function readHtmlTree(outDir: string): Array<[string, string]> {
  return readAllFiles(outDir)
    .filter(([rel]) => rel.endsWith(".html"))
    .map(([rel, bytes]) => [rel, bytes.toString("utf8")]);
}

/** Vault with a raw document too, for the --raw assertions. */
async function setupVaultWithRaw(root: string): Promise<void> {
  await setupVault(root);
  writeFile(root, "raw/transcript.md", "# Raw transcript\n\nContent.\n");
  await commitAll(root, "add raw");
}

test("runExport: writes the shared stylesheet once, at the output root", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  const cssPath = path.join(outDir, "assets", "style.css");
  assert.ok(fs.existsSync(cssPath), "assets/style.css should be written");
  const css = fs.readFileSync(cssPath, "utf8");
  assert.ok(
    css.includes("/* Sakura.css v"),
    "stylesheet should carry the vendored framework's licence header",
  );
  assert.ok(
    css.includes("nav.wiki-nav"),
    "stylesheet should carry the sticky-nav supplement",
  );

  const cssFiles = readAllFiles(outDir)
    .filter(([rel]) => rel.endsWith(".css"))
    .map(([rel]) => rel);
  assert.deepEqual(cssFiles, ["assets/style.css"]);
});

test("runExport: every generated page carries the viewport meta tag", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const pages = readHtmlTree(outDir);
  assert.ok(pages.length >= 6, "fixture should produce a full site");
  for (const [rel, html] of pages) {
    assert.ok(
      html.includes(
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
      ),
      `${rel} should carry the viewport meta tag`,
    );
  }
});

test("runExport: every page's stylesheet link resolves to the written file", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const pages = readHtmlTree(outDir);
  const depths = new Set<number>();
  for (const [rel, html] of pages) {
    const href = /<link rel="stylesheet" href="([^"]+)">/.exec(html)?.[1];
    assert.ok(href, `${rel} should link the shared stylesheet`);
    assert.ok(!href.startsWith("/"), `${rel}: href must be relative`);
    const resolved = path.join(
      path.dirname(path.join(outDir, rel)),
      href.split("/").join(path.sep),
    );
    assert.ok(
      fs.existsSync(resolved),
      `${rel}: href "${href}" should resolve to a real file`,
    );
    depths.add(rel.split("/").length - 1);
  }
  // The fixture spans the root, one level deep and two levels deep.
  assert.deepEqual([...depths].sort(), [0, 1, 2]);
});

test("runExport: no page inlines the framework CSS", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  for (const [rel, html] of readHtmlTree(outDir)) {
    assert.ok(
      !html.includes("<style"),
      `${rel} must link the shared stylesheet, not inline it`,
    );
  }
});

// ---------------------------------------------------------------------------
// runExport — --no-css
// ---------------------------------------------------------------------------

test("runExport: --no-css writes no assets directory and no page links the stylesheet", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    raw: true,
    noCss: true,
  });

  assert.ok(
    !fs.existsSync(path.join(outDir, "assets")),
    "the stylesheet's directory must not appear when it would hold nothing",
  );
  for (const [rel, html] of readHtmlTree(outDir)) {
    assert.ok(
      !html.includes("<link"),
      `${rel} should carry no toolkit stylesheet link`,
    );
    assert.ok(!html.includes("Sakura"), `${rel} should carry no toolkit CSS`);
    assert.ok(
      html.includes('class="wiki-nav"'),
      `${rel} keeps the semantic markup a host can style`,
    );
  }
});

test("runExport: --no-css is byte-identical to the default export apart from the stylesheet and its link", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  fs.mkdirSync(path.join(root, "raw", "reports"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "reports", "probe.png"), PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const plain = path.join(root, "web-plain");
  const stripped = path.join(root, "web-nocss");
  await runExport(root, { out: plain, allowDirty: true, raw: true });
  await runExport(root, {
    out: stripped,
    allowDirty: true,
    raw: true,
    noCss: true,
  });

  const plainTree = readAllFiles(plain);
  const strippedTree = readAllFiles(stripped);
  assert.deepEqual(
    strippedTree.map(([rel]) => rel).sort(),
    plainTree
      .map(([rel]) => rel)
      .sort()
      .filter((rel) => rel !== "assets/style.css"),
    "the only file difference is the stylesheet",
  );

  const strippedByName = new Map(strippedTree);
  const linkLine = /<link rel="stylesheet" href="[^"]*">\n/;
  for (const [rel, bytes] of plainTree) {
    if (rel === "assets/style.css") continue;
    const other = strippedByName.get(rel);
    assert.ok(other, `${rel} should be present in the --no-css export`);
    if (rel.endsWith(".html")) {
      const styled = bytes.toString("utf8");
      const match = linkLine.exec(styled);
      assert.ok(match, `${rel} should carry exactly the stylesheet link line`);
      assert.equal(
        other.toString("utf8"),
        styled.replace(linkLine, ""),
        `${rel} should differ from the default export only by the link line`,
      );
    } else {
      assert.ok(
        bytes.equals(other),
        `${rel} should be byte-identical to the default export`,
      );
    }
  }
});

test("runExport: the default wiki title is the vault root directory name", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  const expected = path.basename(root);
  for (const [rel, html] of readHtmlTree(outDir)) {
    assert.ok(
      html.includes(`<span class="wiki-nav-title">${expected}</span>`),
      `${rel} nav should show the vault directory name "${expected}"`,
    );
  }
});

test("runExport: an explicit title is used instead of the directory name", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, title: "Team Wiki" });

  for (const [rel, html] of readHtmlTree(outDir)) {
    assert.ok(
      html.includes('<span class="wiki-nav-title">Team Wiki</span>'),
      `${rel} nav should show the supplied title`,
    );
    assert.ok(
      !html.includes(path.basename(root)),
      `${rel} nav should not fall back to the directory name`,
    );
  }
});

test("runExport: a saved title in the vault config is used when no flag is given", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ title: "Saved Wiki" }),
  );
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  assert.ok(
    fs
      .readFileSync(path.join(outDir, "index.html"), "utf8")
      .includes('<span class="wiki-nav-title">Saved Wiki</span>'),
    "nav should show the saved title",
  );
});

test("runExport: an explicit title overrides the saved one", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ title: "Saved Wiki" }),
  );
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, title: "This Run" });

  const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.ok(html.includes("This Run"), "nav should show the per-run title");
  assert.ok(
    !html.includes("Saved Wiki"),
    "per-run title replaces the saved one",
  );
});

test("runExport: an absent config leaves the directory name as the title", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  assert.ok(
    fs
      .readFileSync(path.join(outDir, "index.html"), "utf8")
      .includes(`<span class="wiki-nav-title">${path.basename(root)}</span>`),
    "nav should fall back to the vault directory name",
  );
});

test("runExport: the front page heading is the resolved title, not a hardcoded Wiki", async () => {
  const root = tmpDir();
  await setupVault(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ title: "Saved Wiki" }),
  );
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  const html = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
  assert.ok(
    html.includes("<h1>Saved Wiki</h1>"),
    "heading should be the title",
  );
  assert.ok(!html.includes("<h1>Wiki</h1>"), "no hardcoded heading");
});

test("runExport: the sticky nav reaches every page type", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const byPath = new Map(readHtmlTree(outDir));
  const expected = [
    "index.html", // front page
    "tags/index.html", // tag index
    "tags/alpha.html", // tag page
    "wiki/concepts/index.html", // kind index
    "wiki/concepts/alpha-concept.html", // wiki page
    "raw/transcript.html", // raw page under --raw
  ];
  for (const rel of expected) {
    const html = byPath.get(rel);
    assert.ok(html, `${rel} should exist in the export`);
    assert.ok(
      html.includes('class="wiki-nav"') && html.includes(">Home<"),
      `${rel} should carry the sticky nav bar with a Home link`,
    );
  }
});

// ---------------------------------------------------------------------------
// runExport — single-file mode
// ---------------------------------------------------------------------------

test("runExport: --single-file writes one file and no directory tree", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outFile = path.join(root, "wiki.html");
  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });

  assert.ok(fs.existsSync(outFile), "the output file should exist");
  assert.ok(
    fs.statSync(outFile).isFile(),
    "the output should be a file, not a directory",
  );
  assert.deepEqual(
    fs.readdirSync(root).filter((n) => n.endsWith(".html")),
    ["wiki.html"],
    "the export should write exactly one HTML file",
  );
  assert.ok(
    !fs.existsSync(path.join(root, "web")),
    "single-file mode writes no site directory",
  );
  assert.ok(
    !fs.existsSync(path.join(root, "assets")),
    "single-file mode writes no assets directory",
  );
});

test("runExport: the single file is self-contained and hash-linked", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outFile = path.join(root, "wiki.html");
  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });

  const html = fs.readFileSync(outFile, "utf8");
  assert.ok(html.includes('id="wiki-concepts-alpha-concept"'), "sections");
  assert.ok(html.includes("<style>"), "inlined stylesheet");
  assert.ok(html.includes("<script>"), "inline script");
  assert.ok(
    !html.includes('href="wiki/concepts/'),
    "internal links should be fragments, not paths",
  );
});

test("runExport: re-running single-file replaces the previous file", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outFile = path.join(root, "wiki.html");

  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });
  const first = fs.readFileSync(outFile, "utf8");

  // The new page shows up only if the previous output was replaced, not kept.
  writeFile(
    root,
    "wiki/concepts/gamma-concept.md",
    `---\ntitle: Gamma Concept\nkind: concept\n---\n\nNew page.\n`,
  );
  await commitAll(root, "add gamma");
  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });
  const second = fs.readFileSync(outFile, "utf8");

  assert.notEqual(second, first, "the second run should replace the first");
  assert.ok(
    second.includes('id="wiki-concepts-gamma-concept"'),
    "the new page should be in the replaced file",
  );
});

test("runExport: single-file leaves no temp file behind", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outFile = path.join(root, "wiki.html");
  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });

  assert.deepEqual(
    fs.readdirSync(root).filter((n) => n.includes("export-tmp")),
    [],
    "the temp file used for the atomic write should be gone",
  );
});

test("runExport: --raw adds raw sections to the single file too", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outFile = path.join(root, "wiki.html");

  await runExport(root, { out: outFile, allowDirty: true, singleFile: true });
  assert.ok(
    !fs.readFileSync(outFile, "utf8").includes('id="raw-transcript"'),
    "raw pages stay out without --raw",
  );

  await runExport(root, {
    out: outFile,
    allowDirty: true,
    singleFile: true,
    raw: true,
  });
  assert.ok(
    fs.readFileSync(outFile, "utf8").includes('id="raw-transcript"'),
    "raw pages should be sections under --raw",
  );
});

test("runExport: the title resolution is the same in both modes", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outFile = path.join(root, "wiki.html");
  await runExport(root, {
    out: outFile,
    allowDirty: true,
    singleFile: true,
    title: "Team Wiki",
  });

  assert.ok(
    fs
      .readFileSync(outFile, "utf8")
      .includes('<span class="wiki-nav-title">Team Wiki</span>'),
    "the nav should carry the resolved title",
  );
});

/** Run `fn` with stderr captured through the output sink, returning the lines
 *  written. */
async function warningsFrom(fn: () => Promise<void>): Promise<string[]> {
  let err = "";
  setOutputSink({ out: () => {}, err: (chunk) => (err += chunk) });
  try {
    await fn();
  } finally {
    setOutputSink(null);
  }
  return err.split("\n").filter((line) => line !== "");
}

test("runExport: an oversized single file is still written, and warns", async () => {
  const root = tmpDir();
  await setupVault(root);
  // One page whose rendered form clears the warning threshold.
  writeFile(
    root,
    "wiki/concepts/huge-concept.md",
    `---\ntitle: Huge Concept\nkind: concept\n---\n\n${"padding text ".repeat(480000)}\n`,
  );
  await commitAll(root, "add huge page");

  const outFile = path.join(root, "wiki.html");
  const warnings = await warningsFrom(() =>
    runExport(root, { out: outFile, allowDirty: true, singleFile: true }),
  );

  const bytes = fs.statSync(outFile).size;
  assert.ok(bytes > 5 * 1024 * 1024, `fixture should be oversized (${bytes})`);
  assert.equal(warnings.length, 1, "exactly one warning");
  assert.match(warnings[0], /multi-page/i, "the warning suggests multi-page");
});

test("runExport: a comfortably-sized single file writes no warning", async () => {
  const root = tmpDir();
  await setupVault(root);

  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "wiki.html"),
      allowDirty: true,
      singleFile: true,
    }),
  );
  assert.deepEqual(warnings, [], "a small export should say nothing");
});

test("runExport: --single-file pointed at a directory fails clearly", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  fs.mkdirSync(outDir);

  await assert.rejects(
    () => runExport(root, { out: outDir, allowDirty: true, singleFile: true }),
    (err: unknown) => {
      assert.ok(err instanceof ExportTargetIsDirectoryError);
      assert.match((err as Error).message, /director/i);
      return true;
    },
    "a directory target should be refused with a message that says why",
  );
  assert.ok(fs.existsSync(outDir) && fs.statSync(outDir).isDirectory());
});

// ---------------------------------------------------------------------------
// runExport — start page
// ---------------------------------------------------------------------------

const HOME_PAGE = `---
title: Home
summary: The front door.
tags:
  - front-door
kind: home
---

Start at [Alpha Concept](../concepts/alpha-concept.md).
`;

const START_PAGE_REF = "wiki/home/home.md";

/** `home` is not a kind, so the front door needs a custom `wiki/home/` folder. */
async function setupVaultWithHome(root: string): Promise<void> {
  await initRepo(root);
  writeFile(root, "wiki/home/home.md", HOME_PAGE);
  writeFile(root, "wiki/concepts/alpha-concept.md", CONCEPT_A);
  writeFile(root, "wiki/concepts/beta-concept.md", CONCEPT_B);
  await commitAll(root, "initial");
}

function readOut(outDir: string, rel: string): string {
  return fs.readFileSync(path.join(outDir, ...rel.split("/")), "utf8");
}

test("runExport: --start-page makes the nominated page the landing page", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    startPage: START_PAGE_REF,
  });

  const idx = readOut(outDir, "index.html");
  assert.ok(idx.includes("<h1>Home</h1>"), "the start page's content lands");
  assert.ok(idx.includes("Browse by Kind"), "the kind list is at its foot");
  assert.ok(!idx.includes("Get Started"), "no get-started block");
  assert.ok(
    !fs.existsSync(path.join(outDir, "wiki", "home", "home.html")),
    "nothing is written at the promoted page's old path",
  );
});

test("runExport: --start-page normalises a leading ./ and a missing .md", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    startPage: "./wiki/home/home",
  });
  assert.ok(readOut(outDir, "index.html").includes("<h1>Home</h1>"));
});

test("runExport: an unknown --start-page fails loudly and writes nothing", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const outDir = path.join(root, "web");
  await assert.rejects(
    () =>
      runExport(root, {
        out: outDir,
        allowDirty: true,
        startPage: "wiki/nowhere/missing.md",
      }),
    (err: unknown) => {
      assert.ok(
        err instanceof ExportStartPageError,
        `expected ExportStartPageError, got ${String(err)}`,
      );
      assert.match((err as Error).message, /--start-page/);
      assert.match((err as Error).message, /missing\.md/);
      return true;
    },
  );
  assert.ok(
    !fs.existsSync(outDir),
    "a refused start page writes no site, not even a partial one",
  );
});

test("runExport: a raw/ start page without --raw names --raw", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(root, "raw/transcript.md", "# Raw\n\nText.\n");
  await commitAll(root, "add raw");

  await assert.rejects(
    () =>
      runExport(root, {
        out: path.join(root, "web"),
        allowDirty: true,
        startPage: "raw/transcript.md",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ExportStartPageError);
      assert.match((err as Error).message, /raw\//);
      assert.match((err as Error).message, /--raw/);
      return true;
    },
  );
});

test("runExport: a raw/ start page works under --raw", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(root, "raw/transcript.md", "# Raw transcript\n\nText.\n");
  await commitAll(root, "add raw");
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    raw: true,
    startPage: "raw/transcript.md",
  });

  const idx = readOut(outDir, "index.html");
  assert.ok(idx.includes("Raw transcript"), "the raw page is the landing page");
  assert.ok(idx.includes("Browse by Kind"), "it carries the kind list");
  assert.ok(
    !fs.existsSync(path.join(outDir, "raw", "transcript.html")),
    "the raw page is exported exactly once",
  );
});

test("runExport: a saved start page is used when no flag is given", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ startPage: START_PAGE_REF }),
  );
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });
  assert.ok(
    readOut(outDir, "index.html").includes("<h1>Home</h1>"),
    "the saved ref is the vault's standing choice",
  );
});

test("runExport: the --start-page flag overrides the saved ref", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ startPage: "wiki/concepts/alpha-concept.md" }),
  );
  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    startPage: START_PAGE_REF,
  });
  assert.ok(readOut(outDir, "index.html").includes("<h1>Home</h1>"));
});

test("runExport: a saved start page the export does not carry fails, naming the config", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(
    root,
    ".wiki-knowledge/config.json",
    JSON.stringify({ startPage: "wiki/gone/gone.md" }),
  );
  await assert.rejects(
    () => runExport(root, { out: path.join(root, "web"), allowDirty: true }),
    (err: unknown) => {
      assert.ok(
        err instanceof ExportStartPageError,
        `expected ExportStartPageError, got ${String(err)}`,
      );
      assert.match((err as Error).message, /config\.json/);
      assert.match((err as Error).message, /--save-start-page/);
      return true;
    },
  );
});

test("runExport: a malformed config still degrades to the generated front page", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(root, ".wiki-knowledge/config.json", "{ not json");
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true });

  const idx = readOut(outDir, "index.html");
  assert.ok(idx.includes("pages"), "the generated front page is used");
  assert.ok(
    idx.includes("Get Started"),
    "the generated get-started block is back",
  );
  assert.ok(!idx.includes("<h1>Home</h1>"), "no start page was resolved");
});

test("runExport: --starters beside a start page warns and still writes the export", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const outDir = path.join(root, "web");
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: outDir,
      allowDirty: true,
      startPage: START_PAGE_REF,
      starters: [{ pageRef: "wiki/concepts/alpha-concept.md" }],
    }),
  );

  assert.equal(warnings.length, 1, "exactly one warning");
  assert.match(warnings[0], /--starters/);
  assert.match(warnings[0], /start page/);
  const idx = readOut(outDir, "index.html");
  assert.ok(idx.includes("<h1>Home</h1>"), "the export was written anyway");
});

// ---------------------------------------------------------------------------
// runExport — a --starters ref the export does not carry
// ---------------------------------------------------------------------------

/** The front page's get-started block — the one list `--starters` governs. */
function getStartedBlock(html: string): string {
  const start = html.indexOf("<h2>Get Started</h2>");
  assert.ok(start >= 0, "the front page should carry a get-started block");
  const end = html.indexOf("</section>", start);
  assert.ok(end > start, "the get-started block should close with </section>");
  return html.slice(start, end);
}

test("runExport: a --starters ref the export does not carry warns, naming it", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: outDir,
      allowDirty: true,
      starters: [
        { pageRef: "wiki/concepts/alpha-concept.md" },
        { pageRef: "wiki/concepts/nope.md" },
      ],
    }),
  );

  assert.equal(warnings.length, 1, "exactly one warning");
  assert.match(
    warnings[0],
    /^Warning: --starters ref "wiki\/concepts\/nope\.md"/,
    "the warning names the dropped ref and the flag that dropped it",
  );
  assert.ok(
    !warnings[0].includes("alpha-concept"),
    "the carried ref is not named",
  );

  const block = getStartedBlock(readOut(outDir, "index.html"));
  assert.ok(
    block.includes("Alpha Concept"),
    "the surviving supplied ref still leads the get-started block",
  );
  assert.ok(
    !block.includes("Beta Concept"),
    "a surviving ref means no fallback to the ranked candidates",
  );
});

test("runExport: every --starters ref dropped warns for each and still falls back", async () => {
  const root = tmpDir();
  await setupVault(root);
  const outDir = path.join(root, "web");
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: outDir,
      allowDirty: true,
      starters: [
        { pageRef: "wiki/concepts/nope.md" },
        { pageRef: "wiki/gone/gone.md" },
      ],
    }),
  );

  assert.deepEqual(
    warnings.map((w) => w.match(/--starters ref "([^"]+)"/)?.[1]),
    ["wiki/concepts/nope.md", "wiki/gone/gone.md"],
    "one warning per dropped ref, in the order supplied",
  );

  const block = getStartedBlock(readOut(outDir, "index.html"));
  assert.ok(
    block.includes("Alpha Concept") && block.includes("Beta Concept"),
    "an all-dropped set leaves the ranked fallback in place",
  );
});

test("runExport: a --starters ref the export carries warns about nothing", async () => {
  const root = tmpDir();
  await setupVault(root);
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "web"),
      allowDirty: true,
      starters: [{ pageRef: "wiki/concepts/beta-concept.md" }],
    }),
  );

  assert.deepEqual(warnings, []);
});

test("runExport: a raw/ --starters ref warns without --raw and is silent with it", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const starters = [{ pageRef: "raw/transcript.md" }];

  const withoutRaw = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "web-no-raw"),
      allowDirty: true,
      starters,
    }),
  );
  assert.equal(withoutRaw.length, 1);
  assert.match(withoutRaw[0], /--starters ref "raw\/transcript\.md"/);

  const withRaw = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "web-raw"),
      allowDirty: true,
      raw: true,
      starters,
    }),
  );
  assert.deepEqual(withRaw, [], "--raw is what admits the ref");
});

test("runExport: a dropped ref beside a start page warns only about the start page", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "web"),
      allowDirty: true,
      startPage: START_PAGE_REF,
      starters: [{ pageRef: "wiki/concepts/nope.md" }],
    }),
  );

  assert.equal(warnings.length, 1, "the start-page warning, and only it");
  assert.match(warnings[0], /start page/);
  assert.ok(
    !warnings[0].includes("nope"),
    "the whole list is ignored, so naming one ref on top is noise",
  );
});

test("runExport: --single-file with a start page makes it the __front section", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  const outFile = path.join(root, "wiki.html");
  await runExport(root, {
    out: outFile,
    allowDirty: true,
    singleFile: true,
    startPage: START_PAGE_REF,
  });

  const html = fs.readFileSync(outFile, "utf8");
  assert.ok(
    html.includes('id="__front"'),
    "the start page is the front section",
  );
  assert.ok(!html.includes('id="wiki-home-home"'), "and not also its own");
  assert.ok(
    html.includes("Browse by Kind"),
    "the kind list is in the front section",
  );
  assert.ok(
    html.includes('href="#__front"'),
    "links resolve to the front section",
  );
});

// ---------------------------------------------------------------------------
// runExport — non-markdown raw assets
// ---------------------------------------------------------------------------

/** Bytes that are neither valid UTF-8 nor an HTML document. */
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x01,
]);

function writeBytes(root: string, rel: string, bytes: Buffer): void {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, bytes);
}

test("runExport: a non-markdown raw file is copied byte-for-byte", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const out = path.join(outDir, "raw", "probe.png");
  assert.ok(
    fs.existsSync(out),
    "the asset should be written at its vault path",
  );
  assert.ok(
    fs.readFileSync(out).equals(PNG_BYTES),
    "the bytes must be copied, not decoded as text and wrapped in HTML",
  );
});

test("runExport: an unreadable raw asset fails naming the ref", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  fs.symlinkSync("nowhere.pdf", path.join(root, "raw", "dangling.pdf"));

  await assert.rejects(
    () =>
      runExport(root, {
        out: path.join(root, "web"),
        allowDirty: true,
        raw: true,
      }),
    (err: unknown) => {
      assert.match((err as Error).message, /raw asset "raw\/dangling\.pdf"/);
      assert.match((err as Error).message, /could not be copied/);
      return true;
    },
  );
});

test("runExport: a raw asset colliding with a rendered page fails loudly", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeFile(root, "raw/report.md", "# Report\n\nBody.\n");
  writeFile(root, "raw/report.html", "<p>an asset</p>\n");
  await commitAll(root, "add colliding raw files");

  const outDir = path.join(root, "web");
  await assert.rejects(
    () => runExport(root, { out: outDir, allowDirty: true, raw: true }),
    (err: unknown) => {
      assert.ok(err instanceof ExportRawCollisionError);
      assert.match((err as Error).message, /raw asset "raw\/report\.html"/);
      assert.match((err as Error).message, /raw\/report\.md/);
      return true;
    },
  );
  assert.ok(!fs.existsSync(outDir), "a refused export writes no site");
});

test("runExport: a markdown raw file still renders to html", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const html = readOut(outDir, "raw/transcript.html");
  assert.ok(html.startsWith("<!DOCTYPE html>"), "markdown becomes a page");
  assert.ok(html.includes("Raw transcript"), "its content is rendered");
  assert.ok(
    !fs.existsSync(path.join(outDir, "raw", "transcript.md")),
    "no markdown source is copied alongside it",
  );
});

test("runExport: a dotfile under raw/ becomes neither page nor asset", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeFile(root, "raw/.gitkeep", "");
  writeBytes(root, "raw/.DS_Store", Buffer.from([0x00, 0x01]));
  await commitAll(root, "add dotfiles");

  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  assert.ok(
    !fs.existsSync(path.join(outDir, "raw", ".gitkeep")),
    ".gitkeep must not be copied",
  );
  assert.ok(
    !fs.existsSync(path.join(outDir, "raw", ".DS_Store")),
    ".DS_Store must not be copied",
  );
});

test("runExport: a raw binary feeds no tag, kind or front-page listing", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  for (const [rel, html] of readHtmlTree(outDir)) {
    if (rel.startsWith("raw/")) continue;
    assert.ok(
      !html.includes("probe.png"),
      `${rel} must not list a binary raw file as a page`,
    );
  }
});

test("runExport: a wiki link to a raw binary resolves to the copied file", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/reports/report.pdf", Buffer.from("%PDF-1.4\n"));
  writeFile(
    root,
    "wiki/sources/source-one.md",
    `---
title: Source One
kind: source
---

See [the report](../../raw/reports/report.pdf).
`,
  );
  await commitAll(root, "add source linking a binary");

  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const html = readOut(outDir, "wiki/sources/source-one.html");
  const href = /href="([^"]*report\.pdf)"/.exec(html)?.[1];
  assert.ok(href, "the page should link the raw report");
  const resolved = path.join(
    path.dirname(path.join(outDir, "wiki", "sources", "source-one.html")),
    ...href.split("/"),
  );
  assert.ok(
    fs.existsSync(resolved),
    "the link should resolve to the copied file",
  );
  assert.ok(fs.readFileSync(resolved).equals(Buffer.from("%PDF-1.4\n")));
});

test("runExport: a raw asset's encoded name survives link rewriting", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/reports/q3 #1.pdf", Buffer.from("%PDF-1.4\n"));
  writeFile(
    root,
    "wiki/sources/source-one.md",
    `---
title: Source One
kind: source
---

See [the report](../../raw/reports/q3%20%231.pdf).
`,
  );
  await commitAll(root, "add source linking an encoded binary name");

  const outDir = path.join(root, "web");
  await runExport(root, { out: outDir, allowDirty: true, raw: true });

  const html = readOut(outDir, "wiki/sources/source-one.html");
  assert.ok(
    html.includes('href="../../raw/reports/q3%20%231.pdf"'),
    "the encoded space and hash stay encoded, so the path is not cut at '#'",
  );
  assert.ok(
    fs.existsSync(path.join(outDir, "raw", "reports", "q3 #1.pdf")),
    "the copied file keeps its vault-relative name verbatim",
  );
});

test("runExport: a promoted start page's link to a raw binary is rewritten", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeBytes(root, "raw/reports/report.pdf", Buffer.from("%PDF-1.4\n"));
  writeFile(
    root,
    "wiki/home/home.md",
    `---
title: Home
kind: home
---

Read [the report](../../raw/reports/report.pdf).
`,
  );
  await commitAll(root, "add raw report and home link");

  const outDir = path.join(root, "web");
  await runExport(root, {
    out: outDir,
    allowDirty: true,
    raw: true,
    startPage: START_PAGE_REF,
  });

  const idx = readOut(outDir, "index.html");
  assert.ok(
    idx.includes('href="raw/reports/report.pdf"'),
    "the promoted page links from the site root, not from its vacated path",
  );
});

test("runExport: a non-markdown raw file cannot be the start page", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const outDir = path.join(root, "web");
  await assert.rejects(
    () =>
      runExport(root, {
        out: outDir,
        allowDirty: true,
        startPage: "raw/probe.png",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ExportStartPageError);
      assert.doesNotMatch(
        (err as Error).message,
        /Pass --raw/,
        "--raw cannot make an asset a page, so it is not the remedy",
      );
      return true;
    },
  );

  await assert.rejects(
    () =>
      runExport(root, {
        out: outDir,
        allowDirty: true,
        raw: true,
        startPage: "raw/probe.png",
      }),
    (err: unknown) => {
      assert.ok(err instanceof ExportStartPageError);
      assert.match((err as Error).message, /probe\.png/);
      return true;
    },
  );
  assert.ok(!fs.existsSync(outDir), "a refused start page writes no site");
});

test("runExport: --single-file --raw omits non-markdown raw files and warns", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const outFile = path.join(root, "wiki.html");
  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: outFile,
      allowDirty: true,
      singleFile: true,
      raw: true,
    }),
  );

  assert.equal(warnings.length, 1, "one warning, naming what was omitted");
  assert.match(warnings[0], /probe\.png/);
  assert.match(warnings[0], /multi-page/i);

  const html = fs.readFileSync(outFile, "utf8");
  assert.ok(
    html.includes('id="raw-transcript"'),
    "the markdown raw page is still a section",
  );
  assert.ok(
    !html.includes(PNG_BYTES.toString("latin1")),
    "the binary never enters the one-file document",
  );
  assert.ok(
    !html.includes("probe.png"),
    "and nothing links to a file this shape does not write",
  );
});

test("runExport: --single-file without --raw says nothing about raw assets", async () => {
  const root = tmpDir();
  await setupVaultWithRaw(root);
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add binary raw asset");

  const warnings = await warningsFrom(() =>
    runExport(root, {
      out: path.join(root, "wiki.html"),
      allowDirty: true,
      singleFile: true,
    }),
  );
  assert.deepEqual(warnings, []);
});

// ---------------------------------------------------------------------------
// vaultPageRefs — the save-time validation set
// ---------------------------------------------------------------------------

test("vaultPageRefs: lists markdown raw pages, not copied assets or dotfiles", async () => {
  const root = tmpDir();
  await setupVaultWithHome(root);
  writeFile(root, "raw/transcript.md", "# Raw\n");
  writeFile(root, "raw/.gitkeep", "");
  writeBytes(root, "raw/probe.png", PNG_BYTES);
  await commitAll(root, "add raw");

  const refs = vaultPageRefs(root);
  assert.ok(refs.has("wiki/home/home.md"), "wiki pages are listed");
  assert.ok(
    refs.has("raw/transcript.md"),
    "raw markdown pages are listed even though the export may not carry them",
  );
  assert.ok(!refs.has("raw/probe.png"), "a copied asset is not a page");
  assert.ok(!refs.has("raw/.gitkeep"), "a dotfile is not a page");
  assert.ok(!refs.has("wiki/nowhere/missing.md"));
});
