# LM

LM (Loxomi) runs a team of AI agents on your projects, with your own Claude and Codex subscriptions. You tell the orchestrator what you need. It splits the request into tasks, hands them to agents that run Claude Code or Codex, and checks the results before it reports back.

This package has all of LM except the Mac app: the `lm` command, the agent host, the web app and remote access. Everything runs on your Mac.

## Requirements

- A Mac with Apple silicon and macOS 13 or later. LM's npm package is made for and tested on this system only.
- Node.js 22 or later, and Git.
- Claude Code or the Codex CLI, and a Claude or ChatGPT plan that includes it. If you have neither yet, install one:

  ```sh
  curl -fsSL https://claude.ai/install.sh | bash    # Claude Code
  npm install -g @openai/codex                      # Codex CLI
  ```

## Install

```sh
npm install -g loxomi
```

This gives you the commands `lm` and `loxomi`, which are the same. npm also installs Bun, which runs LM, from Bun's own package. The package has no install scripts.

## Start

```sh
cd ~/src/my-project
lm agents start     # starts this project's agents in the background
lm web open         # starts the web app and opens it in your browser
```

Connect your account in **Settings › Accounts**, then select **orchestrator** and type a request. Repeat `lm agents start` in every project you want to use.

`lm web open` signs that browser in as you, and it stays signed in after restarts and updates. Run it once for each browser. For a browser that isn't your default one, `lm web open --print` prints an address that works once, within 2 minutes. `lm web sign-out` signs out every browser.

Claude Code, Codex and other MCP clients can give LM work. Add them in **Settings › Connections**.

`lm remote local start` lets you reach LM from your phone or another computer, through an HTTPS address that you provide. See [Remote access](https://github.com/Second-Axis/loxomi/blob/main/docs/REMOTE-HOSTING.md).

## Update

```sh
npm install -g loxomi@latest
lm web restart
```

An update never touches agents that are running. They keep the version they started with. To move a project to the new version, run this in its folder when its agents are idle:

```sh
lm agents stop && lm agents start
```

If you installed the login service with `lm agents install`, run `lm agents uninstall && lm agents install` there instead, with the options you used before.

Your projects, conversations, tasks and accounts are in `~/.loxomi`, and they stay.

## Uninstall

```sh
lm agents stop      # in each project, or lm agents uninstall if you installed the login service
lm web stop
npm uninstall -g loxomi
rm -rf ~/.loxomi/npm
```

The last line removes the copies of LM that ran your agents. The rest of `~/.loxomi` is your data. Delete that folder as well only if you want to lose your conversations, tasks and saved accounts.

## More

- [Documentation and source code](https://github.com/Second-Axis/loxomi)
- [The Mac app](https://github.com/Second-Axis/loxomi/releases/latest). You need it to join someone else's team.
- LM's license is in `LICENSE`. The licenses of the software it includes are in `THIRD_PARTY_NOTICES.txt`.
