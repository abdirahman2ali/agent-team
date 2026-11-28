import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { architect, architectPrompt } from "./agents/architect.js";
import type { Check } from "./checks.js";
import {
  buildRun, fixKey, formatFixes, prepareRun, readReadme, reviewRun,
  MAX_GATE_ROUNDS, MAX_REVIEW_ROUNDS, MAX_RUN_COST_USD,
  type BuildOutcome, type Deps, type GateDecision, type LoopDeps, type LoopStatus, type ReviewRound,
} from "./orchestrator.js";
import type { Design, Review } from "./schemas.js";

/** The loop statuses, plus the two ways the planning half can end. */
export type GraphOutcome = LoopStatus | "design_rejected" | "plan_approved";

export interface GraphDeps extends LoopDeps {
  approve: (design: Design) => Promise<GateDecision>;
}

const State = Annotation.Root({
  codeRoot: Annotation<string>(),
  runsDir: Annotation<string>(),
  repo: Annotation<string>(),
  request: Annotation<string>(),
  quick: Annotation<boolean>(),
  planOnly: Annotation<boolean>(),

  runName: Annotation<string>(),
  worktree: Annotation<string>(),
  branch: Annotation<string>(),
  readme: Annotation<string>(),

  design: Annotation<Design | null>(),
  feedback: Annotation<string | null>(),
  gateRound: Annotation<number>(),
  approved: Annotation<boolean>(),

  gateChecks: Annotation<Check[] | null>(),
  buildResult: Annotation<BuildOutcome | null>(),
  reviewResult: Annotation<Review | null>(),
  diff: Annotation<string>(),
  reviewFixes: Annotation<string | null>(),
  fixRounds: Annotation<number>(),
  lastFixKey: Annotation<string | null>(),
  history: Annotation<ReviewRound[]>(),

  costUsd: Annotation<number>(),
  /** Set by the node that decides the run is over. Every conditional edge sends a set outcome to END. */
  outcome: Annotation<GraphOutcome | null>(),
});
type S = typeof State.State;

export interface GraphInput {
  codeRoot: string;
  runsDir: string;
  repo: string;
  request: string;
  quick: boolean;
  planOnly: boolean;
}

const buildOk = (b: BuildOutcome) => b.status === "passed" || b.status === "unverified";
const runDir = (s: S) => path.join(s.runsDir, s.runName);

/**
 * Plan, approve, build and review as a LangGraph state graph.
 *
 * prepare -> architect -> gate -> build -> review, with two loops: gate back to architect on feedback,
 * and review back to build on required fixes. Each node calls the same functions the plain orchestrator
 * uses, so the agents, the guard and the checks are unchanged. Only the control flow moves into edges.
 */
