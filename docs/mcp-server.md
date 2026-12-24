# LM's MCP server

LM has an MCP server, so an agent outside LM can give it work. The agent can be Claude Code or Codex in another terminal, or the assistant in another product. It writes to your Orchestrator the way you do, reads the answers and gets the results. Everything runs on your computer.

## Connect an agent

1. Open **Settings › Connections** in LM and choose **Add connection**.
2. Give it a name, such as "Claude Code". Its messages show this name.
3. Choose the main agent. Your own Orchestrator is preselected. You can change it later in the list, and the client stays connected.
4. Choose how it connects, then copy the line for your client and run it once.

**On this computer.** The client starts LM's own program. There is no key.

```sh
claude mcp add --scope user lm-PROJECT -- ~/.loxomi/lm-mcp CONNECTION   # Claude Code
codex mcp add lm-PROJECT -- ~/.loxomi/lm-mcp CONNECTION                 # Codex
```

**With an address and a key.** For a client that speaks MCP over HTTP. LM shows the key once.

```sh
# Claude Code
claude mcp add --scope user --transport http lm-PROJECT http://127.0.0.1:PORT/mcp --header "Authorization: Bearer KEY"
# Codex, which reads the key from LM_MCP_KEY each time it starts
export LM_MCP_KEY=KEY
codex mcp add lm-PROJECT --url http://127.0.0.1:PORT/mcp --bearer-token-env-var LM_MCP_KEY
```

**From another computer or product.** With [remote access](REMOTE-HOSTING.md#agents-that-run-elsewhere) on, **Settings › Connections** also shows an address on the internet. The agent needs only this address. It opens LM's page once, where you sign in with Google and choose the main agent. There is nothing to add in Settings first. A key works at this address too.

```sh
claude mcp add --scope user --transport http lm https://lm.example.com/mcp   # then `claude mcp login lm`
codex mcp add lm --url https://lm.example.com/mcp                            # signs in right away
```

Settings shows the lines for the first two ways with your project, connection, port and key in place, and a JSON block for other clients.

Prefer the first way on this computer. It has no secret to lose. Both ways go on after LM restarts: each project's host has a port of its own, which stays the same.

A connection belongs to one person and one project. It lasts until you remove it. **Remove** works at once: the client can't send or read anything after that, and its messages that LM has not started are dropped. Work that LM has already started goes on. When a teammate leaves the project, their connections end too. You can have 50 connections per project.

## What the agent can do

| Tool | What it does |
| --- | --- |
| `send_message` | Gives LM a request, answers LM's question or adds to an earlier request. Returns an id at once. `agent` picks another agent for this one request. |
| `read_replies` | Shows LM's answers, how each request stands, its tasks and their results. `wait_seconds` waits up to 25 seconds for news. |
| `list_work` | Lists the people in the project, what each of them has open, what was finished in the last day, and the agents that can get a message. |

A request is in one of these states:

| State | Meaning |
| --- | --- |
| `in_line` | LM has it and starts it in turn |
| `working` | An agent works on it |
| `question` | LM asks the outside agent something about its request. It answers with `send_message` and `reply_to`. |
| `waiting_for_person` | LM needs a person's permission. The question is in the answer, and the person decides it in LM. |
| `done` | The answer and the results are there |
| `not_done` | LM could not take it on, with the reason |

An agent that was away gets everything it missed with its next `read_replies`. There is no tool for a shell, files, settings or accounts.

## What a message counts as

A message through your connection is your request. The Orchestrator plans it, orders the work and starts, without asking you to confirm. A message through a teammate's connection is that teammate's request, with their rights and on their account.

It is never an approval. These steps ask you, as they do when you type the request yourself: a push to `main`, a release, production and AWS, deleting data for good, spending money, inviting people, and LM's settings and accounts. LM does the work up to that step and shows you one card. The outside agent reads "waiting for" you with the question, and it can't answer.

In the chat the message stands under a name such as "Sam, through Second Axis". The Queue shows the same name on the tasks that came from it. Claude Code and Codex are told that the text reached LM over MCP, and through which connection.

## Limits

- **One at a time.** Messages wait in line, and what you type yourself goes between them. A connection can have 50 messages in line and send 60 an hour. After that LM says so and takes no more until there is room.
- **Retries.** The same `request_id` again gives the same request. Without a `request_id`, the same text within 10 minutes counts as a retry.
- **Size.** A message has at most 20,000 characters.
- **What stays inside.** Answers leave out email addresses, sign-in links, keys, the paths of your home folder, account use and the content of approvals.

## Safety

- LM keeps only a hash of a key. The line for a client on this computer holds no secret. That client proves itself with a file in `~/.loxomi` that only you can read.
- **LM's own agents can't use a connection.** The host looks at the process behind each call and refuses one that an LM agent started, whatever key it has. Such a process can't add, change or remove connections either. `lm mcp` is refused in an agent's shell too.
- Every address under `/mcp` refuses a web page from another site.

What stays open: a program that an agent started, and that then left its parent processes and cleared its environment, looks like any other program of yours. So does one that takes the name of LM's page server, for changes to connections. Such a program would also have to read the host's token in `~/.loxomi` or a key in a client's settings. LM's sandbox prevents that for LM's own shell. Claude Code and Codex, which agents run in, can read what you can read. The owner's key of LM's web page has the same limit.

## For developers

The server follows the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) and answers clients of earlier versions too. It uses the official TypeScript SDK, `@modelcontextprotocol/server`. The code is in [packages/cli/src/outside](../packages/cli/src/outside), and the words of the tools are in [mcpTools.ts](../packages/remote/src/mcpTools.ts).

| Address on the project's host | For |
| --- | --- |
| `POST /mcp` | MCP over streamable HTTP, with a connection's key |
| `POST /mcp/local` | One tool call of `lm mcp`, with the host's own token |
| `GET`, `POST /mcp/connections` | A person's own connections: list, add |
| `PATCH`, `DELETE /mcp/connections/ID` | Change the name or main agent, remove |
| `GET`, `POST /mcp/sign-in` | A person's choices and their yes for a program that signs in on the internet |
| `POST /mcp/token` | That program's code or renewal for new tokens. Only the remote connector calls it. |

A request's tasks carry it in `initiator.via`, so an answer, a question or a result finds its way back after any number of steps and restarts.
