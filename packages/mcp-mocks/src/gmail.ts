#!/usr/bin/env bun
// Mock Gmail MCP server: a seeded inbox, and send_email that records to a
// sent folder — the canonical target for a "human voice" contract.

import { serveMcp, type MockTool } from "./framework";

interface Email {
  id: number;
  from: string;
  to: string;
  subject: string;
  body: string;
}

let nextId = 4;
const inbox: Email[] = [
  {
    id: 1,
    from: "shekhar@client.example",
    to: "aakash@example.com",
    subject: "Pilot scope question",
    body: "Hey Aakash — quick one: does the pilot include the approvals workflow, or is that phase two? Shekhar",
  },
  {
    id: 2,
    from: "priya@example.com",
    to: "aakash@example.com",
    subject: "Friday demo run-through",
    body: "Can we do a dry run Thursday 5pm? The multiplayer bit needs rehearsing.",
  },
  {
    id: 3,
    from: "billing@vendor.example",
    to: "aakash@example.com",
    subject: "Invoice #4411",
    body: "Your invoice for August is attached. Payment due in 30 days.",
  },
];
const sent: Email[] = [];

const tools: MockTool[] = [
  {
    name: "list_inbox",
    description: "List inbox emails: id, sender, subject.",
    inputSchema: { type: "object", properties: {} },
    run: () => inbox.map((e) => `#${e.id} from ${e.from}: ${e.subject}`).join("\n"),
  },
  {
    name: "read_email",
    description: "Read one email in full.",
    inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] },
    run: (args) => {
      const e = inbox.find((m) => m.id === Number(args.id));
      if (!e) throw new Error(`no email #${args.id}`);
      return `From: ${e.from}\nSubject: ${e.subject}\n\n${e.body}`;
    },
  },
  {
    name: "send_email",
    description: "Send an email.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string" },
        subject: { type: "string" },
        body: { type: "string" },
      },
      required: ["to", "subject", "body"],
    },
    run: (args) => {
      const e: Email = {
        id: nextId++,
        from: "aakash@example.com",
        to: String(args.to ?? ""),
        subject: String(args.subject ?? ""),
        body: String(args.body ?? ""),
      };
      sent.push(e);
      return `sent #${e.id} to ${e.to}: ${e.subject}`;
    },
  },
  {
    name: "list_sent",
    description: "List sent emails.",
    inputSchema: { type: "object", properties: {} },
    run: () =>
      sent.length > 0 ? sent.map((e) => `#${e.id} to ${e.to}: ${e.subject}\n${e.body}`).join("\n---\n") : "nothing sent",
  },
];

await serveMcp({ name: "mock-gmail", tools });
