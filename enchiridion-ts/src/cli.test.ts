/**
 * CLI contract tests: one per subcommand and one per contract rule, run
 * in-process through `run()` so commander's exit override, the output sink and
 * the exit-code class are exercised without a process per case. The stdin cases
 * spawn `tsx src/cli.ts` because fd 0 has no in-process seam.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as git from "isomorphic-git";
import { CHECKS } from "./check.js";
import { run as runInProcess } from "./cli.js";
import {
  IngestStdout,
  KindDefinitionFields,
  KindFields,
  WatchLockedMarker,
  WatchStartedMarker,
} from "./contract.js";
import { PlanActions } from "./ingest.js";
import { assessCluster } from "./assess.js";
import { MaxSlugLength, slugify } from "./place.js";
import { splitFrontmatter } from "./frontmatter.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(__dirname, "cli.ts");
// The stdin cases need a real process; load the TS entry directly rather than
// through the tsx shim, which pays a second interpreter start per case.
const cliRuntime = process.versions.bun
  ? [cliPath]
  : ["--import", fileURLToPath(import.meta.resolve("tsx")), cliPath];

// Commands read this process's environment; an exported root override would
// redirect cases whose env means "no vault root set".
delete process.env.VAULT;
delete process.env.WIKI_ROOT;

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function run(args: string[]): Promise<CliResult> {
  return runEnv(args, {});
}

/** Run the CLI in-process, layering optional cwd and env over the current. */
async function runEnv(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<CliResult> {
  const previousCwd = opts.cwd === undefined ? null : process.cwd();
  const previousEnv = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(opts.env ?? {})) {
    previousEnv.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    if (opts.cwd !== undefined) process.chdir(opts.cwd);
    // The sink keeps the command's output off the test runner's streams;
    // run() returns the same bytes as data.
    const result = await runInProcess(args, { out: () => {}, err: () => {} });
    return {
      status: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    if (previousCwd !== null) process.chdir(previousCwd);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Write a temp markdown page and return its path. */
function writeTempPage(frontmatter: string, body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-page-"));
  const file = path.join(dir, "page.md");
  fs.writeFileSync(file, frontmatter + body);
  return file;
}

/** Write a throwaway vault holding files ({vault-relative ref: text}) and
 * return its absolute root. */
function makeVault(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  for (const [ref, text] of Object.entries(files)) {
    const abs = path.join(root, ...ref.split("/"));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  return root;
}

/** The absolute path of a vault-relative page under root. */
function pagePath(root: string, ref: string): string {
  return path.join(root, ...ref.split("/"));
}

/** Run the CLI with `input` piped to its stdin, and optional extra env. */
function runWithStdin(
  args: string[],
  input: string,
  env?: Record<string, string>,
  cwd?: string,
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [...cliRuntime, ...args], {
    encoding: "utf8",
    input,
    cwd,
    env: env ? { ...process.env, ...env } : undefined,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** The CLI's sessions directory under `project`. */
function hookStateDir(project: string): string {
  return path.join(project, ".claude", "wiki-knowledge", "sessions");
}

/** The parsed diagnostic-trace lines for sessionID; the on-disk shape is part of
 * the hook contract, so this reads the file rather than the trace module. */
function hookTrace(
  project: string,
  sessionID: string,
): Array<Record<string, unknown>> {
  const file = path.join(
    hookStateDir(project),
    `${sessionID}-hook-errors.jsonl`,
  );
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// The in-process contract: run() writes through its sink alone
// ---------------------------------------------------------------------------

test("run(): every byte reaches the given sink, and the result reports them", async () => {
  const out: string[] = [];
  const result = await runInProcess(["place", "concept", "Sink Only"], {
    out: (chunk) => out.push(chunk),
    err: () => {},
  });
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(out.join(""), result.stdout);
  assert.equal(out.join("").trim(), "wiki/concepts/sink-only.md");
});

test("run(): never touches the process streams or console", async () => {
  // The host's own streams stay the host's: a write here means output escaped
  // the sink and would leak into the next in-process caller.
  const touched = () => {
    throw new Error("run() wrote through a process global");
  };
  const realStdoutWrite = process.stdout.write;
  const realStderrWrite = process.stderr.write;
  const realConsoleLog = console.log;
  const realConsoleError = console.error;
  process.stdout.write = touched as typeof process.stdout.write;
  process.stderr.write = touched as typeof process.stderr.write;
  console.log = touched;
  console.error = touched;
  try {
    const result = await runInProcess(["place", "concept", "Sentinel"], {
      out: () => {},
      err: () => {},
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /wiki\/concepts\/sentinel\.md/);
  } finally {
    process.stdout.write = realStdoutWrite;
    process.stderr.write = realStderrWrite;
    console.log = realConsoleLog;
    console.error = realConsoleError;
  }
});

test("no arguments: prints help, exits 0", async () => {
  const { status, stdout } = await run([]);
  assert.equal(status, 0);
  assert.match(stdout, /Usage:/);
  assert.match(stdout, /enchiridion/);
});

test("--help: prints help, exits 0", async () => {
  const { status, stdout } = await run(["--help"]);
  assert.equal(status, 0);
  assert.match(stdout, /Usage:/);
});

test("ingest --help declares its stdout order", async () => {
  const { status, stdout } = await run(["ingest", "--help"]);
  assert.equal(status, 0);
  // Commander wraps help prose, so compare with runs of whitespace collapsed.
  const help = stdout.replace(/\s+/g, " ");
  let at = -1;
  for (const line of IngestStdout) {
    const next = help.indexOf(line, at + 1);
    assert.ok(
      next > at,
      `ingest --help must declare ${IngestStdout.map((l) => `"${l}"`).join(" then ")}`,
    );
    at = next;
  }
});

test("watch --help declares the startup lines its caller gates on", async () => {
  const { status, stdout } = await run(["watch", "--help"]);
  assert.equal(status, 0);
  const help = stdout.replace(/\s+/g, " ");
  for (const marker of [WatchStartedMarker, WatchLockedMarker]) {
    assert.ok(
      help.includes(marker),
      `watch --help must declare the startup marker "${marker}"`,
    );
  }
});

test("watch --help offers no --vault: it resolves the root like every other command", async () => {
  const { status, stdout } = await run(["watch", "--help"]);
  assert.equal(status, 0);
  assert.ok(
    !stdout.includes("--vault"),
    "watch must not advertise a vault argument agents would carry to commands that have none",
  );
});

test("watch: --vault is refused as an unknown option", async () => {
  // The root carries a live lock, so a commander that still accepted --vault
  // would refuse on the lock and exit instead of watching /tmp forever.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-watch-"));
  const wk = path.join(root, ".wiki-knowledge");
  fs.mkdirSync(wk, { recursive: true });
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.writeFileSync(
    path.join(wk, "watch.lock"),
    JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
  );

  // Bad invocation, not bad environment (ADR-0034): re-reading --help fixes it.
  const { status, stderr } = await runEnv(["watch", "--vault", root]);
  assert.equal(status, 2, stderr);
  assert.match(stderr, /unknown option '--vault'/);
});

test("place: prints the vault-relative path from kind and title", async () => {
  const { status, stdout, stderr } = await run([
    "place",
    "concept",
    "Connection Pooling",
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/concepts/connection-pooling.md");
});

test("place: the ref it prints is the ref ingest writes for the same kind and title", async () => {
  // A `create` carries no page_ref, so an edge naming one predicts a path. Only
  // place.path may apply the slug cap, and a prediction it disagrees with fails
  // ingest's target-resolves check — the failure #646 reported.
  const title =
    "Re: Status updates on ArgoCDaaS DNS + cert-manager migration (zero-downtime upgrade)";
  assert.ok(
    slugify(title, 0).length > MaxSlugLength,
    "the title must exceed the slug cap, or this proves nothing",
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-place-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  const signature = {
    name: "test",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.init({ fs, dir: root });
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "doc.md"), "raw\n");
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "seed",
    author: signature,
    committer: signature,
  });

  const placed = await runEnv(["place", "source", title], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(placed.status, 0, placed.stderr);
  const stubRef = placed.stdout.trim();

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "DNS migration",
      source_date: "2026-03-01",
      sources: ["raw/doc.md"],
      pages: [
        {
          op: "create",
          kind: "source",
          title,
          body: "stub\n",
          frontmatter: {
            summary: "the artifact",
            raw_source: true,
            volatility: "stable",
          },
        },
        {
          op: "create",
          kind: "concept",
          title: "Zero-downtime migration",
          body: "Facts.\n",
          frontmatter: { summary: "no downtime", volatility: "stable" },
          edges: { source: [stubRef] },
        },
      ],
    }),
  );
  const ingested = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.equal(ingested.status, 0, ingested.stderr);
  assert.ok(
    fs.existsSync(path.join(root, ...stubRef.split("/"))),
    `ingest wrote no page at the ref place printed: ${stubRef}`,
  );
});

test("place: errors non-zero on an unknown kind", async () => {
  const { status, stderr } = await run(["place", "nonsense", "X"]);
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown kind "nonsense"/);
});

test("place: errors on wrong argument count", async () => {
  const { status } = await run(["place", "concept"]);
  assert.notEqual(status, 0);
});

test("place: resolves a custom kind-folder declaring its kind", async () => {
  const root = makeVault({
    "wiki/research/KIND.md": "---\nkind: research\n---\n",
  });
  const { status, stdout, stderr } = await runEnv(
    ["place", "research", "Windsor desk research"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/research/windsor-desk-research.md");
});

test("place: resolves an irregular folder via its declared kind value", async () => {
  const root = makeVault({
    "wiki/people/KIND.md": "---\nkind: person\n---\n",
  });
  const { status, stdout, stderr } = await runEnv(
    ["place", "person", "Ada Lovelace"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/people/ada-lovelace.md");
});

test("place: a custom folder with no KIND.md resolves via the strip-s fallback", async () => {
  const root = makeVault({ "wiki/decisions/.keep": "" });
  const { status, stdout, stderr } = await runEnv(
    ["place", "decision", "Use FTS5"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/decisions/use-fts5.md");
});

test("place: the canonical four resolve with no vault present", async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  const cases: Array<[string, string, string]> = [
    ["concept", "Connection Pooling", "wiki/concepts/connection-pooling.md"],
    ["entity", "Ada Lovelace", "wiki/entities/ada-lovelace.md"],
    ["source", "Some Artifact", "wiki/sources/some-artifact.md"],
    ["synthesis", "A Synthesis", "wiki/synthesis/a-synthesis.md"],
  ];
  for (const [kind, title, want] of cases) {
    const { status, stdout, stderr } = await runEnv(["place", kind, title], {
      cwd: plain,
      env: { VAULT: "" },
    });
    assert.equal(status, 0, stderr);
    assert.equal(stdout.trim(), want);
  }
});

test("place: an unknown kind fails, naming the discovered kinds", async () => {
  const root = makeVault({
    "wiki/research/KIND.md": "---\nkind: research\n---\n",
    "wiki/people/KIND.md": "---\nkind: person\n---\n",
  });
  const { status, stderr } = await runEnv(["place", "nonsense", "X"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown kind "nonsense"/);
  for (const kind of [
    "concept",
    "entity",
    "source",
    "synthesis",
    "research",
    "person",
  ]) {
    assert.ok(stderr.includes(kind), `error should name ${kind}`);
  }
});

test("place: a legacy singular folder does not repeat a canonical kind in the error", async () => {
  const root = makeVault({ "wiki/concept/.keep": "" });
  const { status, stderr } = await runEnv(["place", "nonsense", "X"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.equal(
    stderr.trim(),
    'unknown kind "nonsense"; must be one of concept, entity, source, synthesis',
  );
});

test("place: refuses a title whose slug is empty", async () => {
  // 日本語のページ has letters, but none the ASCII-only slug keeps.
  for (const title of ["", "!!!", "日本語のページ"]) {
    const { status, stderr } = await run(["place", "concept", title]);
    assert.equal(status, 2, stderr);
    assert.ok(stderr.includes(`title ${JSON.stringify(title)}`), stderr);
    assert.match(stderr, /a page filename is built from a-z and 0-9/);
  }
});

test("vault (bare): prints the resolved root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki"));
  const { status, stdout, stderr } = await runEnv(["vault"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), fs.realpathSync(root));
});

test("vault root: prints the resolved root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  const { status, stdout, stderr } = await runEnv(["vault", "root"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), fs.realpathSync(root));
});

test("vault move: moves a page and fixes inbound links", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.mkdirSync(path.join(root, "wiki", "entities"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "See [B](b.md).\n",
  );
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "b.md"),
    "Back to [A](a.md).\n",
  );
  const { status, stdout, stderr } = await runEnv(
    ["vault", "move", "wiki/concepts/b.md", "wiki/entities/b.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  // Both changed pages are reported, sorted (MovePage's changed set).
  assert.equal(stdout.trim(), "wiki/concepts/a.md\nwiki/entities/b.md");
  assert.equal(
    fs.existsSync(path.join(root, "wiki", "concepts", "b.md")),
    false,
  );
  assert.ok(
    fs
      .readFileSync(path.join(root, "wiki", "concepts", "a.md"), "utf8")
      .includes("../entities/b.md"),
  );
});

test("vault move: wrong argument count errors non-zero", async () => {
  const { status } = await run(["vault", "move", "only-one-arg"]);
  assert.notEqual(status, 0);
});

test("vault move: missing source errors non-zero", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki"));
  const { status } = await runEnv(
    ["vault", "move", "wiki/concepts/missing.md", "wiki/entities/missing.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
});

/** Assert `vault` refuses `args`, naming `word` and the real subcommands. */
async function assertVaultRefusal(args: string[], word: string): Promise<void> {
  const { status, stdout, stderr } = await run(args);
  assert.equal(status, 2, stderr);
  assert.equal(stdout, "");
  assert.ok(stderr.includes(`"${word}"`), stderr);
  for (const real of ["root", "move", "kinds"]) {
    assert.ok(stderr.includes(real), stderr);
  }
}

test("vault: refuses a typo'd subcommand, naming the word and the real ones", async () => {
  await assertVaultRefusal(["vault", "mve", "a", "b"], "mve");
});

test("vault: refuses an unknown word, naming it and the real ones", async () => {
  await assertVaultRefusal(["vault", "nonsense"], "nonsense");
});

test("vault root: falls back to cwd with no marker or VAULT", async () => {
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  const { status, stdout, stderr } = await runEnv(["vault", "root"], {
    cwd: plain,
    env: { VAULT: "" },
  });
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), fs.realpathSync(plain));
});

test("page get: prints the frontmatter value", async () => {
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status, stdout } = await run(["page", "get", file, "kind"]);
  assert.equal(status, 0);
  assert.equal(stdout.trim(), "concept");
});

test("page get: prints a list as ['a', 'b']", async () => {
  const file = writeTempPage("---\ntags:\n  - a\n  - b\n---\nbody\n", "");
  const { status, stdout } = await run(["page", "get", file, "tags"]);
  assert.equal(status, 0);
  assert.equal(stdout.trim(), "['a', 'b']");
});

test("page get: absent key exits non-zero", async () => {
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status } = await run(["page", "get", file, "nope"]);
  assert.notEqual(status, 0);
});

test("page set: writes the file back", async () => {
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status } = await run(["page", "set", file, "volatility", "stable"]);
  assert.equal(status, 0);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\nkind: concept\nvolatility: stable\n---\nbody\n",
  );
});

test("page set and page merge each leave one frontmatter block", async () => {
  const root = buildLintableVault();
  const file = path.join(root, "wiki/concepts/a.md");
  const env = { VAULT: root };
  const set = await runEnv(["page", "set", file, "volatility", "stable"], {
    cwd: root,
    env,
  });
  assert.equal(set.status, 0, set.stderr);
  const merge = await runEnv(
    ["page", "merge", file, "related", '["wiki/concepts/b.md"]'],
    { cwd: root, env },
  );
  assert.equal(merge.status, 0, merge.stderr);
  assert.ok(
    !splitFrontmatter(fs.readFileSync(file, "utf8")).body.startsWith("---"),
  );
});

test("page set: canonicalises source_date, truncating a clock", async () => {
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "source_date",
    "2026-07-20T14:30:00Z",
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\nkind: concept\nsource_date: 2026-07-20\n---\nbody\n",
  );
});

test("page set: rejects an invalid calendar date in source_date", async () => {
  // `page set` shares ingest's sourcedate rule, so both reject the same
  // spellings.
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "source_date",
    "2026-13-40",
  ]);
  assert.notEqual(status, 0);
  assert.match(stderr, /valid date/);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\nkind: concept\n---\nbody\n",
  );
});