export function buildGraph(deps: GraphDeps) {
  const onBlocked = (tool: string, reason: string) => deps.log(`blocked ${tool}: ${reason}`);

  const prepare = (s: S): Partial<S> => {
    const p = prepareRun({ codeRoot: s.codeRoot, runsDir: s.runsDir, repo: s.repo, request: s.request }, deps.log);
    return { runName: p.runName, worktree: p.worktree, branch: p.branch, readme: readReadme(p.worktree) };
  };

  const architectNode = async (s: S): Promise<Partial<S>> => {
    if (s.costUsd >= MAX_RUN_COST_USD) {
      deps.log(`stopping, est. run cost $${s.costUsd.toFixed(2)} reached the cap`);
      return { outcome: "budget" };
    }
    const round = s.gateRound + 1;
    const result = await deps.runAgent(architect, {
      worktree: s.worktree,
      prompt: architectPrompt(s.request, s.readme, s.feedback ?? undefined),
      onBlocked,
    });
    mkdirSync(runDir(s), { recursive: true });
    writeFileSync(path.join(runDir(s), `design-round-${round}.json`), JSON.stringify(result.output, null, 2));
    deps.log(`design round ${round} done, ${result.turns} turns, est. $${result.costUsd.toFixed(2)}`);
    return { design: result.output, gateRound: round, costUsd: s.costUsd + result.costUsd };
  };

  const gate = async (s: S): Promise<Partial<S>> => {
    if (!s.design) throw new Error("gate reached without a design");
    const decision = await deps.approve(s.design);
    if (decision.approved) {
      writeFileSync(path.join(runDir(s), "design.json"), JSON.stringify(s.design, null, 2));
      return { approved: true, feedback: null, ...(s.planOnly ? { outcome: "plan_approved" as const } : {}) };
    }
    if (s.gateRound >= MAX_GATE_ROUNDS) {
      deps.log("design was not approved, stopping");
      return { outcome: "design_rejected" };
    }
    return { feedback: decision.feedback };
  };

  const buildNode = async (s: S): Promise<Partial<S>> => {
    const build = await buildRun(
      {
        worktree: s.worktree,
        request: s.request,
        spentUsd: s.costUsd,
        ...(s.design ? { design: s.design } : {}),
        ...(s.gateChecks ? { gateChecks: s.gateChecks } : {}),
        ...(s.reviewFixes ? { reviewFixes: s.reviewFixes } : {}),
      },
      deps,
    );
    const update: Partial<S> = { buildResult: build, gateChecks: build.gateChecks, costUsd: s.costUsd + build.costUsd };

    if (build.status === "declined") {
      if (s.fixRounds > 0) deps.log("engineer declined to apply the review fixes, stopping");
      return { ...update, outcome: s.fixRounds > 0 ? "stuck" : "declined" };
    }
    if (!buildOk(build)) return { ...update, outcome: "build_failed" };

    const diff = deps.collectDiff(s.worktree);
    if (s.fixRounds > 0 && diff === s.diff) {
      deps.log("engineer made no change in response to the review, stopping");
      return { ...update, diff, outcome: "stuck" };
    }
    return { ...update, diff };
  };

  const reviewNode = async (s: S): Promise<Partial<S>> => {
    const result = await reviewRun(s.worktree, s.design ?? undefined, deps, s.diff, s.request);
    const review = result.output;
    const costUsd = s.costUsd + result.costUsd;
    const history = [...s.history, { round: s.fixRounds, verdict: review.verdict, requiredFixes: review.requiredFixes.length }];
    const update: Partial<S> = { reviewResult: review, costUsd, history };

    if (review.verdict === "approve") return { ...update, outcome: "approved" };
    if (review.requiredFixes.length === 0) {
      deps.log("reviewer asked for changes but listed no fixes, stopping");
      return { ...update, outcome: "changes_requested" };
    }
    if (s.fixRounds >= MAX_REVIEW_ROUNDS) {
      deps.log(`reviewer still wants changes after ${s.fixRounds} fix round(s), stopping`);
      return { ...update, outcome: "changes_requested" };
    }
    if (costUsd >= MAX_RUN_COST_USD) {
      deps.log(`stopping, est. run cost $${costUsd.toFixed(2)} reached the cap`);
      return { ...update, outcome: "budget" };
    }
    const key = fixKey(review);
    if (key === s.lastFixKey) {
      deps.log("reviewer asked for the same fixes twice, stopping");
      return { ...update, outcome: "stuck" };
    }
    deps.log(`review round ${s.fixRounds + 1}: ${review.requiredFixes.length} fix(es) requested`);
    return { ...update, lastFixKey: key, fixRounds: s.fixRounds + 1, reviewFixes: formatFixes(review) };
  };

  return new StateGraph(State)
    .addNode("prepare", prepare)
    .addNode("architect", architectNode)
    .addNode("gate", gate)
    .addNode("build", buildNode)
    .addNode("review", reviewNode)
    .addEdge(START, "prepare")
    .addConditionalEdges("prepare", (s) => (s.quick ? "build" : "architect"), ["architect", "build"])
    .addConditionalEdges("architect", (s) => (s.outcome ? END : "gate"), ["gate", END])
    .addConditionalEdges("gate", (s) => (s.outcome ? END : s.approved ? "build" : "architect"), ["architect", "build", END])
    .addConditionalEdges("build", (s) => (s.outcome ? END : "review"), ["review", END])
    .addConditionalEdges("review", (s) => (s.outcome ? END : "build"), ["build", END])
    .compile();
}

export function initialState(input: GraphInput): S {
  return {
    ...input,
    runName: "", worktree: "", branch: "", readme: "",
    design: null, feedback: null, gateRound: 0, approved: false,
    gateChecks: null, buildResult: null, reviewResult: null, diff: "", reviewFixes: null,
    fixRounds: 0, lastFixKey: null, history: [], costUsd: 0, outcome: null,
  };
}

export async function runGraph(input: GraphInput, deps: GraphDeps): Promise<S> {
  return buildGraph(deps).invoke(initialState(input), { recursionLimit: 50 });
}

/** The graph as a Mermaid flowchart. Nothing is run, so the deps only need to exist. */
export async function graphDiagram(): Promise<string> {
  const unused = (): never => {
    throw new Error("diagram only: no node is run");
  };
  const graph = buildGraph({
    runAgent: unused, approve: unused, log: unused, detectChecks: unused, runChecks: unused, collectDiff: unused,
  } satisfies GraphDeps & Deps);
  return (await graph.getGraphAsync()).drawMermaid();
}
