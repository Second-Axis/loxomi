// What LM's MCP server says about itself and its tools (task 884). Plain data without imports: the host on this
// computer and the hosted entry (task 886) both answer from it, so an outside agent reads the same words either way.

export const MCP_SERVER = { name: "lm", title: "LM", version: "1.0.0" } as const;

export const MCP_INSTRUCTIONS =
  "LM is a team of coding agents that works in one project for the person who made this connection. " +
  "send_message gives the person's main agent in LM a request, such as a feature, a bug or a question. It counts as that person's own request. " +
  "It returns an id at once and the work goes on without you. read_replies shows the answers, how the work stands and the results, also after you were away. " +
  "When a request has the state question, LM asks you something: answer with send_message and reply_to. " +
  "When it has the state waiting_for_person, LM needs that person's own permission. They get the question in LM, and you can't answer it. " +
  "list_work shows the work in the project.";

const text = (description: string, maxLength: number) => ({ type: "string", description, minLength: 1, maxLength });

export const MCP_TOOLS = [
  {
    name: "send_message",
    title: "Send a message to LM",
    description:
      "Give LM a request, or answer or add to an earlier one. Returns at once with the request's id. The work starts without any further confirmation. " +
      "Use read_replies with that id for the answer and the result.",
    inputSchema: {
      type: "object",
      properties: {
        text: text("The request in plain words, with everything LM needs to know. LM sees only this text.", 20_000),
        request_id: { ...text("Your own id for this message. Send the same id again when you retry, and LM takes the message once.", 100), pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" },
        reply_to: text("The id of an earlier request that this message answers or adds to.", 100),
        agent: text("Another agent for this request, by name or id. Without it the message goes to the connection's main agent. list_work names the agents.", 128),
      },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "read_replies",
    title: "Read LM's replies",
    description:
      "Read what LM answered and how your requests stand. With request, one request with its work and results. Without it, all requests that are open or have news. " +
      "To see only what is new, pass the next of the last answer as after. With wait_seconds, LM answers as soon as there is news.",
    inputSchema: {
      type: "object",
      properties: {
        request: text("The id of one request.", 100),
        after: { type: "integer", minimum: 0, description: "The next of an earlier answer: only later messages are returned." },
        wait_seconds: { type: "integer", minimum: 0, maximum: 25, description: "How long to wait for news when there is none yet. At most 25." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "list_work",
    title: "List the work in the project",
    description:
      "List the open work in the project and what was finished in the last day, with who it is for and how it stands. " +
      "Also names the person and the project of this connection, its main agent and the other agents that can get a message.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
] as const;

export type McpToolName = (typeof MCP_TOOLS)[number]["name"];