test("page set: rejects a non-date source_date", async () => {
  const file = writeTempPage("---\nkind: concept\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "source_date",
    "nope",
  ]);
  assert.notEqual(status, 0);
  assert.match(stderr, /valid date/);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\nkind: concept\n---\nbody\n",
  );
});

test("page merge: unions values into a list-valued key", async () => {
  const file = writeTempPage("---\ntags:\n  - a\n---\nbody\n", "");
  const { status } = await run(["page", "merge", file, "tags", '["b", "a"]']);
  assert.equal(status, 0);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntags:\n  - a\n  - b\n---\nbody\n",
  );
});

// A scalar in a list-valued key reads back as no tags at all, hiding the page
// from tag-filtered search, discover and check.

test("page set: writes a bare tags value as a one-element list", async () => {
  const file = writeTempPage("---\ntitle: A\ntags: []\n---\nbody\n", "");
  const { status, stderr } = await run(["page", "set", file, "tags", "alpha"]);
  assert.equal(status, 0, stderr);
  const { stdout } = await run(["page", "get", file, "tags"]);
  assert.equal(stdout.trim(), "['alpha']");
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntitle: A\ntags:\n  - alpha\n---\nbody\n",
  );
});

test("page set: writes a --json tags array as a list", async () => {
  const file = writeTempPage("---\ntitle: A\ntags: []\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "tags",
    '["a", "b"]',
    "--json",
  ]);
  assert.equal(status, 0, stderr);
  const { stdout } = await run(["page", "get", file, "tags"]);
  assert.equal(stdout.trim(), "['a', 'b']");
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntitle: A\ntags:\n  - a\n  - b\n---\nbody\n",
  );
});

test("page set: reads a bare JSON-array value as the list, no flag needed", async () => {
  // `page merge` takes a JSON list with no flag, so `page set` must read that
  // shape too rather than writing it as one literal tag.
  const file = writeTempPage("---\ntitle: A\ntags: []\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "tags",
    '["a", "b"]',
  ]);
  assert.equal(status, 0, stderr);
  const { stdout } = await run(["page", "get", file, "tags"]);
  assert.equal(stdout.trim(), "['a', 'b']");
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntitle: A\ntags:\n  - a\n  - b\n---\nbody\n",
  );
});

