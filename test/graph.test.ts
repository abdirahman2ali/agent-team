import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentResult, AgentSpec } from "../src/runner.js";
import type { Design, Review } from "../src/schemas.js";

// The real check needs a github.com remote; the rest of the guard stays real.
vi.mock("../src/guard.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/guard.js")>();
  return { ...actual, validateRepo: (root: string, name: string) => path.join(root, name) };
});

const { runGraph, graphDiagram } = await import("../src/graph.js");
const { MAX_GATE_ROUNDS, MAX_REVIEW_ROUNDS } = await import("../src/orchestrator.js");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

const design: Design = {
  approach: "a",
  filesToChange: [{ path: "a.ts", change: "edit" }],
  risks: [],
  tradeoffs: [],
  testPlan: ["run tests"],
};
const report = { declined: false, summary: "done", filesChanged: ["a.ts"], testsRun: [], notes: [] };
const approve: Review = { verdict: "approve", summary: "ok", requiredFixes: [] };
const changes = (issue: string): Review => ({
  verdict: "changes_requested",
  summary: "no",
  requiredFixes: [{ file: "a.ts", issue, fix: "fix it" }],
});

let sandbox: string;
let codeRoot: string;
let runsDir: string;

beforeAll(() => {
  sandbox = mkdtempSync(path.join(tmpdir(), "graph-"));
  codeRoot = path.join(sandbox, "code");
  runsDir = path.join(sandbox, "runs");
  const origin = path.join(sandbox, "origin.git");
  const repo = path.join(codeRoot, "demo");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  writeFileSync(path.join(repo, "README.md"), "demo readme");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
});

afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

interface Script {
  approvals?: Array<{ approved: true } | { approved: false; feedback: string }>;
  reviews?: Review[];
  /** The diff after each build, in order. A repeat means the Engineer changed nothing. */
  diffs?: string[];
}

function makeDeps(script: Script) {
  const calls: string[] = [];
  const prompts: Record<string, string[]> = {};
  const logs: string[] = [];
  let approvals = 0;
  let reviews = 0;
  let diffs = 0;
  return {
    calls,
    prompts,
    logs,
    deps: {
      runAgent: async <T>(spec: AgentSpec<T>, opts: { prompt: string }): Promise<AgentResult<T>> => {
        calls.push(spec.name);
        (prompts[spec.name] ??= []).push(opts.prompt);
        const output =
          spec.name === "architect" ? design : spec.name === "engineer" ? report : (script.reviews ?? [approve])[Math.min(reviews++, (script.reviews ?? [approve]).length - 1)];
        return { output: output as T, costUsd: 0.1, turns: 2 };
      },
      approve: async () => script.approvals?.[approvals++] ?? { approved: true as const },
      log: (line: string) => logs.push(line),
      detectChecks: () => [],
      runChecks: () => [],
      collectDiff: () => (script.diffs ?? ["diff-1", "diff-2", "diff-3", "diff-4"])[diffs++] ?? "diff-last",
    },
  };
}

// Run names come from the request and the clock, so each run needs its own request to get its own worktree.
let runCount = 0;
const input = (over: Partial<{ quick: boolean; planOnly: boolean }> = {}) => ({
  codeRoot, runsDir, repo: "demo", request: `add thing ${++runCount}`, quick: false, planOnly: false, ...over,
});

describe("graph", () => {
  it("runs architect, gate, build and review, then ends approved", async () => {
    const { deps, calls } = makeDeps({});
    const final = await runGraph(input(), deps);
    expect(calls).toEqual(["architect", "engineer", "reviewer"]);
    expect(final.outcome).toBe("approved");
  });

  it("loops from the gate back to the architect with the human's feedback", async () => {
    const { deps, calls, prompts } = makeDeps({ approvals: [{ approved: false, feedback: "make it smaller" }, { approved: true }] });
    const final = await runGraph(input(), deps);
    expect(calls).toEqual(["architect", "architect", "engineer", "reviewer"]);
    expect(prompts["architect"]?.[1]).toContain("make it smaller");
    expect(final.outcome).toBe("approved");
  });

  it("stops with design_rejected after the gate rounds run out", async () => {
    const rejects = Array.from({ length: MAX_GATE_ROUNDS }, () => ({ approved: false as const, feedback: "no" }));
    const { deps, calls } = makeDeps({ approvals: rejects });
    const final = await runGraph(input(), deps);
    expect(calls).toEqual(Array(MAX_GATE_ROUNDS).fill("architect"));
    expect(final.outcome).toBe("design_rejected");
  });

  it("stops after the approved design with planOnly", async () => {
    const { deps, calls } = makeDeps({});
    const final = await runGraph(input({ planOnly: true }), deps);
    expect(calls).toEqual(["architect"]);
    expect(final.outcome).toBe("plan_approved");
  });

  it("skips the architect and the gate in quick mode", async () => {
    const { deps, calls } = makeDeps({});
    const final = await runGraph(input({ quick: true }), deps);
    expect(calls).toEqual(["engineer", "reviewer"]);
    expect(final.outcome).toBe("approved");
  });

  it("loops from review back to build with the required fixes, then approves", async () => {
    const { deps, calls, prompts } = makeDeps({ reviews: [changes("missing null check"), approve] });
    const final = await runGraph(input(), deps);
    expect(calls).toEqual(["architect", "engineer", "reviewer", "engineer", "reviewer"]);
    expect(prompts["engineer"]?.[1]).toContain("missing null check");
    expect(final.outcome).toBe("approved");
    expect(final.fixRounds).toBe(1);
    expect(final.history.map((h) => h.verdict)).toEqual(["changes_requested", "approve"]);
  });

  it("stops with changes_requested when the fix rounds run out", async () => {
    const reviews = Array.from({ length: MAX_REVIEW_ROUNDS + 1 }, (_, i) => changes(`distinct issue number ${i} that keeps changing`));
    const { deps } = makeDeps({ reviews });
    const final = await runGraph(input(), deps);
    expect(final.outcome).toBe("changes_requested");
    expect(final.fixRounds).toBe(MAX_REVIEW_ROUNDS);
  });

  it("stops as stuck when the reviewer repeats the same fixes", async () => {
    const { deps } = makeDeps({ reviews: [changes("same problem"), changes("same problem")] });
    const final = await runGraph(input(), deps);
    expect(final.outcome).toBe("stuck");
  });

  it("stops as stuck when the engineer changes nothing after a review", async () => {
    const { deps, calls } = makeDeps({ reviews: [changes("a problem")], diffs: ["same", "same"] });
    const final = await runGraph(input(), deps);
    expect(calls).toEqual(["architect", "engineer", "reviewer", "engineer"]);
    expect(final.outcome).toBe("stuck");
  });

  it("draws the loops as edges", async () => {
    const diagram = await graphDiagram();
    for (const node of ["prepare", "architect", "gate", "build", "review"]) expect(diagram).toContain(node);
    expect(diagram).toMatch(/gate.*-.*architect/);
    expect(diagram).toMatch(/review.*-.*build/);
  });
});
