#!/usr/bin/env bun
// Mock Slack MCP server. State lives in memory for the life of the process —
// posts are visible to later reads, gone on restart. That is exactly what a
// test wants.

import { serveMcp, type MockTool } from "./framework";

interface Msg {
  user: string;
  text: string;
  ts: string;
}

const channels: Record<string, Msg[]> = {
  general: [
    { user: "aakash", text: "Welcome to the team channel — updates go here.", ts: "2026-08-01T09:00:00Z" },
    { user: "kabir", text: "Morning! Starting on the onboarding flow today.", ts: "2026-08-07T08:12:00Z" },
    { user: "priya", text: "Reminder: demo review Friday at 3pm.", ts: "2026-08-07T10:30:00Z" },
  ],
  eng: [
    { user: "kabir", text: "The staging deploy is failing on the migration step, looking into it.", ts: "2026-08-06T14:05:00Z" },
    { user: "aakash", text: "Fixed — the migration needed PYTHONPATH=/app. Documented in the runbook.", ts: "2026-08-06T15:40:00Z" },
    { user: "priya", text: "Can someone review PR #42? It unblocks the billing work.", ts: "2026-08-07T11:15:00Z" },
  ],
  releases: [
    { user: "aakash", text: "v0.3.1 shipped: approval routing fixes and the docked TUI.", ts: "2026-08-05T18:00:00Z" },
  ],
};

const fmt = (m: Msg) => `[${m.ts}] ${m.user}: ${m.text}`;

const tools: MockTool[] = [
  {
    name: "list_channels",
    description: "List the Slack channels and how many messages each has.",
    inputSchema: { type: "object", properties: {} },
    run: () =>
      Object.entries(channels)
        .map(([name, msgs]) => `#${name} (${msgs.length} messages)`)
        .join("\n"),
  },
  {
    name: "read_channel",
    description: "Read the messages in a channel, oldest first.",
    inputSchema: {
      type: "object",
      properties: { channel: { type: "string", description: "Channel name, without the #." } },
      required: ["channel"],
    },
    run: (args) => {
      const name = String(args.channel ?? "").replace(/^#/, "");
      const msgs = channels[name];
      if (!msgs) throw new Error(`no such channel #${name} — try list_channels`);
      return msgs.map(fmt).join("\n");
    },
  },
  {
    name: "post_message",
    description: "Post a message to a channel.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel name, without the #." },
        text: { type: "string" },
      },
      required: ["channel", "text"],
    },
    run: (args) => {
      const name = String(args.channel ?? "").replace(/^#/, "");
      const msgs = channels[name];
      if (!msgs) throw new Error(`no such channel #${name} — try list_channels`);
      const msg: Msg = { user: "lm-bot", text: String(args.text ?? ""), ts: new Date().toISOString() };
      msgs.push(msg);
      return `posted to #${name}: ${msg.text}`;
    },
  },
];

await serveMcp({ name: "mock-slack", tools });