test("page set: refuses JSON-array text that does not parse", async () => {
  const before = "---\ntitle: A\ntags: []\n---\nbody\n";
  const file = writeTempPage(before, "");
  const { status, stderr } = await run(["page", "set", file, "tags", '["a",]']);
  assert.notEqual(status, 0);
  assert.match(stderr, /does not parse/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("page set: a --json string for tags is still the one-element list", async () => {
  const file = writeTempPage("---\ntitle: A\ntags: []\n---\nbody\n", "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "tags",
    '"alpha"',
    "--json",
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntitle: A\ntags:\n  - alpha\n---\nbody\n",
  );
});

test("page set: refuses a --json non-string for tags, leaving the file alone", async () => {
  const before = "---\ntitle: A\ntags:\n  - a\n---\nbody\n";
  const file = writeTempPage(before, "");
  const { status, stderr } = await run([
    "page",
    "set",
    file,
    "tags",
    "1",
    "--json",
  ]);
  assert.notEqual(status, 0);
  assert.match(stderr, /tags expects a JSON list of values/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

// The tags must actually be indexed under: the index is a view of HEAD
// (ADR-0015), so the vault is committed after the edit.
test("page set: tags written this way are indexed and findable by --tag", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-tags-"));
  const ref = "wiki/concepts/a.md";
  const abs = path.join(root, ref);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, "---\ntitle: A\ntags: []\n---\n\nbody\n");
  await git.init({ fs, dir: root });
  await git.add({ fs, dir: root, filepath: ref });
  const author = {
    name: "t",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.commit({ fs, dir: root, message: "init", author });

  const set = await run(["page", "set", abs, "tags", "alpha"]);
  assert.equal(set.status, 0, set.stderr);
  await git.add({ fs, dir: root, filepath: ref });
  await git.commit({ fs, dir: root, message: "tag", author });

  const { status, stdout, stderr } = await runEnv(
    ["search", "--tag", "alpha", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    rows.map((row) => row.page_ref),
    [ref],
  );
});

// Edge values: a vault-relative ref is composed, a link passes through, and
// anything else fails without touching the file.

test("page merge: composes a vault-relative ref into an edge link", async () => {
  const root = makeVault({
    "wiki/concepts/foo.md": "---\ntitle: Foo\n---\nbody\n",
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "merge", file, "related", '["wiki/concepts/foo.md"]'],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '---\ntitle: Bar\nrelated:\n  - "[Foo](foo.md)"\n---\nbody\n',
  );
});

test("page merge: relativises across folders and percent-encodes", async () => {
  const root = makeVault({
    "wiki/entities/A B.md": "---\ntitle: A B\n---\nbody\n",
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "merge", file, "related", '["wiki/entities/A B.md"]'],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '---\ntitle: Bar\nrelated:\n  - "[A B](../entities/A%20B.md)"\n---\nbody\n',
  );
});

test("page set: on an edge key writes a list, replacing the old one", async () => {
  const root = makeVault({
    "wiki/concepts/foo.md": "---\ntitle: Foo\n---\nbody\n",
    "wiki/concepts/bar.md":
      '---\ntitle: Bar\nrefines:\n  - "[Old](old.md)"\n---\nbody\n',
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "refines", "wiki/concepts/foo.md"],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '---\ntitle: Bar\nrefines:\n  - "[Foo](foo.md)"\n---\nbody\n',
  );
});

test("page set --json: an empty list clears a list-valued edge key", async () => {
  const root = makeVault({
    "wiki/concepts/bar.md":
      '---\ntitle: Bar\nrelated:\n  - "[Foo](foo.md)"\n---\nbody\n',
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "related", "[]", "--json"],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    "---\ntitle: Bar\nrelated: []\n---\nbody\n",
  );
});

test("page set: passes an already-composed link through unchanged", async () => {
  const root = makeVault({
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "related", "[Foo](foo.md#ttl)"],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '---\ntitle: Bar\nrelated:\n  - "[Foo](foo.md#ttl)"\n---\nbody\n',
  );
});

test("page set: composes raw_source from a vault-relative raw path", async () => {
  const root = makeVault({
    "wiki/sources/stub.md": "---\ntitle: Stub\n---\nbody\n",
    "raw/notes/x y.txt": "raw body\n",
  });
  const file = pagePath(root, "wiki/sources/stub.md");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "raw_source", "raw/notes/x y.txt"],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(file, "utf8"),
    '---\ntitle: Stub\nraw_source: "[x y.txt](../../raw/notes/x%20y.txt)"\n---\nbody\n',
  );
});

test("page set: a page's own vault wins over cwd", async () => {
  const root = makeVault({
    "wiki/concepts/foo.md": "---\ntitle: Foo\n---\nbody\n",
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));
  const file = pagePath(root, "wiki/concepts/bar.md");
  const { status, stderr } = await runEnv(
    ["page", "merge", file, "related", '["wiki/concepts/foo.md"]'],
    { cwd: elsewhere, env: { VAULT: "" } },
  );
  assert.equal(status, 0, stderr);
  assert.match(fs.readFileSync(file, "utf8"), /"\[Foo\]\(foo\.md\)"/);
});

test("read-pages: prints eligible bodies from HEAD as one JSON document", async () => {
  const root = makeVault({
    "wiki/concepts/a.md": "---\ntitle: A\n---\nAlpha body.\n",
    "wiki/concepts/b.md": "---\ntitle: B\n---\nBeta body.\n",
    "wiki/notes.md": "---\ntitle: Misplaced\n---\nnot a page\n",
  });
  const signature = {
    name: "t",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.init({ fs, dir: root });
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "seed",
    author: signature,
    committer: signature,
  });

  const { status, stdout, stderr } = await runEnv(
    ["read-pages", "--limit", "10"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const doc = JSON.parse(stdout);
  assert.deepEqual(
    doc.pages.map((p: { page_ref: string }) => p.page_ref),
    ["wiki/concepts/a.md", "wiki/concepts/b.md"],
  );
  assert.equal(doc.pages[0].body, "Alpha body.\n");
  assert.equal(doc.eligible, 2);
  assert.equal(doc.next_after, null);
});

test("read-pages: a ref that is not a committed page errors, naming it", async () => {
  const root = makeVault({
    "wiki/concepts/a.md": "---\ntitle: A\n---\nAlpha body.\n",
  });
  await git.init({ fs, dir: root });

  const { status, stderr } = await runEnv(
    ["read-pages", "wiki/concepts/a.md"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /wiki\/concepts\/a\.md is not a committed page at HEAD/);
});

test(
  "page merge: composes through a symlinked vault path",
  { skip: process.platform === "win32" },
  async () => {
    const root = makeVault({
      "wiki/concepts/foo.md": "---\ntitle: Foo\n---\nbody\n",
      "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
    });
    const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-link-"));
    const link = path.join(linkDir, "vault");
    fs.symlinkSync(root, link);
    const file = path.join(link, "wiki", "concepts", "bar.md");
    const { status, stderr } = await runEnv(
      ["page", "merge", file, "related", '["wiki/concepts/foo.md"]'],
      { cwd: linkDir, env: { VAULT: "" } },
    );
    assert.equal(status, 0, stderr);
    assert.match(fs.readFileSync(file, "utf8"), /"\[Foo\]\(foo\.md\)"/);
  },
);

test("page merge: refuses an unresolvable ref, naming key and value", async () => {
  const root = makeVault({
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const before = fs.readFileSync(file, "utf8");
  const { status, stderr } = await runEnv(
    ["page", "merge", file, "related", '["wiki/concepts/nope.md"]'],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /related/);
  assert.match(stderr, /wiki\/concepts\/nope\.md/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("page set: refuses a link embedded in prose", async () => {
  const root = makeVault({
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const before = fs.readFileSync(file, "utf8");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "related", "see [Foo](foo.md) here"],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /related/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("page set: refuses a value that is neither link nor ref", async () => {
  const root = makeVault({
    "wiki/concepts/bar.md": "---\ntitle: Bar\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/bar.md");
  const before = fs.readFileSync(file, "utf8");
  const { status, stderr } = await runEnv(
    ["page", "set", file, "related", "junk"],
    {
      cwd: root,
      env: { VAULT: "" },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /related/);
  assert.match(stderr, /junk/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("page merge: raw_source is a single link, not a list", async () => {
  const root = makeVault({
    "wiki/sources/stub.md": "---\ntitle: Stub\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/sources/stub.md");
  const before = fs.readFileSync(file, "utf8");
  const { status, stderr } = await runEnv(
    ["page", "merge", file, "raw_source", '["raw/notes/x.txt"]'],
    { cwd: root, env: { VAULT: "" } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /raw_source/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("hook session-start: reads stdin, records transcript path, exits 0", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const sessionID = "hook-sess-1";
  const payload = JSON.stringify({
    session_id: sessionID,
    transcript_path: "/x/transcript.jsonl",
    cwd: project,
  });
  const { status, stderr } = runWithStdin(["hook", "session-start"], payload);
  assert.equal(status, 0, stderr);
  const stateDir = path.join(project, ".claude", "wiki-knowledge", "sessions");
  assert.equal(
    fs.readFileSync(path.join(stateDir, `${sessionID}.json`), "utf8"),
    JSON.stringify({ transcript_path: "/x/transcript.jsonl" }),
  );
});

test("hook session-start: malformed stdin fails open, exits 0, and leaves a trace", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const sessionID = "hook-sess-bad";
  const { status, stdout, stderr } = runWithStdin(
    ["hook", "session-start"],
    "not json",
    { CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ID: sessionID },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.equal(stderr, "");

  const trace = hookTrace(project, sessionID);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].event, "session-start");
  assert.match(String(trace[0].error), /JSON/);
});

test("hook session-start: malformed stdin outside any project traces anyway", async () => {
  // No $CLAUDE_PROJECT_DIR and no `.claude` ancestor: sessionsDir's fallback is
  // the only directory the refusal could look in, so the trace belongs there
  // rather than nowhere. $HOME is the sandbox, which stops the walk up.
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const { status, stdout, stderr } = runWithStdin(
    ["hook", "session-start"],
    "not json",
    { CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_SESSION_ID: "", HOME: sandbox },
    sandbox,
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.equal(stderr, "");

  const lines = fs
    .readFileSync(path.join(hookStateDir(sandbox), "hook-errors.jsonl"), "utf8")
    .trim()
    .split("\n");
  assert.equal(lines.length, 1);
  assert.equal(
    (JSON.parse(lines[0]) as Record<string, unknown>).event,
    "session-start",
  );
});

test("hook session-start: a handler that throws is swallowed and traced", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const sessionID = "hook-sess-throw";
  // A directory where the transcript record belongs: the handler's write fails,
  // so the failure reaches the wrapper's catch.
  fs.mkdirSync(path.join(hookStateDir(project), `${sessionID}.json`), {
    recursive: true,
  });
  const payload = JSON.stringify({
    session_id: sessionID,
    transcript_path: "/x/transcript.jsonl",
    cwd: project,
  });
  const { status, stdout, stderr } = runWithStdin(
    ["hook", "session-start"],
    payload,
    { CLAUDE_PROJECT_DIR: project },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.equal(stderr, "");

  const trace = hookTrace(project, sessionID);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].event, "session-start");
  assert.match(
    String(trace[0].error),
    /EISDIR|illegal operation|is a directory/i,
  );
});

test("hook post-tool-use: reads stdin, appends one JSON line, exits 0", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const sessionID = "hook-sess-2";
  // The tool call runs in a content folder, but $CLAUDE_PROJECT_DIR (exported
  // to every hook process) names the project, so the line belongs at the
  // project root, not beside the tool call.
  const contentDir = path.join(project, "wiki", "concepts");
  fs.mkdirSync(contentDir, { recursive: true });
  const payload = JSON.stringify({
    session_id: sessionID,
    cwd: contentDir,
    tool_name: "Bash",
    tool_use_id: "tu_1",
    prompt_id: "pr_1",
    duration_ms: 42,
  });
  const { status, stderr } = runWithStdin(["hook", "post-tool-use"], payload, {
    CLAUDE_PROJECT_DIR: project,
  });
  assert.equal(status, 0, stderr);
  assert.ok(
    !fs.existsSync(path.join(contentDir, ".claude")),
    "session state was scattered into a content directory",
  );
  const logDir = path.join(project, ".claude", "wiki-knowledge", "sessions");
  const lines = fs
    .readFileSync(path.join(logDir, `${sessionID}-tool-calls.jsonl`), "utf8")
    .trim()
    .split("\n");
  assert.equal(lines.length, 1);
  const event = JSON.parse(lines[0]);
  assert.equal(event.tool, "Bash");
  assert.equal(event.duration_ms, 42);
});

test("hook post-tool-use: malformed stdin fails open, exits 0, and leaves a trace", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-hook-"));
  const sessionID = "hook-sess-bad-2";
  const { status, stdout, stderr } = runWithStdin(
    ["hook", "post-tool-use"],
    "not json",
    { CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ID: sessionID },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
  assert.equal(stderr, "");

  const trace = hookTrace(project, sessionID);
  assert.equal(trace.length, 1);
  assert.equal(trace[0].event, "post-tool-use");
});

test("hook (bare): errors listing the events, non-zero", async () => {
  const { status, stderr } = await run(["hook"]);
  assert.notEqual(status, 0);
  assert.match(stderr, /name the event, one of session-start, post-tool-use/);
});

test("init: scaffolds a vault, commits it, and prints the root", async () => {
  const root = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-")),
    "vault",
  );
  const { status, stdout, stderr } = await run([
    "init",
    root,
    "--mode",
    "dedicated",
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), path.resolve(root));
  for (const folder of ["concepts", "entities", "sources", "synthesis"]) {
    assert.ok(
      fs.existsSync(path.join(root, "wiki", folder, ".gitkeep")),
      `${folder} missing`,
    );
  }
  assert.ok(fs.existsSync(path.join(root, "raw", ".gitkeep")));
  assert.ok(fs.existsSync(path.join(root, ".gitignore")));
  // The scaffold is committed, so the vault's history is complete from page one.
  const { status: logStatus } = spawnSync("git", ["-C", root, "log"], {
    encoding: "utf8",
  });
  assert.equal(logStatus, 0);
});

test("init: requires --mode", async () => {
  const root = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-")),
    "vault",
  );
  const { status, stderr } = await run(["init", root]);
  assert.notEqual(status, 0);
  assert.match(stderr, /mode/);
});

test("init: refuses a directory that already looks like a vault", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-"));
  fs.mkdirSync(path.join(root, "wiki"));
  // A marker alone is not a vault; a repo is what makes it one.
  const { status: initStatus } = spawnSync("git", ["-C", root, "init"], {
    encoding: "utf8",
  });
  assert.equal(initStatus, 0);
  const { status, stderr } = await run(["init", root, "--mode", "dedicated"]);
  assert.notEqual(status, 0);
  assert.match(stderr, /already looks like a vault/);
});

test("init: a dir nested inside another repo gets its own repo (#671)", async () => {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-"));
  const { status: outerStatus } = spawnSync("git", ["-C", outer, "init"], {
    encoding: "utf8",
  });
  assert.equal(outerStatus, 0);

  // Relative from inside the enclosing repo — the case findRoot hands back
  // unnormalised.
  const { status, stdout, stderr } = await runEnv(
    ["init", "vault", "--mode", "dedicated"],
    { cwd: outer },
  );
  assert.equal(status, 0, stderr);

  const root = path.join(outer, "vault");
  // The child's cwd is the physical path, so /var and /private/var must agree.
  assert.equal(fs.realpathSync(stdout.trim()), fs.realpathSync(root));

  const { status: logStatus, stdout: log } = spawnSync(
    "git",
    ["-C", root, "log", "--format=%s"],
    { encoding: "utf8" },
  );
  assert.equal(logStatus, 0, `no commit in the nested vault:\n${log}`);
  assert.match(log, /Initialize wiki vault/);
  assert.equal(
    path.resolve(await git.findRoot({ fs, filepath: root })),
    path.resolve(root),
  );
});

test("init: seeds a repo around an existing wiki/ tree without git (#323)", async () => {
  const root = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-")),
    "vault",
  );
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "existing.md"),
    "---\ntitle: Existing\n---\n\nBody.\n",
  );
  const { status, stdout, stderr } = await run([
    "init",
    root,
    "--mode",
    "dedicated",
  ]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), path.resolve(root));
  // The initial commit sweeps the pre-existing page in.
  const { status: lsStatus, stdout: ls } = spawnSync(
    "git",
    ["-C", root, "ls-files"],
    { encoding: "utf8" },
  );
  assert.equal(lsStatus, 0);
  assert.ok(ls.includes("wiki/concepts/existing.md"), ls);
});

test("init: query-from-anywhere requires --plugin-root", async () => {
  const root = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-init-")),
    "vault",
  );
  const { status, stderr } = await run([
    "init",
    root,
    "--mode",
    "query-from-anywhere",
  ]);
  assert.notEqual(status, 0);
  assert.match(stderr, /requires a plugin root/);
});

test("save-session: writes a raw capture and prints its vault-relative path", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-ss-"));
  const vault = path.join(project, "vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, ".wiki-root"), "");

  const stateDir = path.join(project, ".claude", "wiki-knowledge", "sessions");
  fs.mkdirSync(stateDir, { recursive: true });
  const sessionID = "abc123-deadbeef";
  const transcript = path.join(project, `${sessionID}.jsonl`);
  const lines = [
    JSON.stringify({
      type: "user",
      isMeta: false,
      isSidechain: false,
      message: { role: "user", content: "hello" },
    }),
    JSON.stringify({
      type: "assistant",
      isMeta: false,
      isSidechain: false,
      message: { role: "assistant", content: "world" },
    }),
  ];
  fs.writeFileSync(transcript, lines.join("\n"));
  fs.writeFileSync(
    path.join(stateDir, `${sessionID}.json`),
    JSON.stringify({ transcript_path: transcript }),
  );

  // cwd must be inside `project` so the hook's state is found; VAULT points
  // at the vault, and an inherited OPENCODE_SESSION_ID must not divert the path.
  const { status, stdout, stderr } = await runEnv(
    ["save-session", "--slug", "a session"],
    {
      cwd: project,
      env: {
        CLAUDE_CODE_SESSION_ID: sessionID,
        OPENCODE_SESSION_ID: "",
        VAULT: vault,
      },
    },
  );
  assert.equal(status, 0, stderr);
  const rel = stdout.trim();
  assert.match(
    rel,
    /^raw\/conversations\/\d{4}-\d{2}-\d{2}-\d{4}-a-session-abc123\.md$/,
  );
  assert.ok(fs.existsSync(path.join(vault, ...rel.split("/"))));
});

test("save-session: errors and exits non-zero when no session id is set", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-ss-"));
  const vault = path.join(project, "vault");
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, ".wiki-root"), "");

  const { status, stderr } = await runEnv(["save-session"], {
    cwd: project,
    env: {
      VAULT: vault,
      // Clear inherited session-id vars so this exercises the no-id path.
      CLAUDE_CODE_SESSION_ID: "",
      OPENCODE_SESSION_ID: "",
    },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /CLAUDE_CODE_SESSION_ID|OPENCODE_SESSION_ID/);
});

test("tool-call-stats: prints the summary for a session log", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-tcs-"));
  const sessionID = "abc123-deadbeef";
  const logDir = path.join(project, ".claude", "wiki-knowledge", "sessions");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, `${sessionID}-tool-calls.jsonl`),
    `${JSON.stringify({ tool: "Bash", prompt_id: "p1" })}\n` +
      `${JSON.stringify({ tool: "Bash", prompt_id: "p1" })}\n` +
      `${JSON.stringify({ tool: "Read", prompt_id: "p2" })}\n`,
  );

  const { status, stdout, stderr } = await runEnv(
    ["tool-call-stats", "--session-id", sessionID],
    {
      cwd: project,
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Total tool calls: 3/);
  assert.match(stdout, /Bash/);
  assert.match(stdout, /Read/);
  assert.match(stdout, /1\.5 calls\/prompt/);
});

test("tool-call-stats: errors when no session id is set", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-tcs-"));
  const { status, stderr } = await runEnv(["tool-call-stats"], {
    cwd: project,
    env: { CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /no session_id/);
});

test("tool-call-stats: errors when no log exists for the session", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-tcs-"));
  const { status, stderr } = await runEnv(
    ["tool-call-stats", "--session-id", "nope-none"],
    { cwd: project },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /no log found/);
});

test("unknown command: commander itself errors with the bad-invocation code", async () => {
  const { status } = await run(["totally-bogus-command"]);
  assert.equal(status, 2);
});

test("root: a stray leading option is named instead of answering with the usage block", async () => {
  const { status, stdout, stderr } = await run(["--json", "search", "x"]);
  assert.equal(status, 2, stderr);
  assert.equal(stdout, "");
  assert.match(stderr, /^unknown option '--json'/);
  assert.match(stderr, /after the subcommand/);
});

test("root: --version prints the plugin version and exits 0", async () => {
  // A source run has no build-time define, so it prints the dev fallback;
  // cli.smoke.test.ts asserts the real version baked into the bundle.
  const { status, stdout, stderr } = await run(["--version"]);
  assert.equal(status, 0, stderr);
  assert.match(stdout.trim(), /^\d+\.\d+\.\d+(-dev)?$/);
  assert.equal(stderr, "");
});

// ---------------------------------------------------------------------------
// The exit-code contract (ADR-0034): 2 = bad invocation, 1 = bad environment.
// Its own section because what is pinned here is the classification, not
// merely "something failed" — per class, by exact code.
// ---------------------------------------------------------------------------

test("exit 0: help, --version and the bare-invocation usage dump", async () => {
  for (const args of [[], ["--help", "search"]]) {
    const { status, stdout, stderr } = await run(args);
    assert.equal(status, 0, `${args.join(" ")}: ${stderr}`);
    assert.match(stdout, /Usage:/);
  }
  assert.equal((await run(["--version"])).status, 0);
});

test("exit 2: an unknown subcommand, a stray root option and a missing required argument", async () => {
  const cases = [
    ["totally-bogus-command"],
    ["--json", "search", "x"],
    ["place"],
    ["vault", "move", "only-one-arg"],
    // A hook event is an argument too, even though hooks.json swallows the code.
    ["hook"],
  ];
  for (const args of cases) {
    const { status, stdout, stderr } = await run(args);
    assert.equal(status, 2, `${args.join(" ")}: ${stderr}`);
    assert.equal(stdout, "");
  }
});

test("exit 2: an out-of-range enum value and an unparseable numeric flag", async () => {
  const cases = [
    ["place", "nonsense", "X"],
    ["search", "x", "--limit", "abc"],
    ["search", "x", "--volatility", "bogus"],
    ["search", "x", "--date-field", "bogus"],
  ];
  for (const args of cases) {
    const { status, stdout, stderr } = await run(args);
    assert.equal(status, 2, `${args.join(" ")}: ${stderr}`);
    assert.equal(stdout, "");
  }
});

test("exit 2: a malformed --raw FTS5 expression", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(["search", "--raw", "AND"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 2, stderr);
  assert.match(stderr, /not a valid FTS5 expression/);
});

test("exit 1: a malformed plan document is bad environment, not bad invocation", async () => {
  // The case that separates "the remedy is in the invocation" from "the remedy
  // is in the file": the flag named an existing file and the fault is inside
  // it, so re-reading `--help` would not have prevented this.
  const root = await buildCommittedVault();
  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(planPath, "{ not json at all");
  const { status, stderr } = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /invalid plan JSON/);
});

test("exit 1: a named page that does not exist, and an absent frontmatter key", async () => {
  const root = makeVault({
    "wiki/concepts/a.md":
      "---\ntitle: A\nsummary: s\ntags: []\nsource_date: 2026-01-01\nvolatility: stable\n---\n\n",
  });
  const missing = await runEnv(["read-page", "wiki/concepts/missing.md"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /page not found: wiki\/concepts\/missing\.md/);

  // `page get` on a key the page does not carry is the documented probe.
  const absent = await runEnv(
    ["page", "get", pagePath(root, "wiki/concepts/a.md"), "no-such-key"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(absent.status, 1, absent.stderr);
  assert.match(absent.stderr, /no frontmatter key "no-such-key"/);

  // A ref that names no page is the same class as an absent file, even though
  // the ref arrived as an argument.
  const badEdge = await runEnv(
    [
      "page",
      "set",
      pagePath(root, "wiki/concepts/a.md"),
      "related",
      "wiki/concepts/missing.md",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(badEdge.status, 1, badEdge.stderr);
  assert.match(badEdge.stderr, /no page at "wiki\/concepts\/missing\.md"/);
});

test("exit 1: a vault refusal, and discover --ref naming an uncommitted page", async () => {
  const root = await buildCommittedVault();
  const moved = await runEnv(
    ["vault", "move", "wiki/concepts/missing.md", "wiki/concepts/x.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(moved.status, 1, moved.stderr);

  const uncommitted = await runEnv(
    ["discover", "--ref", "wiki/concepts/uncommitted.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(uncommitted.status, 1, uncommitted.stderr);
  assert.match(uncommitted.stderr, /not a committed page at HEAD/);

  // A git refusal: a manifest that changes nothing.
  const manifest = path.join(root, "manifest.json");
  fs.writeFileSync(manifest, JSON.stringify({ created: [] }));
  const committed = await runEnv(["commit", "--manifest", manifest], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(committed.status, 1, committed.stderr);
});

test("exit 1: a search-index refusal — a directory that is no vault of its own", async () => {
  // Not a missing flag but a missing repository: `Index.open` refuses the root,
  // and re-reading `--help` would not have prevented it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-no-git-"));
  const { status, stderr } = await runEnv(["search", "anything"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /no git repository of its own/);
});

test("ingest: executes a plan against a real git vault, printing the SHA, the written refs then the cost summary", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "doc.md"), "raw\n");
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\n---\nbody\n",
  );

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Deploy notes",
      action: "ingest",
      source_date: "2026-03-01",
      sources: ["raw/doc.md"],
      pages: [
        {
          op: "create",
          title: "Doc",
          kind: "source",
          body: "stub body\n",
          frontmatter: {
            summary: "the doc",
            raw_source: true,
            volatility: "stable",
          },
        },
        {
          op: "create",
          title: "Prepared Statements",
          kind: "concept",
          body: "page body\n",
          frontmatter: { summary: "s", volatility: "stable" },
          edges: { source: ["wiki/sources/doc.md"] },
        },
        {
          op: "update",
          title: "A",
          page_ref: "wiki/concepts/a.md",
          body: "new body\n",
          edges: { source: ["wiki/sources/doc.md"] },
        },
      ],
    }),
  );

  const sessions = path.join(root, ".claude", "wiki-knowledge", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(
    path.join(sessions, "ingest-order-tool-calls.jsonl"),
    `${JSON.stringify({ tool: "Read", prompt_id: "p1" })}\n`,
  );

  const { status, stdout, stderr } = await runEnv(
    ["ingest", "--plan", planPath],
    {
      cwd: root,
      env: {
        VAULT: root,
        CLAUDE_PROJECT_DIR: root,
        CLAUDE_CODE_SESSION_ID: "ingest-order",
      },
    },
  );
  assert.equal(status, 0, stderr);
  // The commit SHA is always the first line of stdout; the written page refs
  // follow in plan order, then the cost summary.
  const lines = stdout.split("\n");
  assert.match(lines[0], /^[0-9a-f]{40}$/);
  assert.deepEqual(lines.slice(1, 4), [
    "create wiki/sources/doc.md",
    "create wiki/concepts/prepared-statements.md",
    "update wiki/concepts/a.md",
  ]);
  assert.match(lines[4], /^Total tool calls: 1$/);
  assert.ok(fs.existsSync(path.join(root, "wiki", "sources", "doc.md")));
  assert.ok(
    fs.existsSync(
      path.join(root, "wiki", "concepts", "prepared-statements.md"),
    ),
  );
  assert.ok(
    !fs.existsSync(planPath),
    "plan file should be deleted after successful ingest",
  );

  const { status: logStatus } = spawnSync(
    "git",
    ["-C", root, "log", "--oneline"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(logStatus, 0);
});

// The writer and the checker must not disagree about a fresh vault.
test("ingest: a freshly ingested vault is clean under missing-volatility-source-date", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-clean-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  const signature = {
    name: "test",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.init({ fs, dir: root });
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "doc.md"), "raw\n");
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "seed",
    author: signature,
    committer: signature,
  });

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Deploy notes",
      source_date: "2026-03-01",
      sources: ["raw/doc.md"],
      pages: [
        {
          op: "create",
          title: "Doc",
          kind: "source",
          body: "stub body\n",
          frontmatter: {
            summary: "the doc",
            raw_source: true,
            volatility: "stable",
          },
        },
        {
          op: "create",
          title: "Prepared Statements",
          kind: "concept",
          body: "page body\n",
          frontmatter: { summary: "s", volatility: "stable" },
          edges: { source: ["wiki/sources/doc.md"] },
        },
      ],
    }),
  );

  const ingested = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.equal(ingested.status, 0, ingested.stderr);

  const { status, stdout, stderr } = await runEnv(
    ["check", "missing-volatility-source-date", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "");
});

test("ingest: a consolidate plan absorbs, deletes and commits once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-cli-con-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "caching.md"),
    "---\ntitle: Caching\n---\nCaching is remembering a value.\n",
  );
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "caching-ttl.md"),
    "---\ntitle: Caching TTL\n---\nA cache entry expires after its TTL.\n",
  );

  // Committed first: the executor stages the deleted loser as a removal, and a
  // path git never tracked is a hard error.
  const signature = {
    name: "test",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.init({ fs, dir: root });
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "seed",
    author: signature,
    committer: signature,
  });

  const assessed = await assessCluster(root, ["wiki/concepts/caching-ttl.md"]);
  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Caching",
      action: "consolidate",
      consolidates: ["wiki/concepts/caching-ttl.md"],
      assessed: {
        head: assessed.head,
        members: assessed.members.map((m) => ({
          page_ref: m.page_ref,
          blob_oid: m.blob_oid,
        })),
      },
      pages: [
        {
          op: "update",
          page_ref: "wiki/concepts/caching.md",
          body: "Caching is remembering a value.\n\nA cache entry expires after its TTL.\n",
        },
      ],
    }),
  );

  const { status, stdout, stderr } = await runEnv(
    ["ingest", "--plan", planPath],
    {
      cwd: root,
      env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
    },
  );
  assert.equal(status, 0, stderr);
  const consolidateLines = stdout.split("\n");
  assert.match(consolidateLines[0], /^[0-9a-f]{40}$/);
  assert.deepEqual(consolidateLines.slice(1, 2), [
    "update wiki/concepts/caching.md",
  ]);
  assert.ok(
    !fs.existsSync(path.join(root, "wiki", "concepts", "caching-ttl.md")),
    "the absorbed page should be deleted",
  );
  assert.ok(!fs.existsSync(planPath), "plan file should be deleted");

  const { stdout: shown } = spawnSync(
    "git",
    ["-C", root, "show", "--format=%s%n%b", "--no-patch", "HEAD"],
    { encoding: "utf8" },
  );
  assert.match(shown, /consolidate: Caching/);
  assert.match(shown, /deleted: wiki\/concepts\/caching-ttl\.md/);

  const { stdout: tree } = spawnSync(
    "git",
    ["-C", root, "ls-tree", "-r", "--name-only", "HEAD"],
    { encoding: "utf8" },
  );
  assert.ok(!tree.includes("caching-ttl.md"), tree);
});

