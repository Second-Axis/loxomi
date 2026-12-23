#!/usr/bin/env bun
// Mock GitHub MCP server: one org (loxomi), seeded repos and pull requests,
// comment/merge mutate in-memory state.

import { serveMcp, type MockTool } from "./framework";

interface PullRequest {
  number: number;
  repo: string;
  title: string;
  author: string;
  state: "open" | "merged" | "closed";
  comments: { user: string; body: string }[];
}

const repos = [
  { name: "loxomi/harness", description: "The agent harness", openPrs: 0 },
  { name: "loxomi/web", description: "Web client", openPrs: 0 },
];

const prs: PullRequest[] = [
  {
    number: 42,
    repo: "loxomi/harness",
    title: "Billing: meter approval-gated tool calls",
    author: "priya",
    state: "open",
    comments: [{ user: "kabir", body: "LGTM apart from the retry loop — see inline note." }],
  },
  {
    number: 43,
    repo: "loxomi/harness",
    title: "Fix invite-link expiry copy",
    author: "kabir",
    state: "open",
    comments: [],
  },
  {
    number: 40,
    repo: "loxomi/web",
    title: "Docked panel layout",
    author: "aakash",
    state: "merged",
    comments: [{ user: "priya", body: "Shipped in v0.3.1." }],
  },
];

const syncCounts = () => {
  for (const r of repos) r.openPrs = prs.filter((p) => p.repo === r.name && p.state === "open").length;
};
syncCounts();

const findPr = (repo: unknown, number: unknown): PullRequest => {
  const pr = prs.find((p) => p.repo === String(repo ?? "") && p.number === Number(number));
  if (!pr) throw new Error(`no PR #${number} in ${repo}`);
  return pr;
};

const tools: MockTool[] = [
  {
    name: "list_repos",
    description: "List repositories in the loxomi org.",
    inputSchema: { type: "object", properties: {} },
    run: () => {
      syncCounts();
      return repos.map((r) => `${r.name} — ${r.description} (${r.openPrs} open PRs)`).join("\n");
    },
  },
  {
    name: "list_prs",
    description: "List pull requests in a repo.",
    inputSchema: {
      type: "object",
      properties: {
        repo: { type: "string", description: "e.g. loxomi/harness" },
        state: { type: "string", enum: ["open", "merged", "closed"] },
      },
      required: ["repo"],
    },
    run: (args) => {
      const rows = prs.filter(
        (p) => p.repo === String(args.repo ?? "") && (args.state ? p.state === args.state : true),
      );
      return rows.length > 0
        ? rows.map((p) => `#${p.number} [${p.state}] ${p.title} (by ${p.author}, ${p.comments.length} comments)`).join("\n")
        : `no matching PRs in ${args.repo}`;
    },
  },
  {
    name: "get_pr",
    description: "Read a pull request and its comments.",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" }, number: { type: "number" } },
      required: ["repo", "number"],
    },
    run: (args) => {
      const pr = findPr(args.repo, args.number);
      const comments = pr.comments.map((c) => `  ${c.user}: ${c.body}`).join("\n");
      return `#${pr.number} [${pr.state}] ${pr.title} (by ${pr.author})${comments ? `\n${comments}` : "\n  (no comments)"}`;
    },
  },
  {
    name: "comment_on_pr",
    description: "Leave a comment on a pull request.",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" }, number: { type: "number" }, body: { type: "string" } },
      required: ["repo", "number", "body"],
    },
    run: (args) => {
      const pr = findPr(args.repo, args.number);
      pr.comments.push({ user: "lm-bot", body: String(args.body ?? "") });
      return `commented on ${pr.repo}#${pr.number}`;
    },
  },
  {
    name: "merge_pr",
    description: "Merge an open pull request.",
    inputSchema: {
      type: "object",
      properties: { repo: { type: "string" }, number: { type: "number" } },
      required: ["repo", "number"],
    },
    run: (args) => {
      const pr = findPr(args.repo, args.number);
      if (pr.state !== "open") throw new Error(`PR #${pr.number} is ${pr.state}, not open`);
      pr.state = "merged";
      return `merged ${pr.repo}#${pr.number}: ${pr.title}`;
    },
  },
];

await serveMcp({ name: "mock-github", tools });