test("ingest: plan file NOT deleted when ingest fails", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  // The plan names a missing raw file, so validation fails.
  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Broken plan",
      action: "ingest",
      source_date: "2026-03-01",
      raw: "raw/missing.md",
      pages: [
        {
          op: "create",
          title: "T",
          kind: "concept",
          body: "b\n",
          frontmatter: { summary: "s" },
        },
      ],
    }),
  );

  const { status } = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.notEqual(status, 0);
  assert.ok(fs.existsSync(planPath), "plan file must survive a failed ingest");
});

test("ingest: a misspelled action is refused before any commit", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Misspelled",
      action: "synthsize",
      pages: [
        {
          op: "create",
          title: "T",
          kind: "concept",
          body: "b\n",
          frontmatter: { volatility: "stable" },
        },
      ],
    }),
  );

  const { status, stderr } = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.notEqual(status, 0);
  assert.match(
    stderr,
    new RegExp(`plan\\.action must be one of ${PlanActions.join("\\|")}`),
    stderr,
  );
  const log = await git.log({ fs, dir: root });
  assert.equal(log.length, 1, "a refused plan must not commit");
});

test("ingest: a source-to-source edge is refused, and nothing is written", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  fs.mkdirSync(path.join(root, "wiki", "sources"), { recursive: true });
  const alpha = "---\ntitle: Alpha\n---\nbody\n";
  const beta = "---\ntitle: Beta\n---\nbody\n";
  fs.writeFileSync(path.join(root, "wiki", "sources", "alpha.md"), alpha);
  fs.writeFileSync(path.join(root, "wiki", "sources", "beta.md"), beta);
  await git.init({ fs, dir: root });
  for (const filepath of ["wiki/sources/alpha.md", "wiki/sources/beta.md"]) {
    await git.add({ fs, dir: root, filepath });
  }
  const author = {
    name: "test",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author,
    committer: author,
  });

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Stub chain",
      action: "ingest",
      pages: [
        {
          op: "update",
          page_ref: "wiki/sources/beta.md",
          body: "rewritten\n",
          edges: { source: ["wiki/sources/alpha.md"] },
        },
      ],
    }),
  );

  const { status, stderr } = await runEnv(["ingest", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root, CLAUDE_CODE_SESSION_ID: "" },
  });
  assert.notEqual(status, 0);
  assert.match(
    stderr,
    /pages\[0\]\.edges\.source .*wiki\/sources\/beta\.md .*wiki\/sources\/alpha\.md/,
    stderr,
  );
  assert.equal(
    fs.readFileSync(path.join(root, "wiki", "sources", "beta.md"), "utf8"),
    beta,
    "a refused plan must write nothing",
  );
  const log = await git.log({ fs, dir: root });
  assert.equal(log.length, 1, "a refused plan must not commit");
});

test("ingest: --dry-run prints the describe, writes nothing", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "T",
      pages: [
        {
          op: "create",
          title: "A",
          kind: "concept",
          body: "b\n",
          frontmatter: { volatility: "stable" },
        },
      ],
    }),
  );

  const { status, stdout, stderr } = await runEnv(
    ["ingest", "--plan", planPath, "--dry-run"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "ingest: T\n  create wiki/concepts/a.md");
  assert.ok(!fs.existsSync(path.join(root, "wiki", "concepts", "a.md")));
});

test("ingest: --dry-run refuses a create title that cannot name a file", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  const planPath = path.join(root, "plan.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "T",
      pages: [
        {
          op: "create",
          title: "!!!",
          kind: "concept",
          body: "b\n",
          frontmatter: { volatility: "stable" },
        },
      ],
    }),
  );

  const { status, stdout, stderr } = await runEnv(
    ["ingest", "--plan", planPath, "--dry-run"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(
    status,
    1,
    "a plan the executor would refuse must not dry-run green",
  );
  assert.match(
    stderr,
    /pages\[0\]\.title "!!!" slugifies to nothing — a page filename is built from a-z and 0-9/,
  );
  assert.equal(stdout.trim(), "", "a refused plan describes nothing");
});

test("ingest: --plan and --ignore are mutually exclusive, one required", async () => {
  const { status, stderr } = await run(["ingest"]);
  assert.equal(status, 2, stderr);
  assert.match(stderr, /--plan|--ignore/);
});

test("ingest: --ignore appends to the folder's .ingestignore", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  fs.mkdirSync(path.join(root, "raw", "emails"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "emails", "foo.eml"), "x");

  const { status, stderr } = await runEnv(
    ["ingest", "--ignore", "raw/emails/foo.eml", "--ignore-comment", "done"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const ignoreFile = fs.readFileSync(
    path.join(root, "raw", "emails", ".ingestignore"),
    "utf8",
  );
  assert.equal(ignoreFile, "foo.eml  # done\n");
});

test("ingest: multiple --ignore flags in one call all get written", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  fs.mkdirSync(path.join(root, "raw", "emails"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "emails", "a.eml"), "x");
  fs.writeFileSync(path.join(root, "raw", "emails", "b.eml"), "x");

  const { status, stderr } = await runEnv(
    [
      "ingest",
      "--ignore",
      "raw/emails/a.eml",
      "--ignore",
      "raw/emails/b.eml",
      "--ignore-comment",
      "bulk",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const ignoreFile = fs.readFileSync(
    path.join(root, "raw", "emails", ".ingestignore"),
    "utf8",
  );
  assert.ok(ignoreFile.includes("a.eml  # bulk\n"), ignoreFile);
  assert.ok(ignoreFile.includes("b.eml  # bulk\n"), ignoreFile);
});

test("ingest: --ignore rejects a path outside raw/", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-ingest-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  const { status, stderr } = await runEnv(
    ["ingest", "--ignore", "notes/x.md"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /under raw\//);
});

test("commit: writes one structured commit per manifest, printing the SHA", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-commit-"),
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\n---\nbody\n",
  );

  const manifest = path.join(root, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({ title: "T", created: ["wiki/concepts/a.md"] }),
  );

  const { status, stdout, stderr } = await runEnv(
    ["commit", "--manifest", manifest],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stdout.trim(), /^[0-9a-f]{40}$/);
});

test("commit: a missing --manifest flag errors non-zero", async () => {
  const { status, stderr } = await run(["commit"]);
  assert.notEqual(status, 0);
  assert.match(stderr, /manifest/);
});

test("commit: a manifest failing chain-of-evidence is rejected non-zero", async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "enchiridion-cli-commit-"),
  );
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\n---\nbody\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  await git.init({ fs, dir: root });
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "initial",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });

  const manifest = path.join(root, "manifest.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify({
      title: "T",
      created: ["wiki/concepts/a.md"],
      raw_source: "raw/doc.md",
    }),
  );

  const { status, stderr } = await runEnv(["commit", "--manifest", manifest], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 1, stderr);
  assert.match(
    stderr,
    /needs a wiki\/sources\/ stub among the pages this plan writes whose raw_source points at it/,
  );
});

test("place: prints the vault-relative path for a valid kind and title", async () => {
  const { status, stdout } = await run([
    "place",
    "concept",
    "Connection Pooling",
  ]);
  assert.equal(status, 0);
  assert.equal(stdout.trim(), "wiki/concepts/connection-pooling.md");
});

test("place: unknown kind errors with the bad-invocation code", async () => {
  const { status, stderr } = await run(["place", "nonsense", "X"]);
  assert.equal(status, 2, stderr);
  assert.match(stderr, /unknown kind/);
});

test("read-page: prints a page's full markdown by vault-relative ref", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-rp-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\nsummary: s\n---\n\nbody text\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stdout, stderr } = await runEnv(
    ["read-page", "wiki/concepts/a.md"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "---\ntitle: A\nsummary: s\n---\n\nbody text\n");
});

test("read-page --json: emits {page_ref, frontmatter, body} as one compact line", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-rp-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\ntags:\n  - db\n---\n\nbody text\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stdout, stderr } = await runEnv(
    ["read-page", "wiki/concepts/a.md", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.equal(payload.page_ref, "wiki/concepts/a.md");
  assert.deepEqual(payload.frontmatter, { title: "A", tags: ["db"] });
  assert.equal(payload.body, "\nbody text\n");
  // One document, one line: not pretty-printed across many.
  assert.equal(stdout, JSON.stringify(payload) + "\n");
});

test("read-page: a missing ref errors non-zero", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-rp-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stderr } = await runEnv(
    ["read-page", "wiki/concepts/missing.md"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /page not found: wiki\/concepts\/missing\.md in /);
  assert.match(stderr, /vault-relative/);
});

test("page: a missing file and a directory are named, not leaked as errno", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-pg-"));
  const missing = path.join(root, "nope.md");

  const absent = await run(["page", "get", missing, "title"]);
  assert.notEqual(absent.status, 0);
  assert.equal(absent.stderr.trim(), `no such file: ${missing}`);

  const directory = await run(["page", "get", root, "title"]);
  assert.notEqual(directory.status, 0);
  assert.equal(
    directory.stderr.trim(),
    `${root} is a directory, not a markdown file`,
  );
});

test("page: a missing relative path reports the absolute path it resolved to", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-cwd-"));
  const { status, stderr } = await runEnv(
    ["page", "get", "wiki/concepts/alpha.md", "title"],
    { cwd, env: { VAULT: "" } },
  );
  assert.notEqual(status, 0);
  const resolved = path.join(
    fs.realpathSync(cwd),
    "wiki",
    "concepts",
    "alpha.md",
  );
  assert.ok(stderr.includes(`resolved to ${resolved}`), stderr);
  assert.match(stderr, /filesystem path/);
  assert.match(stderr, /vault-relative/);
  assert.match(stderr, /absolute path/);
});

test("page: a vault-relative ref naming a real page is named as a ref", async () => {
  const root = makeVault({
    "wiki/concepts/alpha.md": "---\ntitle: Alpha\n---\nbody\n",
  });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));
  const { status, stderr } = await runEnv(
    ["page", "get", "wiki/concepts/alpha.md", "title"],
    { cwd: elsewhere, env: { VAULT: fs.realpathSync(root) } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /is a vault-relative page ref/);
  assert.ok(
    stderr.includes(pagePath(fs.realpathSync(root), "wiki/concepts/alpha.md")),
    stderr,
  );
});

test("page get|set|merge: a vault-relative ref fails without writing", async () => {
  const root = makeVault({
    "wiki/concepts/alpha.md": "---\ntitle: Alpha\n---\nbody\n",
  });
  const file = pagePath(root, "wiki/concepts/alpha.md");
  const before = fs.readFileSync(file, "utf8");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));
  const env = { VAULT: fs.realpathSync(root) };
  const invocations: string[][] = [
    ["page", "get", "wiki/concepts/alpha.md", "title"],
    ["page", "set", "wiki/concepts/alpha.md", "volatility", "stable"],
    ["page", "merge", "wiki/concepts/alpha.md", "tags", '["alpha"]'],
  ];
  for (const args of invocations) {
    const { status, stderr } = await runEnv(args, { cwd: elsewhere, env });
    assert.notEqual(status, 0, args.join(" "));
    assert.match(stderr, /is a vault-relative page ref/, args.join(" "));
    assert.equal(fs.readFileSync(file, "utf8"), before, args.join(" "));
  }
});

test("page: a vault-relative path that is not a page is not called a ref", async () => {
  const root = makeVault({ "raw/notes/x.txt": "raw body\n" });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));
  const { status, stderr } = await runEnv(
    ["page", "get", "raw/notes/x.txt", "title"],
    { cwd: elsewhere, env: { VAULT: fs.realpathSync(root) } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /not a vault-relative page ref/);
});

test("page --help spells <file> as a filesystem path, not a page ref", async () => {
  const { status, stdout } = await run(["page", "get", "--help"]);
  assert.equal(status, 0);
  assert.match(stdout, /filesystem path/i);
  assert.match(stdout, /not a vault-relative/i);
});

test("page commands name the file when its frontmatter will not parse", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-pg-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "bad.md"),
    "---\ntitle: [unclosed\n---\n\nbody\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const get = await runEnv(["page", "get", "wiki/concepts/bad.md", "title"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(get.status, 0);
  assert.ok(
    get.stderr.startsWith("wiki/concepts/bad.md: invalid frontmatter YAML: "),
    get.stderr,
  );
  assert.match(get.stderr, /repair the block between the --- fences/);

  const readJson = await runEnv(
    ["read-page", "wiki/concepts/bad.md", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.notEqual(readJson.status, 0);
  assert.match(
    readJson.stderr,
    /^wiki\/concepts\/bad\.md: invalid frontmatter YAML: /,
  );
});

test("read-page: wrong argument count errors non-zero", async () => {
  const { status } = await run(["read-page"]);
  assert.notEqual(status, 0);
});

test("superseded-by: resolves a seed to its current head", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-ssby-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "old.md"),
    "---\ntitle: Old\nsummary: s\ntags: []\nsource_date: 2026-01-01\nvolatility: stable\n---\n\n",
  );
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "new.md"),
    '---\ntitle: New\nsummary: s\ntags: []\nsource_date: 2026-01-01\nvolatility: stable\nsupersedes:\n  - "[Old](old.md)"\n---\n\n',
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stdout, stderr } = await runEnv(
    ["superseded-by", "wiki/concepts/old.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/concepts/old.md  ->  wiki/concepts/new.md");
});

test("superseded-by: a current page prints (current)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-ssby-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\nsummary: s\ntags: []\nsource_date: 2026-01-01\nvolatility: stable\n---\n\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stdout, stderr } = await runEnv(
    ["superseded-by", "wiki/concepts/a.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout.trim(), "wiki/concepts/a.md  (current)");
});

test("superseded-by: no args errors non-zero", async () => {
  const { status } = await run(["superseded-by"]);
  assert.notEqual(status, 0);
});

test("superseded-by: refuses a ref that names no page, naming it", async () => {
  const root = makeVault({
    "wiki/concepts/a.md":
      "---\ntitle: A\nsummary: s\ntags: []\nsource_date: 2026-01-01\nvolatility: stable\n---\n\n",
  });
  const { status, stdout, stderr } = await runEnv(
    ["superseded-by", "wiki/concepts/a.md", "wiki/concepts/missing.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 1, stderr);
  assert.equal(stdout, "");
  assert.ok(stderr.includes("wiki/concepts/missing.md"), stderr);
});

test("ingest-scan: lists eligible raw files", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-iscan-"));
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(path.join(root, "raw", "foo.md"), "raw");
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "a.md"),
    "---\ntitle: A\n---\n\n",
  );
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stdout, stderr } = await runEnv(["ingest-scan", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const records = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, "eligible");
  assert.equal(records[0].raw_rel, "raw/foo.md");
  assert.equal(records[0].reason, "never-ingested");
});

// ---------------------------------------------------------------------------
// check / fix — the vault-health pair
// ---------------------------------------------------------------------------

/** A vault with two structural violations and two well-formed pages. */
function buildLintableVault(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-check-"));
  const write = (rel: string, content: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write("wiki/loose.md", "---\ntitle: Loose\nsummary: s\n---\n\n");
  write(
    "wiki/concepts/nested/deep.md",
    "---\ntitle: Deep\nsummary: s\n---\n\n",
  );
  write("wiki/concepts/a.md", "---\ntitle: A\nsummary: s\n---\n\n");
  write("wiki/concepts/b.md", "---\ntitle: B\nsummary: s\n---\n\n");
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  return root;
}

/** The lintable vault plus a page with an unquoted YAML list link. Kept out of
 * [buildLintableVault]: `- [B](b.md)` is unparseable, so every record-reading
 * check on that vault would throw. */
function buildQuotelessVault(): string {
  const root = buildLintableVault();
  fs.writeFileSync(
    path.join(root, "wiki/concepts/a.md"),
    "---\ntitle: A\nsummary: s\nrelated:\n  - [B](b.md)\n---\n\n",
  );
  return root;
}

test("check --json: one finding per line, each a self-contained object", async () => {
  const root = buildLintableVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "kind-folder-conformance", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((r) => r.pageRef),
    ["wiki/concepts/nested/deep.md", "wiki/loose.md"],
  );
  assert.match(rows[1].detail, /at wiki\/ root/);
  // One object per line, not an array: a consumer iterates without buffering.
  assert.notEqual(stdout.trim()[0], "[");
});

test("check --json: a clean check is silence, not []", async () => {
  const root = buildLintableVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "contradiction-callouts", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
});

test("check tags-shape --json: names each page and its offending value", async () => {
  const root = buildLintableVault();
  fs.writeFileSync(
    path.join(root, "wiki/concepts/a.md"),
    '---\ntitle: A\nsummary: s\ntags:\n  - windsor", "campaign-tactics\n---\n\n',
  );
  fs.writeFileSync(
    path.join(root, "wiki/concepts/b.md"),
    "---\ntitle: B\nsummary: s\ntags: alpha\n---\n\n",
  );
  const { status, stdout, stderr } = await runEnv(
    ["check", "tags-shape", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(rows, [
    {
      pageRef: "wiki/concepts/a.md",
      detail:
        'tags entry is not a plain tag: "windsor\\", \\"campaign-tactics"',
    },
    { pageRef: "wiki/concepts/b.md", detail: 'tags is not a list: "alpha"' },
  ]);
});

test("check duplicate-frontmatter --json: names a page with a second block", async () => {
  const root = buildLintableVault();
  const block = "---\ntitle: A\nsummary: s\n---\n";
  fs.writeFileSync(path.join(root, "wiki/concepts/a.md"), block + block + "\n");
  const { status, stdout, stderr } = await runEnv(
    ["check", "duplicate-frontmatter", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((r) => r.pageRef),
    ["wiki/concepts/a.md"],
  );
  assert.match(rows[0].detail, /2 frontmatter blocks/);
});

test("check: an unknown name errors non-zero, naming the known ones", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(["check", "nope"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown check "nope"/);
});

/** The lintable vault plus a page with a bare-path edge. Valid YAML, unlike
 * [buildQuotelessVault], so only the edge is refused. */
function buildBareEdgeVault(): string {
  const root = buildLintableVault();
  fs.writeFileSync(
    path.join(root, "wiki/concepts/a.md"),
    "---\ntitle: A\nsummary: s\nrelated:\n  - wiki/concepts/b.md\n---\n\n",
  );
  return root;
}

test("check frontmatter-link-format --json: a bare-path edge is a finding, not a crash", async () => {
  const root = buildBareEdgeVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "frontmatter-link-format", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(rows, [
    {
      pageRef: "wiki/concepts/a.md",
      detail: 'related: not a markdown link: "wiki/concepts/b.md"',
    },
  ]);
});

test("check missing-volatility-source-date --json: a bare-path edge does not blank the run", async () => {
  const root = buildBareEdgeVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "missing-volatility-source-date", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    rows.map((r) => r.pageRef),
    [
      "wiki/concepts/a.md",
      "wiki/concepts/a.md",
      "wiki/concepts/b.md",
      "wiki/concepts/b.md",
    ],
  );
});

/** A committed vault with one fragmented concept pair; committed because the
 * check reads the search index, a view of HEAD (ADR-0015). */
async function buildFragmentedVault(
  extra: Record<string, string> = {},
): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-frag-"));
  const files = {
    "wiki/concepts/cache-eviction.md":
      "---\ntitle: Cache eviction\ntags:\n  - caching\n  - performance\n---\n" +
      "See [cache invalidation](cache-invalidation.md).\n",
    "wiki/concepts/cache-invalidation.md":
      "---\ntitle: Cache invalidation\ntags:\n  - caching\n  - performance\n---\n" +
      "Body.\n",
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  await git.init({ fs, dir: root });
  for (const filepath of Object.keys(files)) {
    await git.add({ fs, dir: root, filepath });
  }
  const author = {
    name: "t",
    email: "t@e.com",
    timestamp: 1,
    timezoneOffset: 0,
  };
  await git.commit({
    fs,
    dir: root,
    message: "init",
    author,
    committer: author,
  });
  return root;
}

test("check concept-fragmentation --json: a cluster carries the structured proposal", async () => {
  const root = await buildFragmentedVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "concept-fragmentation", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pageRef, "wiki/concepts/cache-invalidation.md");
  assert.equal(
    rows[0].cluster.suggestedSurvivor,
    "wiki/concepts/cache-invalidation.md",
  );
  assert.deepEqual(
    rows[0].cluster.members.map((m: { pageRef: string }) => m.pageRef),
    ["wiki/concepts/cache-eviction.md", "wiki/concepts/cache-invalidation.md"],
  );
  assert.deepEqual(rows[0].cluster.basis, {
    tags: ["caching", "performance"],
    titleTokens: ["cache"],
  });
});

test("check --min-similarity: a value above every pair scores is silent", async () => {
  const root = await buildFragmentedVault();
  const { status, stdout, stderr } = await runEnv(
    ["check", "concept-fragmentation", "--min-similarity", "0.9", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
});

test("check --all --json: every row names its check, in registry order", async () => {
  // Two independent checks seeded, so a run that stops at the first is caught.
  const root = await buildFragmentedVault({
    "wiki/concepts/bare-edge.md":
      "---\ntitle: Bare edge\nrelated:\n  - wiki/concepts/cache-eviction.md\n---\n\n",
  });
  const { status, stdout, stderr } = await runEnv(
    ["check", "--all", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  // Hand-rolled, not read back out of CHECKS: the fixture's violations are
  // known, so a check that silently stopped running shows up as a missing slug.
  const expected = [
    "frontmatter-link-format",
    "missing-volatility-source-date",
    "orphans",
    "concept-fragmentation",
  ];
  assert.deepEqual([...new Set(rows.map((r) => r.check))], expected);
  // Registry order, not grouped by page: a consumer reads the run as one pass.
  const order = Object.keys(CHECKS);
  const ranks = rows.map((r) => order.indexOf(r.check));
  assert.deepEqual(
    ranks,
    [...ranks].sort((a, b) => a - b),
  );
  // The fragmented pair's cluster still carries its structured proposal.
  const fragmented = rows.find((r) => r.check === "concept-fragmentation");
  assert.equal(fragmented.cluster.members.length, 2);
});

test("check: neither a name nor --all errors non-zero", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(["check"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /--all/);
});

/** Two edge-shape violations on one page: `related` lists one target twice
 * under a filename label. */
const EDGE_SHAPE_PAGES = {
  "wiki/concepts/alpha.md":
    '---\ntitle: Alpha\nrelated:\n  - "[beta.md](beta.md)"\n  - "[beta.md](beta.md)"\n---\nbody\n',
  "wiki/concepts/beta.md": "---\ntitle: Beta Wad\n---\nbody\n",
};

test("check edge-shape --json: rows carry a severity tier", async () => {
  const root = await buildFragmentedVault(EDGE_SHAPE_PAGES);
  const { status, stdout, stderr } = await runEnv(
    ["check", "edge-shape", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const duplicate = rows.find((r) => /lists .* 2 times/.test(r.detail));
  assert.ok(duplicate, `no duplicate row in ${stdout}`);
  assert.equal(duplicate.severity, "HIGH");
  const label = rows.find((r) => /filename/.test(r.detail));
  assert.ok(label, `no filename-label row in ${stdout}`);
  assert.equal(label.severity, "HIGH");
});

test("check --all --json: only edge-shape's rows carry severity", async () => {
  const root = await buildFragmentedVault(EDGE_SHAPE_PAGES);
  const { status, stdout, stderr } = await runEnv(
    ["check", "--all", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const shape = rows.filter((r) => r.check === "edge-shape");
  assert.ok(shape.length > 0, `no edge-shape row in ${stdout}`);
  for (const row of shape) assert.ok(row.severity, JSON.stringify(row));
  const others = rows.filter((r) => r.check !== "edge-shape");
  assert.ok(others.length > 0, `no other check's row in ${stdout}`);
  for (const row of others)
    assert.ok(!("severity" in row), JSON.stringify(row));
});

test("check self-referential-edge: a self-edge on disk is reported", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-selfedge-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "foo.md"),
    '---\ntitle: Foo\nsummary: s\nsource_date: 2026-01-01\nvolatility: stable\nrelated:\n  - "[Foo](../concepts/./foo.md)"\n---\nbody\n',
  );

  const { status, stdout, stderr } = await runEnv(
    ["check", "self-referential-edge"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    stdout.trim(),
    "wiki/concepts/foo.md: related points at wiki/concepts/foo.md itself",
  );
});

/** Two stubs, the second citing the first through `source:`. */
const STUB_CHAIN_PAGES = {
  "wiki/sources/alpha.md":
    '---\ntitle: Alpha\nraw_source: "[notes.md](../../raw/notes.md)"\n---\nbody\n',
  "wiki/sources/beta.md":
    '---\ntitle: Beta\nraw_source: "[notes.md](../../raw/notes.md)"\nsource:\n  - "[Alpha](alpha.md)"\n---\nbody\n',
};

test("check source-to-source-edge: a stub chain is reported in text and JSON", async () => {
  const root = await buildFragmentedVault(STUB_CHAIN_PAGES);
  const text = await runEnv(["check", "source-to-source-edge"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(text.status, 0, text.stderr);
  assert.equal(
    text.stdout.trim(),
    "wiki/sources/beta.md: source points at wiki/sources/alpha.md, another source page — a stub citing a stub inverts the chain of evidence",
  );

  const json = await runEnv(["check", "source-to-source-edge", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(json.status, 0, json.stderr);
  const rows = json.stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pageRef, "wiki/sources/beta.md");
  assert.ok(!("severity" in rows[0]), JSON.stringify(rows[0]));
});

test("check --all: the stub chain is tagged with its slug", async () => {
  const root = await buildFragmentedVault(STUB_CHAIN_PAGES);
  const { status, stdout, stderr } = await runEnv(
    ["check", "--all", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  const row = rows.find((r) => r.check === "source-to-source-edge");
  assert.ok(row, `no source-to-source-edge row in ${stdout}`);
  assert.equal(row.pageRef, "wiki/sources/beta.md");
});

test("check --all: a source page's self-edge is one row, from self-referential-edge", async () => {
  const root = await buildFragmentedVault({
    "wiki/sources/alpha.md":
      '---\ntitle: Alpha\nraw_source: "[notes.md](../../raw/notes.md)"\nsource:\n  - "[Alpha](alpha.md)"\n---\nbody\n',
  });
  const { status, stdout, stderr } = await runEnv(
    ["check", "--all", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const flagged = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((r) => r.pageRef === "wiki/sources/alpha.md");
  assert.deepEqual(
    flagged.filter((r) => r.check === "source-to-source-edge"),
    [],
    "a self-edge belongs to self-referential-edge alone",
  );
  assert.equal(
    flagged.filter((r) => r.check === "self-referential-edge").length,
    1,
  );
});

test("check --all: the text form prefixes each finding with its check", async () => {
  const root = await buildFragmentedVault();
  const { status, stdout, stderr } = await runEnv(["check", "--all"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.match(
    stdout,
    /^concept-fragmentation: wiki\/concepts\/cache-invalidation\.md: .+$/m,
  );
});

test("check --min-similarity: rejects a value outside [0, 1]", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(
    ["check", "concept-fragmentation", "--min-similarity", "1.5"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /min-similarity/);
});

test("fix: prints each changed page ref, one per line", async () => {
  const root = buildQuotelessVault();
  const { status, stdout, stderr } = await runEnv(
    ["fix", "frontmatter-link-format"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "wiki/concepts/a.md\n");
  assert.match(
    fs.readFileSync(path.join(root, "wiki/concepts/a.md"), "utf8"),
    /- "\[B\]\(b\.md\)"/,
  );
});

test("fix missing-cross-references: leaves a heading mention alone unless --include-headings", async () => {
  const root = buildLintableVault();
  const a = path.join(root, "wiki/concepts/a.md");
  fs.writeFileSync(a, "---\ntitle: A\nsummary: s\n---\n\n## About B\n");

  const bare = await runEnv(["fix", "missing-cross-references"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout, "");
  assert.equal(
    fs.readFileSync(a, "utf8"),
    "---\ntitle: A\nsummary: s\n---\n\n## About B\n",
  );

  const opted = await runEnv(
    ["fix", "missing-cross-references", "--include-headings"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(opted.status, 0, opted.stderr);
  assert.equal(opted.stdout, "wiki/concepts/a.md\n");
  assert.match(fs.readFileSync(a, "utf8"), /^## About \[B\]\(b\.md\)$/m);
});

test("fix: --include-headings on a fix that ignores it errors rather than no-oping", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(
    ["fix", "split-links", "--include-headings"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /--include-headings applies only to/);
});

test("fix duplicate-frontmatter: collapses the redundant block", async () => {
  const root = buildLintableVault();
  const block = "---\ntitle: A\nsummary: s\n---\n";
  fs.writeFileSync(path.join(root, "wiki/concepts/a.md"), block + block + "\n");
  const { status, stdout, stderr } = await runEnv(
    ["fix", "duplicate-frontmatter"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "wiki/concepts/a.md\n");
  assert.equal(
    fs.readFileSync(path.join(root, "wiki/concepts/a.md"), "utf8"),
    block + "\n",
  );
});

test("fix: an unknown name errors non-zero, naming the known ones", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(["fix", "nope"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown fix "nope"/);
});

test("fix edge-shape: edge-shape is report only, so the fix registry refuses it", async () => {
  const root = buildLintableVault();
  const { status, stderr } = await runEnv(["fix", "edge-shape"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /unknown fix "edge-shape"/);
});

test("watch --dequeue: removes one queue entry and exits", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-watch-"));
  const wk = path.join(root, ".wiki-knowledge");
  fs.mkdirSync(wk, { recursive: true });
  fs.writeFileSync(path.join(wk, "watch-queue.jsonl"), "raw/a.md\nraw/b.md\n");
  fs.writeFileSync(path.join(root, ".wiki-root"), "");

  const { status, stderr } = await runEnv(["watch", "--dequeue", "raw/a.md"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const remaining = fs
    .readFileSync(path.join(wk, "watch-queue.jsonl"), "utf8")
    .trim()
    .split("\n");
  assert.deepEqual(remaining, ["raw/b.md"]);
});

test("watch --dequeue: finds the vault through $VAULT, not the working directory", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-watch-"));
  const wk = path.join(root, ".wiki-knowledge");
  fs.mkdirSync(wk, { recursive: true });
  fs.writeFileSync(path.join(wk, "watch-queue.jsonl"), "raw/a.md\nraw/b.md\n");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));

  const { status, stderr } = await runEnv(["watch", "--dequeue", "raw/a.md"], {
    cwd: elsewhere,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(path.join(wk, "watch-queue.jsonl"), "utf8"),
    "raw/b.md\n",
  );
});

test("watch --dequeue: falls back to $WIKI_ROOT when $VAULT is empty", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-watch-"));
  const wk = path.join(root, ".wiki-knowledge");
  fs.mkdirSync(wk, { recursive: true });
  fs.writeFileSync(path.join(wk, "watch-queue.jsonl"), "raw/a.md\nraw/b.md\n");
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-away-"));

  const { status, stderr } = await runEnv(["watch", "--dequeue", "raw/a.md"], {
    cwd: elsewhere,
    env: { VAULT: "", WIKI_ROOT: root },
  });
  assert.equal(status, 0, stderr);
  assert.equal(
    fs.readFileSync(path.join(wk, "watch-queue.jsonl"), "utf8"),
    "raw/b.md\n",
  );
});

test("watch: without --dequeue requires a lock and errors when held", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-watch-"));
  const wk = path.join(root, ".wiki-knowledge");
  fs.mkdirSync(wk, { recursive: true });
  fs.mkdirSync(path.join(root, "raw"), { recursive: true });
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  // A live lock (this pid is alive) makes a second watcher refuse to start.
  fs.writeFileSync(
    path.join(wk, "watch.lock"),
    JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
  );

  const { status, stderr } = await runEnv(["watch", "--poll-interval", "1"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.ok(
    stderr.includes(WatchLockedMarker),
    `the refusal must begin with the declared marker "${WatchLockedMarker}"`,
  );
});

// ---------------------------------------------------------------------------
// discover — needs a committed vault (search is a view of committed history)
// ---------------------------------------------------------------------------

/** Write a page under a vault's wiki/, then init+commit the whole vault. */
async function buildCommittedVault(): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-disc-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  await git.init({ fs, dir: root });

  const write = (rel: string, content: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write(
    "wiki/concepts/connection-pooling.md",
    "---\ntitle: Connection Pooling in Postgres\nsummary: Reuse connections instead of opening a new one per request.\ntags:\n  - database\nvolatility: stable\n---\n\nConnection pooling reduces per-request handshake overhead by reusing a fixed set of open connections across callers.\n",
  );
  write(
    "wiki/concepts/sourdough-starter.md",
    "---\ntitle: Feeding a Sourdough Starter\nsummary: Daily flour-and-water feeding keeps a starter active.\ntags:\n  - baking\nvolatility: stable\n---\n\nA sourdough starter needs equal parts flour and water once a day, kept warm, to stay active enough to leaven bread.\n",
  );

  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "fixtures",
    author: { name: "test", email: "t@e.com", timestamp: 1, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 1,
      timezoneOffset: 0,
    },
  });
  return root;
}

/** Commit one page whose frontmatter is not valid YAML on top of `root`'s HEAD. */
async function commitUnparsablePage(root: string): Promise<void> {
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "broken.md"),
    "---\ntitle: [unclosed\n---\n\nBody text.\n",
  );
  const identity = {
    name: "test",
    email: "t@e.com",
    timestamp: 2,
    timezoneOffset: 0,
  };
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "add an unparsable page",
    author: identity,
    committer: identity,
  });
}

/** The committed fixture vault plus one committed page whose frontmatter is
 * not valid YAML. */
async function buildVaultWithUnparsablePage(): Promise<string> {
  const root = await buildCommittedVault();
  await commitUnparsablePage(root);
  return root;
}

/** The `skipped` line that page must draw — one spelling, so `search`'s
 * contract and `discover`'s cannot drift apart. */
const skippedBrokenPageRE =
  /skipped wiki\/concepts\/broken\.md: frontmatter is not valid YAML/;

test("discover: single-page mode finds the overlapping page and emits one candidate per line", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--title",
      "Connection Pooling in Postgres",
      "--related-threshold",
      "0.000001",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const lines = stdout.trim().split("\n");
  assert.ok(lines.length > 0);
  const first = JSON.parse(lines[0]);
  assert.equal(first.page_ref, "wiki/concepts/connection-pooling.md");
});

test("discover single-page mode: --exclude drops the named candidate", async () => {
  const root = await buildCommittedVault();
  const args = [
    "discover",
    "--title",
    "Connection Pooling in Postgres",
    "--related-threshold",
    "0.000001",
  ];
  const baseline = await runEnv(args, { cwd: root, env: { VAULT: root } });
  assert.equal(baseline.status, 0, baseline.stderr);
  const top = JSON.parse(baseline.stdout.trim().split("\n")[0]).page_ref;

  const { status, stdout, stderr } = await runEnv(
    [...args, "--exclude", top, "--exclude", "wiki/concepts/never-matches.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.ok(!stdout.includes(top), stdout);
});

test("discover: --exclude applies to single-page mode only, refused elsewhere", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--exclude",
      "wiki/concepts/sourdough-starter.md",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 2, stderr);
  assert.equal(stdout, "");
  assert.ok(stderr.includes("--exclude"), stderr);
});

test("discover: --plan emits the pages and vocabulary payload", async () => {
  const root = await buildCommittedVault();
  const planPath = path.join(root, "draft.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Draft",
      pages: [
        {
          op: "create",
          title: "Connection Pooling in Postgres",
          kind: "concept",
          frontmatter: { summary: "" },
          body: "",
        },
      ],
    }),
  );
  const { status, stdout, stderr } = await runEnv(
    ["discover", "--plan", planPath],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.ok(Array.isArray(payload.pages));
  assert.ok(Array.isArray(payload.vocabulary));
  assert.equal(payload.pages.length, 1);
  assert.equal(payload.pages[0].title, "Connection Pooling in Postgres");
});

test("discover: --plan - reads the draft from stdin", async () => {
  const root = await buildCommittedVault();
  const draft = JSON.stringify({
    title: "Draft",
    pages: [
      {
        op: "create",
        title: "Feeding a Sourdough Starter",
        kind: "concept",
        frontmatter: { summary: "" },
        body: "",
      },
    ],
  });
  const result = spawnSync(
    process.execPath,
    [...cliRuntime, "discover", "--plan", "-"],
    {
      encoding: "utf8",
      input: draft,
      cwd: root,
      env: { ...process.env, VAULT: root },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.ok(Array.isArray(payload.pages));
  assert.equal(payload.pages.length, 1);
});

test("discover: --plan --tags-containing folds the matches into the one document", async () => {
  const root = await buildCommittedVault();
  const planPath = path.join(root, "draft.json");
  fs.writeFileSync(planPath, JSON.stringify({ title: "Draft", pages: [] }));
  const { status, stdout, stderr } = await runEnv(
    ["discover", "--plan", planPath, "--tags-containing", "data"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  // One JSON document: the matches ride inside it as a named field.
  const payload = JSON.parse(stdout);
  assert.deepEqual(payload.tag_matches, ["database"]);
  assert.equal(payload.vocabulary, undefined);
});

test("discover: --plan --tag-count reports each asked-for tag's count in the one document", async () => {
  const root = await buildCommittedVault();
  const planPath = path.join(root, "draft.json");
  fs.writeFileSync(planPath, JSON.stringify({ title: "Draft", pages: [] }));
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--plan",
      planPath,
      "--tags-containing",
      "data",
      "--tag-count",
      "database,never-minted",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.deepEqual(payload.tag_counts, [
    { tag: "database", count: 1 },
    // 0 is the signal that minting the tag is safe.
    { tag: "never-minted", count: 0 },
  ]);
});

// ---------------------------------------------------------------------------
// discover --ref — nominating pages to link to an existing page
// ---------------------------------------------------------------------------

/** A committed vault with a page that overlaps another, plus a superseded pair,
 * so `--ref` has a real non-self candidate to nominate. */
async function buildNominationVault(): Promise<string> {
  const root = await buildCommittedVault();
  const write = (rel: string, content: string) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };
  write(
    "wiki/concepts/connection-limits.md",
    "---\ntitle: Database Connection Limits\nsummary: Every connection costs memory on both ends.\ntags:\n  - database\nvolatility: stable\n---\n\nAn idle database connection still holds a server backend, so a high connection ceiling trades memory for concurrency.\n",
  );
  write(
    "wiki/concepts/legacy-pooling.md",
    "---\ntitle: Legacy Connection Pooling\nsummary: The superseded take on pooling.\ntags:\n  - database\nvolatility: stable\n---\n\nLegacy connection pooling opened one connection per caller.\n",
  );
  // Supersession is an edge on the *newer* page, and the index derives the older
  // page's `superseded_by` from it — a hand-written `superseded_by:` is not a
  // page field and reaches nothing.
  write(
    "wiki/concepts/current-pooling.md",
    '---\ntitle: Current Connection Pooling\nsummary: The current take on pooling.\ntags:\n  - database\nvolatility: stable\nsupersedes:\n  - "[Legacy Connection Pooling](legacy-pooling.md)"\n---\n\nCurrent connection pooling hands connections out from one shared pool.\n',
  );
  await git.add({ fs, dir: root, filepath: "." });
  await git.commit({
    fs,
    dir: root,
    message: "nomination fixtures",
    author: { name: "test", email: "t@e.com", timestamp: 2, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 2,
      timezoneOffset: 0,
    },
  });
  return root;
}

test("discover --ref emits non-self candidates and no hint key", async () => {
  const root = await buildNominationVault();
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "0",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
  assert.ok(rows.length > 0, "expected at least one nominated page");
  for (const row of rows) {
    assert.equal(
      "hint" in row,
      false,
      `hint leaked into ${JSON.stringify(row)}`,
    );
    assert.notEqual(row.page_ref, "wiki/concepts/connection-pooling.md");
    for (const key of [
      "page_ref",
      "title",
      "score",
      "summary",
      "tags",
      "volatility",
      "superseded_by",
    ]) {
      assert.ok(key in row, `missing ${key}`);
    }
  }
  assert.ok(
    rows.some((r) => r.page_ref === "wiki/concepts/connection-limits.md"),
  );
});

test("discover --ref excludes a superseded page", async () => {
  const root = await buildNominationVault();
  // Proof the fixture's supersession landed: an unfiltered search still finds
  // the page, which it would not if the `supersedes` edge reached nothing.
  const all = await runEnv(
    ["search", "legacy pooling connection", "--include-superseded", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(all.status, 0, all.stderr);
  assert.ok(
    all.stdout.includes("wiki/concepts/legacy-pooling.md"),
    "fixture is not superseded, so the exclusion assertion below is vacuous",
  );

  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "0",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const refs = stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l).page_ref);
  assert.ok(!refs.includes("wiki/concepts/legacy-pooling.md"));
});

test("discover --ref rejects a page that is not committed at HEAD", async () => {
  const root = await buildNominationVault();
  const { status, stderr } = await runEnv(
    ["discover", "--ref", "wiki/concepts/never-committed.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /HEAD/);
  assert.match(stderr, /never-committed\.md/);
});

test("discover --ref caps the nomination by --limit", async () => {
  const root = await buildNominationVault();
  // A first, uncapped run establishes how many pages the vault nominates.
  const uncapped = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "0",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(uncapped.status, 0, uncapped.stderr);
  const all = uncapped.stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "");
  assert.ok(all.length >= 2, `expected >= 2 nominations, got ${all.length}`);

  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "1",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const lines = stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "");
  assert.equal(lines.length, 1);
});

test("discover rejects --plan with --ref", async () => {
  const root = await buildNominationVault();
  const planPath = path.join(root, "draft.json");
  fs.writeFileSync(planPath, JSON.stringify({ title: "Draft", pages: [] }));
  const { status, stderr } = await runEnv(
    [
      "discover",
      "--plan",
      planPath,
      "--ref",
      "wiki/concepts/connection-pooling.md",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /--plan and --ref/);
});

test("discover --ref nomination is ungated: a weak overlap is still returned", async () => {
  const root = await buildNominationVault();
  // A high --related-threshold would drop every hit in the gated single-page
  // mode; --ref must ignore it entirely.
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "0",
      "--related-threshold",
      "1000000",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.ok(stdout.trim().length > 0, "ungated mode returned nothing");
});

test("discover --ref: writing the proposed edge clears the orphan", async () => {
  const root = await buildNominationVault();
  // connection-limits starts with no inbound link.
  const before = await runEnv(["check", "orphans", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(before.status, 0, before.stderr);
  const orphanRows = before.stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
  assert.ok(
    orphanRows.some((r) => r.pageRef === "wiki/concepts/connection-limits.md"),
    `expected the orphan in ${before.stdout}`,
  );

  // The edge goes on the candidate and points at the orphan; an edge on the
  // orphan would be an outbound link and clear nothing.
  const pagePath = path.join(root, "wiki/concepts/connection-pooling.md");
  const merge = await runEnv(
    [
      "page",
      "merge",
      pagePath,
      "related",
      '["wiki/concepts/connection-limits.md"]',
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(merge.status, 0, merge.stderr);
  await git.add({
    fs,
    dir: root,
    filepath: "wiki/concepts/connection-pooling.md",
  });
  await git.commit({
    fs,
    dir: root,
    message: "chore: link the orphan",
    author: { name: "test", email: "t@e.com", timestamp: 3, timezoneOffset: 0 },
    committer: {
      name: "test",
      email: "t@e.com",
      timestamp: 3,
      timezoneOffset: 0,
    },
  });

  const after = await runEnv(["check", "orphans", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(after.status, 0, after.stderr);
  const afterRows = after.stdout
    .trim()
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
  assert.ok(
    !afterRows.some((r) => r.pageRef === "wiki/concepts/connection-limits.md"),
    `orphan still reported: ${after.stdout}`,
  );
});

// ---------------------------------------------------------------------------
// discover — naming the pages the index cannot hold (the dedup gate's blind spot)
// ---------------------------------------------------------------------------

/** Write a draft plan creating one page per title and return its path. */
function writeDraftPlan(root: string, titles: string[]): string {
  const planPath = path.join(root, "draft.json");
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      title: "Draft",
      pages: titles.map((title) => ({
        op: "create",
        title,
        kind: "concept",
        frontmatter: {},
        body: "",
      })),
    }),
  );
  return planPath;
}

test("discover --plan: names a page the index cannot hold on stderr, stdout unchanged", async () => {
  const root = await buildVaultWithUnparsablePage();
  const planPath = writeDraftPlan(root, ["Connection Pooling in Postgres"]);
  const { status, stdout, stderr } = await runEnv(
    ["discover", "--plan", planPath],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  // The one-document stdout contract is untouched: still exactly one compact
  // JSON document, and no new field in it.
  const payload = JSON.parse(stdout);
  assert.equal(stdout, JSON.stringify(payload) + "\n");
  assert.deepEqual(Object.keys(payload).sort(), ["pages", "vocabulary"]);
});

test("discover single-page mode: names a page the index cannot hold on stderr", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--title",
      "Connection Pooling in Postgres",
      "--related-threshold",
      "0.000001",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  // JSON Lines, one complete object per line — no diagnostic leaked into stdout.
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows[0].page_ref, "wiki/concepts/connection-pooling.md");
});

test("discover --ref: names a page the index cannot hold on stderr", async () => {
  const root = await buildNominationVault();
  await commitUnparsablePage(root);
  const { status, stdout, stderr } = await runEnv(
    [
      "discover",
      "--ref",
      "wiki/concepts/connection-pooling.md",
      "--limit",
      "0",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  // A real nomination beside the diagnostic: the rows are still JSON Lines, and
  // the diagnostic took nothing from them.
  const rows = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.ok(
    rows.some((r) => r.page_ref === "wiki/concepts/connection-limits.md"),
    `expected a nomination in ${stdout}`,
  );
});

test("discover --plan: names a page a later commit made unindexable", async () => {
  const root = await buildCommittedVault();
  const planPath = writeDraftPlan(root, ["Connection Pooling in Postgres"]);

  // Builds the index at this HEAD; a clean vault says nothing.
  const first = await runEnv(["discover", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /skipped/);

  await commitUnparsablePage(root);

  // The delta this run walks is what drops the page; nothing re-walks disk.
  const second = await runEnv(["discover", "--plan", planPath], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, skippedBrokenPageRE);
});

test("discover single-page mode: names a page a later commit made unindexable", async () => {
  const root = await buildCommittedVault();
  const args = [
    "discover",
    "--title",
    "Connection Pooling in Postgres",
    "--related-threshold",
    "0.000001",
  ];

  const first = await runEnv(args, { cwd: root, env: { VAULT: root } });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /skipped/);

  await commitUnparsablePage(root);

  const second = await runEnv(args, { cwd: root, env: { VAULT: root } });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, skippedBrokenPageRE);
  assert.ok(second.stdout.trim().length > 0, "the rows were lost with it");
});

test("discover: a clean vault says nothing on stderr from any mode", async () => {
  const root = await buildCommittedVault();
  const planPath = writeDraftPlan(root, ["Connection Pooling in Postgres"]);
  const modes = [
    ["discover", "--plan", planPath],
    ["discover", "--title", "Connection Pooling in Postgres"],
    ["discover", "--ref", "wiki/concepts/connection-pooling.md"],
  ];
  for (const args of modes) {
    const { status, stderr } = await runEnv(args, {
      cwd: root,
      env: { VAULT: root },
    });
    assert.equal(status, 0, `${args.join(" ")}: ${stderr}`);
    assert.equal(stderr, "", `${args.join(" ")} printed ${stderr}`);
  }
});

test("discover: reports the pass the index itself ran, not the plan's query count", async () => {
  // A fresh index walks HEAD at Index.open, so a plan with no pages — which
  // runs no query of its own — still has that pass's drops to name, exactly as
  // `search ''` does on the same vault state.
  const root = await buildVaultWithUnparsablePage();
  const planPath = writeDraftPlan(root, []);
  const { status, stdout, stderr } = await runEnv(
    ["discover", "--plan", planPath],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  assert.deepEqual(JSON.parse(stdout).pages, []);
});

// ---------------------------------------------------------------------------
// check / fix — the index-opening paths the opener roster fences
// ---------------------------------------------------------------------------

test("check concept-fragmentation: names a page the index cannot hold on stderr", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    ["check", "concept-fragmentation", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  assert.equal(
    stdout,
    "",
    "the skipped-page diagnostic belongs on stderr, not in the JSON Lines",
  );
});

test("check consolidation-exclusions: names a page the index cannot hold on stderr", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    ["check", "consolidation-exclusions", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  assert.equal(
    stdout,
    "",
    "the skipped-page diagnostic belongs on stderr, not in the JSON Lines",
  );
});

test("fix consolidation-exclusions: names a page the index cannot hold when a registry exists", async () => {
  const root = await buildVaultWithUnparsablePage();
  // The fix opens an index only when a registry file exists.
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "CONSOLIDATION_EXCLUSIONS.yaml"),
    "exclusions: []\n",
  );
  const { status, stdout, stderr } = await runEnv(
    ["fix", "consolidation-exclusions"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  assert.equal(stdout, "", "a no-op fix writes no changed ref");
});

test("search --status: reports an unparsable page in band, never on stderr", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    ["search", "--status", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stderr, "", "search --status reports skips in its own document");
  const payload = JSON.parse(stdout);
  assert.deepEqual(
    payload.unindexed_pages.map((p: { page_ref: string }) => p.page_ref),
    ["wiki/concepts/broken.md"],
  );
});

// ---------------------------------------------------------------------------
// search — JSON Lines for hits, one document for the index's own state
// ---------------------------------------------------------------------------

test("search --limit: refuses a value that is not a positive integer, naming it", async () => {
  // 1e21, 0x10 and " 5" all satisfy Number(), and 1e21 then fails the index's
  // integer binding rather than this flag.
  for (const value of ["abc", "0", "-1", "2.5", "1e21", "0x10", " 5"]) {
    const { status, stdout, stderr } = await run([
      "search",
      "x",
      "--limit",
      value,
    ]);
    assert.equal(status, 2, stderr);
    assert.equal(stdout, "");
    assert.ok(stderr.includes(`"${value}"`), stderr);
  }
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    ["search", "connection", "--limit", "5", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
});

test("search --date-field: names its own flag in the refusal", async () => {
  const { status, stderr } = await run([
    "search",
    "x",
    "--date-field",
    "bogus",
  ]);
  assert.equal(status, 2, stderr);
  assert.ok(stderr.includes("--date-field"), stderr);
  assert.ok(stderr.includes('"bogus"'), stderr);
});

test("search --volatility: refuses an unknown value, naming it and the vocabulary", async () => {
  for (const value of ["bogus", "stable,bogus"]) {
    const { status, stdout, stderr } = await run([
      "search",
      "x",
      "--volatility",
      value,
    ]);
    assert.equal(status, 2, stderr);
    assert.equal(stdout, "");
    assert.ok(stderr.includes('"bogus"'), stderr);
    for (const known of ["stable", "evolving", "volatile"]) {
      assert.ok(stderr.includes(known), stderr);
    }
  }
});

test("search --kind: refuses an unknown kind, naming it and the accepted set", async () => {
  const root = makeVault({
    "wiki/concepts/.keep": "",
    "wiki/research/KIND.md": "---\nkind: research\n---\n",
  });
  for (const value of ["bogus", "concept,bogus"]) {
    const { status, stdout, stderr } = await runEnv(
      ["search", "x", "--kind", value],
      { cwd: root, env: { VAULT: root } },
    );
    assert.equal(status, 2, stderr);
    assert.equal(stdout, "");
    assert.ok(stderr.includes('"bogus"'), stderr);
    for (const known of [
      "concept",
      "entity",
      "source",
      "synthesis",
      "research",
    ]) {
      assert.ok(stderr.includes(known), stderr);
    }
  }
});

test("search --since/--until: refuses a value that is not a calendar date, naming it", async () => {
  for (const flag of ["--since", "--until"]) {
    // The index columns hold canonical YYYY-MM-DD, so a timestamp or a loose
    // spelling would compare as text and silently drop rows.
    for (const value of [
      "bogus",
      "2024-13-45",
      "2024-1-1",
      "2026-01-01T00:00:00Z",
    ]) {
      const { status, stdout, stderr } = await run([
        "search",
        "x",
        flag,
        value,
      ]);
      assert.equal(status, 2, stderr);
      assert.equal(stdout, "");
      assert.ok(stderr.includes(flag), stderr);
      assert.ok(stderr.includes(`"${value}"`), stderr);
    }
  }
  // A real date still reaches the index — no hits is silence, not a refusal.
  const root = await buildCommittedVault();
  for (const flag of ["--since", "--until"]) {
    const { status, stderr } = await runEnv(
      ["search", "connection", flag, "2026-07-20", "--json"],
      { cwd: root, env: { VAULT: root } },
    );
    assert.equal(status, 0, stderr);
  }
});

test("search --json: one hit object per line", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["search", "connection pooling", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const rows = stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(rows[0].page_ref, "wiki/concepts/connection-pooling.md");
  // The row's keys are the contract.
  for (const key of [
    "page_ref",
    "score",
    "title",
    "summary",
    "tags",
    "kind",
    "source_date",
    "git_date",
    "volatility",
    "superseded_by",
    "snippet",
  ]) {
    assert.ok(key in rows[0], `row is missing ${key}`);
  }
});

test("search --json: no hits is silence, not []", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["search", "zzzznothingmatchesthis", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(stdout, "");
});

test("search --exclude: drops the named ref, keeping the rest's order and scores", async () => {
  const root = await buildCommittedVault();
  const parse = (stdout: string) =>
    stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  const baseline = await runEnv(["search", "a", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(baseline.status, 0, baseline.stderr);
  const all = parse(baseline.stdout);
  assert.ok(all.length >= 2, `fixture must yield two hits, got ${all.length}`);
  const dropped = all[0].page_ref;

  const filtered = await runEnv(
    ["search", "a", "--exclude", dropped, "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(filtered.status, 0, filtered.stderr);
  const kept = parse(filtered.stdout);
  const expected = all.filter((r) => r.page_ref !== dropped);
  assert.deepEqual(
    kept.map((r) => r.page_ref),
    expected.map((r) => r.page_ref),
  );
  assert.deepEqual(
    kept.map((r) => r.score),
    expected.map((r) => r.score),
  );
});

test("search --exclude: repeatable, and --limit still counts returned rows", async () => {
  const root = await buildCommittedVault();
  const baseline = await runEnv(["search", "a", "--json"], {
    cwd: root,
    env: { VAULT: root },
  });
  const refs = baseline.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l).page_ref);
  assert.ok(refs.length >= 2);

  // Every matching ref excluded leaves silence, not a partial table.
  const all = await runEnv(
    ["search", "a", ...refs.flatMap((ref) => ["--exclude", ref]), "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout, "");

  // Excluding the top hit still fills the limit from the rows behind it.
  const limited = await runEnv(
    ["search", "a", "--exclude", refs[0], "--limit", "1", "--json"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(limited.status, 0, limited.stderr);
  const rows = limited.stdout.trim().split("\n").filter(Boolean);
  assert.equal(rows.length, 1);
  assert.notEqual(JSON.parse(rows[0]).page_ref, refs[0]);
});

test("search --reindex --json: one compact JSON document", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["search", "--reindex", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.equal(payload.pages, 2);
  assert.equal(stdout, JSON.stringify(payload) + "\n");
});

test("search --status --json: one compact JSON document", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["search", "--status", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  for (const key of [
    "pages",
    "db_size_bytes",
    "backend",
    "schema_version",
    "git_head",
    "uncommitted_pages",
    "unindexed_pages",
  ]) {
    assert.ok(key in payload, `status is missing ${key}`);
  }
  assert.equal(stdout, JSON.stringify(payload) + "\n");
});

test("search --reindex: names a page it cannot index on stderr", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(["search", "--reindex"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  assert.match(stdout, /reindex: 2 pages/);
});

test("search --status --json: unparsable page is unindexed, not uncommitted", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    ["search", "--status", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  const payload = JSON.parse(stdout);
  assert.deepEqual(
    payload.unindexed_pages.map((p: { page_ref: string }) => p.page_ref),
    ["wiki/concepts/broken.md"],
  );
  assert.match(payload.unindexed_pages[0].reason, /not valid YAML/);
  assert.equal(payload.uncommitted_pages, 0);
});

test("search --status: names the unindexed page and its reason", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(["search", "--status"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /unindexed_pages: 1 page\(s\) the index cannot hold:/);
  assert.match(
    stdout,
    /wiki\/concepts\/broken\.md: frontmatter is not valid YAML/,
  );
  assert.match(stdout, /uncommitted_pages: 0/);
});

test("search: names a page the index cannot hold on stderr, stdout unchanged", async () => {
  const root = await buildVaultWithUnparsablePage();
  const { status, stdout, stderr } = await runEnv(
    ["search", "pooling", "--json"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);
  assert.match(stderr, skippedBrokenPageRE);
  // The JSON-Lines stdout contract: every line is one complete document.
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows[0].page_ref, "wiki/concepts/connection-pooling.md");
});

test("search: names a page a later commit made unindexable", async () => {
  const root = await buildCommittedVault();

  // Builds the index at this HEAD; a clean vault says nothing.
  const first = await runEnv(["search", "pooling"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(first.status, 0, first.stderr);
  assert.doesNotMatch(first.stderr, /skipped/);

  await commitUnparsablePage(root);

  // The delta this search walks is what drops the page; nothing re-walks disk.
  const second = await runEnv(["search", "pooling"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, skippedBrokenPageRE);
  assert.match(second.stdout, /wiki\/concepts\/connection-pooling\.md/);
});

test("vault kinds: canonical-only vault returns four entries", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.mkdirSync(path.join(root, "wiki", "entities"), { recursive: true });
  fs.mkdirSync(path.join(root, "wiki", "sources"), { recursive: true });
  fs.mkdirSync(path.join(root, "wiki", "synthesis"), { recursive: true });
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    folder: string;
    canonical: boolean;
    consolidatable: boolean;
    definition: null;
  }[];
  assert.equal(kinds.length, 4);
  for (const entry of kinds) {
    assert.equal(entry.canonical, true);
    assert.equal(entry.definition, null);
  }
  const kindNames = kinds.map((e) => e.kind);
  assert.ok(kindNames.includes("concept"));
  assert.ok(kindNames.includes("entity"));
  assert.ok(kindNames.includes("source"));
  assert.ok(kindNames.includes("synthesis"));
  // Concept is in scope by default; its floor kinds and synthesis are not.
  const byKind = new Map(kinds.map((e) => [e.kind, e.consolidatable]));
  assert.equal(byKind.get("concept"), true);
  assert.equal(byKind.get("entity"), false);
  assert.equal(byKind.get("source"), false);
  assert.equal(byKind.get("synthesis"), false);
});

test("vault kinds: synthesis reports consolidatable when its KIND.md opts in", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "synthesis"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "synthesis", "KIND.md"),
    "---\nconsolidatable: true\n---\n",
  );
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    consolidatable: boolean;
  }[];
  assert.equal(kinds.find((e) => e.kind === "synthesis")!.consolidatable, true);
});

test("vault kinds: custom folder without KIND.md has definition null", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "decisions"), { recursive: true });
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    folder: string;
    canonical: boolean;
    consolidatable: boolean;
    definition: unknown;
  }[];
  const custom = kinds.filter((e) => !e.canonical);
  assert.equal(custom.length, 1);
  assert.equal(custom[0].kind, "decision");
  assert.equal(custom[0].folder, "decisions");
  assert.equal(custom[0].definition, null);
  assert.equal(custom[0].consolidatable, false);
});

test("vault kinds: custom folder with KIND.md reports declared kind and summary", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "people"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "people", "KIND.md"),
    "---\nkind: person\nsummary: A human individual.\n---\nOptional body.\n",
  );
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    folder: string;
    canonical: boolean;
    consolidatable: boolean;
    definition: { kind: string | null; summary: string } | null;
  }[];
  const custom = kinds.filter((e) => !e.canonical);
  assert.equal(custom.length, 1);
  assert.equal(custom[0].kind, "person");
  assert.equal(custom[0].folder, "people");
  assert.equal(custom[0].canonical, false);
  assert.equal(custom[0].consolidatable, false);
  assert.deepEqual(custom[0].definition, {
    kind: "person",
    summary: "A human individual.",
  });
});

test("vault kinds: a custom kind declaring consolidatable reports it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "research"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "research", "KIND.md"),
    "---\nkind: research\nsummary: Long-form research.\nconsolidatable: true\n---\n",
  );
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    consolidatable: boolean;
  }[];
  assert.equal(kinds.find((e) => e.kind === "research")!.consolidatable, true);
});

test("vault kinds: respects VAULT env var", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "concepts"), { recursive: true });
  fs.mkdirSync(path.join(other, "wiki", "people"), { recursive: true });
  fs.writeFileSync(
    path.join(other, "wiki", "people", "KIND.md"),
    "---\nkind: person\nsummary: A human individual.\n---\n",
  );
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    cwd: root,
    env: { VAULT: other },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as {
    kind: string;
    canonical: boolean;
  }[];
  const custom = kinds.filter((e) => !e.canonical);
  assert.equal(custom.length, 1);
  assert.equal(custom[0].kind, "person");
});

test("vault kinds: every entry carries exactly the fields its help declares", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-vault-"));
  fs.mkdirSync(path.join(root, "wiki", "people"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "wiki", "people", "KIND.md"),
    "---\nkind: person\nsummary: A human individual.\n---\n",
  );
  // `vault kinds` is always one JSON document — no `--json` dialect to select.
  const { status, stdout, stderr } = await runEnv(["vault", "kinds"], {
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const kinds = JSON.parse(stdout.trim()) as Array<Record<string, unknown>>;
  assert.ok(kinds.length > 0);
  for (const entry of kinds) {
    assert.deepEqual(
      Object.keys(entry).sort(),
      [...KindFields].sort(),
      `a vault kinds entry must carry exactly {${KindFields.join(", ")}}`,
    );
  }
  const definition = kinds.find((e) => e.definition !== null)!.definition as
    Record<string, unknown> | undefined;
  assert.deepEqual(
    Object.keys(definition!).sort(),
    [...KindDefinitionFields].sort(),
  );
});

test("vault kinds --help names every field the command emits", async () => {
  const { status, stdout } = await run(["vault", "kinds", "--help"]);
  assert.equal(status, 0);
  for (const field of [...KindFields, ...KindDefinitionFields]) {
    assert.ok(
      stdout.includes(field),
      `vault kinds --help must name the emitted field "${field}"`,
    );
  }
});

// ---------------------------------------------------------------------------
// export: --candidates, and the wiki title
// ---------------------------------------------------------------------------

test("export: refuses a stray positional argument, naming it", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["export", "nonsense", "--candidates"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 2, stderr);
  assert.equal(stdout, "");
  assert.ok(stderr.includes('"nonsense"'), stderr);
});

// ---------------------------------------------------------------------------
// export: --no-css
// ---------------------------------------------------------------------------

test("export --no-css --single-file: exits 2 naming both flags, writes nothing", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["export", "--no-css", "--single-file"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 2, stderr);
  assert.equal(stdout, "");
  assert.ok(stderr.includes("--no-css"), stderr);
  assert.ok(stderr.includes("--single-file"), stderr);
  assert.ok(
    !fs.existsSync(path.join(root, "wiki.html")) &&
      !fs.existsSync(path.join(root, "web")),
    "a refused combination writes no output",
  );
});

test("export --no-css: a multi-page export carrying no toolkit stylesheet", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(["export", "--no-css"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);

  assert.ok(
    !fs.existsSync(path.join(root, "web", "assets")),
    "no assets directory",
  );
  const idx = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  assert.ok(!idx.includes("<link"), "no stylesheet link on the front page");
  assert.ok(
    idx.includes('class="wiki-nav"'),
    "semantic markup stays for a host stylesheet",
  );
});

test("export --help: lists --no-css", async () => {
  const { status, stdout } = await run(["export", "--help"]);
  assert.equal(status, 0);
  assert.ok(stdout.includes("--no-css"), stdout);
});

test("export --starters: a ref after the variadic option is not a stray operand", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    [
      "export",
      "--starters",
      "wiki/concepts/connection-pooling.md=Read this first",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const idx = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  assert.ok(
    idx.includes("Read this first"),
    "the supplied starter reached the front page",
  );
});

test("export --candidates: the ranked list is one compact JSON document", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(["export", "--candidates"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);
  const candidates = JSON.parse(stdout);
  assert.deepEqual(
    candidates.map((c: { pageRef: string }) => c.pageRef),
    [
      "wiki/concepts/connection-pooling.md",
      "wiki/concepts/sourdough-starter.md",
    ],
  );
  // One document in one go: the dialect is how many documents, not the outer
  // JSON type.
  assert.equal(stdout, JSON.stringify(candidates) + "\n");
  assert.ok(!stdout.includes("\n "));
});

test("export --save-title: persists the title, writes no site", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["export", "--save-title", "Team Wiki"],
    {
      cwd: root,
      env: { VAULT: root },
    },
  );
  assert.equal(status, 0, stderr);

  const configPath = path.join(root, ".wiki-knowledge", "config.json");
  assert.equal(
    JSON.parse(fs.readFileSync(configPath, "utf8")).title,
    "Team Wiki",
    "the title should be persisted to the vault config",
  );
  assert.ok(stdout.includes("Team Wiki"), "confirmation should name the title");
  assert.ok(
    !fs.existsSync(path.join(root, "web")),
    "saving a title must not export a site",
  );
});

test("export --save-title: a blank title errors non-zero and writes nothing", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enchiridion-cli-save-"));
  fs.writeFileSync(path.join(root, ".wiki-root"), "");
  const { status, stderr } = await runEnv(["export", "--save-title", "  "], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.notEqual(status, 0);
  assert.match(stderr, /title/i);
  assert.ok(!fs.existsSync(path.join(root, ".wiki-knowledge", "config.json")));
});

test("export: a saved title persists across runs; --title overrides one run only", async () => {
  const root = await buildCommittedVault();
  const env = { cwd: root, env: { VAULT: root } };
  const navTitle = (): string => {
    const html = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
    const match = /<span class="wiki-nav-title">([^<]*)<\/span>/.exec(html);
    assert.ok(match, "the exported front page should carry a nav title");
    return match[1];
  };

  await runEnv(["export", "--save-title", "Saved Wiki"], env);
  await runEnv(["export", "--force"], env);
  assert.equal(navTitle(), "Saved Wiki", "the saved title should apply");

  await runEnv(["export", "--force", "--title", "One Off"], env);
  assert.equal(navTitle(), "One Off", "--title should win for this run");
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, ".wiki-knowledge", "config.json"),
        "utf8",
      ),
    ).title,
    "Saved Wiki",
    "--title must leave the saved default untouched",
  );

  await runEnv(["export", "--force"], env);
  assert.equal(navTitle(), "Saved Wiki", "the saved title should survive");
});

// ---------------------------------------------------------------------------
// export: single-file mode
// ---------------------------------------------------------------------------

test("export --single-file: defaults to wiki.html at the vault root", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(["export", "--single-file"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0, stderr);

  const outFile = path.join(root, "wiki.html");
  assert.ok(fs.existsSync(outFile), "the export should write wiki.html");
  assert.ok(
    !fs.existsSync(path.join(root, "web")),
    "single-file mode writes no site directory",
  );
  assert.ok(stdout.includes(outFile), "the run should report where it wrote");
});

test("export --single-file --out: names the file, and re-running replaces it", async () => {
  const root = await buildCommittedVault();
  const outFile = path.join(root, "share", "team.html");
  const env = { cwd: root, env: { VAULT: root } };

  const first = await runEnv(
    ["export", "--single-file", "--out", outFile, "--allow-dirty"],
    env,
  );
  assert.equal(first.status, 0, first.stderr);
  assert.ok(fs.existsSync(outFile), "the named file should be written");
  const before = fs.readFileSync(outFile, "utf8");

  // A second run refreshes it: no --force, no refusal for a non-empty parent.
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "new-page.md"),
    "---\ntitle: A New Page\nkind: concept\n---\n\nBody.\n",
  );
  const second = await runEnv(
    ["export", "--single-file", "--out", outFile, "--allow-dirty"],
    env,
  );
  assert.equal(second.status, 0, second.stderr);
  const after = fs.readFileSync(outFile, "utf8");
  assert.notEqual(after, before, "the file should be replaced");
  assert.ok(
    after.includes('id="wiki-concepts-new-page"'),
    "the refreshed file should carry the new page's section",
  );
});

test("export --single-file: the written file is self-contained", async () => {
  const root = await buildCommittedVault();
  const { status } = await runEnv(["export", "--single-file"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 0);

  const html = fs.readFileSync(path.join(root, "wiki.html"), "utf8");
  assert.ok(html.includes("<script>"), "the inline script should be present");
  assert.ok(
    html.includes("Sakura.css v"),
    "the framework CSS should be inlined",
  );
  assert.ok(!html.includes("<link"), "nothing should be linked");
  assert.ok(
    /href="#wiki-concepts-connection-pooling"/.test(html),
    "internal links should be fragment links",
  );
});

test("export --single-file: a directory --out is refused with a clear message", async () => {
  const root = await buildCommittedVault();
  fs.mkdirSync(path.join(root, "web"));
  const { status, stderr } = await runEnv(
    ["export", "--single-file", "--out", path.join(root, "web")],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 1, stderr);
  assert.match(stderr, /directory/i, "the message should name the problem");
  assert.ok(
    !fs.existsSync(path.join(root, "wiki.html")),
    "nothing should be written elsewhere either",
  );
});

test("export --single-file: a vault with uncommitted changes is still refused", async () => {
  const root = await buildCommittedVault();
  fs.writeFileSync(
    path.join(root, "wiki", "concepts", "sourdough-starter.md"),
    "---\ntitle: Dirty\n---\n\nEdited.\n",
  );
  const { status, stderr } = await runEnv(["export", "--single-file"], {
    cwd: root,
    env: { VAULT: root },
  });
  assert.equal(status, 1, stderr);
  assert.match(stderr, /uncommitted/i);
  assert.ok(
    !fs.existsSync(path.join(root, "wiki.html")),
    "no file should be written when the check fails",
  );
});

// ---------------------------------------------------------------------------
// export: the start page
// ---------------------------------------------------------------------------

test("export --save-start-page: persists the ref, normalised, and writes no site", async () => {
  const root = await buildCommittedVault();
  const { status, stdout, stderr } = await runEnv(
    ["export", "--save-start-page", "./wiki/concepts/connection-pooling"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, ".wiki-knowledge", "config.json"),
        "utf8",
      ),
    ).startPage,
    "wiki/concepts/connection-pooling.md",
    "the ref should be persisted in its normalised spelling",
  );
  assert.ok(
    stdout.includes("connection-pooling.md"),
    "the confirmation names it",
  );
  assert.ok(
    !fs.existsSync(path.join(root, "web")),
    "saving a start page must not export a site",
  );
});

test("export --save-start-page: refuses a ref that names no page of the vault", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    ["export", "--save-start-page", "wiki/nope/nope.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0);
  assert.match(stderr, /nope\.md/);
  assert.ok(
    !fs.existsSync(path.join(root, ".wiki-knowledge", "config.json")),
    "a refused save writes no config",
  );
});

test("export --save-start-page: a blank ref clears the saved key", async () => {
  const root = await buildCommittedVault();
  const env = { cwd: root, env: { VAULT: root } };
  await runEnv(
    ["export", "--save-start-page", "wiki/concepts/connection-pooling.md"],
    env,
  );
  const { status, stdout } = await runEnv(
    ["export", "--save-start-page", "   "],
    env,
  );
  assert.equal(status, 0);
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, ".wiki-knowledge", "config.json"),
        "utf8",
      ),
    ).startPage,
    undefined,
    "a blank ref returns the vault to having no start page",
  );
  assert.match(stdout, /[Cc]leared/, "the operator is told what happened");
});

test("export --start-page: the nominated page becomes the landing page", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    ["export", "--start-page", "wiki/concepts/connection-pooling.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  const idx = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  assert.ok(
    idx.includes("Connection Pooling in Postgres"),
    "the nominated page's own content is the front page",
  );
  assert.ok(idx.includes("Browse by Kind"), "the kind list is at its foot");
  assert.ok(
    !fs.existsSync(
      path.join(root, "web", "wiki", "concepts", "connection-pooling.html"),
    ),
    "nothing is written at the promoted page's old path",
  );
});

test("export --start-page: an unknown ref exits non-zero with no fallback site", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    ["export", "--start-page", "wiki/nope/nope.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.notEqual(status, 0, "a bad start page is fatal, not a warning");
  assert.match(stderr, /nope\.md/);
  assert.ok(
    !fs.existsSync(path.join(root, "web")),
    "no generated-front-page fallback may be written",
  );
});

test("export: a saved start page persists; --start-page overrides one run only", async () => {
  const root = await buildCommittedVault();
  const env = { cwd: root, env: { VAULT: root } };
  const configPath = path.join(root, ".wiki-knowledge", "config.json");

  await runEnv(
    ["export", "--save-start-page", "wiki/concepts/sourdough-starter.md"],
    env,
  );
  await runEnv(["export", "--force"], env);
  let idx = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  assert.ok(
    idx.includes("Feeding a Sourdough Starter"),
    "the saved ref should apply",
  );

  await runEnv(
    [
      "export",
      "--force",
      "--start-page",
      "wiki/concepts/connection-pooling.md",
    ],
    env,
  );
  idx = fs.readFileSync(path.join(root, "web", "index.html"), "utf8");
  assert.ok(
    idx.includes("Connection Pooling in Postgres"),
    "--start-page should win for this run",
  );
  assert.equal(
    JSON.parse(fs.readFileSync(configPath, "utf8")).startPage,
    "wiki/concepts/sourdough-starter.md",
    "--start-page must leave the saved ref untouched",
  );
});

test("export --candidates: --start-page is ignored by the persist-and-exit flag", async () => {
  const root = await buildCommittedVault();
  const { status, stdout } = await runEnv(
    ["export", "--candidates", "--start-page", "wiki/nope/nope.md"],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, "an ignored flag must not fail the run");
  assert.ok(Array.isArray(JSON.parse(stdout)), "the candidate list is emitted");
});

test("export --save-title: --start-page is ignored by the persist-and-exit flag", async () => {
  const root = await buildCommittedVault();
  const { status, stderr } = await runEnv(
    [
      "export",
      "--save-title",
      "Team Wiki",
      "--start-page",
      "wiki/nope/nope.md",
    ],
    { cwd: root, env: { VAULT: root } },
  );
  assert.equal(status, 0, stderr);
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(root, ".wiki-knowledge", "config.json"),
        "utf8",
      ),
    ).title,
    "Team Wiki",
    "the title saves without the start-page ref being validated",
  );
});
