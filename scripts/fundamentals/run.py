#!/usr/bin/env python3
"""Fundamentals: the things a harness must never break, tested end to end.

Runs the REAL CLI on a real pty against a scripted provider (no API key, no
model variance), replays the terminal's escape stream through a small
emulator, and asserts on what a user would actually SEE — plus, via the
stub's request log, on what the MODEL was actually shown.

Every check here started life as a bug found by a human on a screenshot:
  1. spinner appears promptly when a turn starts, and stops after
  2. the user's echoed message SURVIVES the agent's response
  3. /serve + /invite work and a guest can join
  4. the agent's context says the guest JOINED (session 01KZFQ6T2J)
  5. ask_user(of: "Kabir") reaches kabir despite the capital K
  6. the question is answerable by the guest and the answer is attributed

Run: bun run test:fundamentals   (or: python3 scripts/fundamentals/run.py)
"""
import fcntl
import json
import os
import pty
import re
import select
import struct
import subprocess
import sys
import tempfile
import termios
import time
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from screen import Screen

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ROWS, COLS = 30, 100

FAILURES = []


def check(name, ok, detail=""):
    print(f"  {'ok ' if ok else 'FAIL'} {name}" + (f" — {detail}" if detail and not ok else ""))
    if not ok:
        FAILURES.append(name)


def req(url, body=None, token=None, timeout=15):
    r = urllib.request.Request(
        url,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"content-type": "application/json", **({"Authorization": f"Bearer {token}"} if token else {})},
    )
    return json.loads(urllib.request.urlopen(r, timeout=timeout).read())


def main():
    # ── the scripted provider ──
    stub = subprocess.Popen(
        ["bun", os.path.join(REPO, "scripts/fundamentals/stub-provider.ts")],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    port = json.loads(stub.stdout.readline())["port"]
    stub_url = f"http://127.0.0.1:{port}"

    # ── the CLI on a pty, in a throwaway HOME ──
    home = tempfile.mkdtemp(prefix="sa-fund-")
    env = dict(os.environ)
    env.update(
        TERM="xterm-256color",
        HOME=home,
        SECONDAXIS_PROVIDER="openai-compatible",
        SECONDAXIS_BASE_URL=stub_url,
        SECONDAXIS_MODEL="stub-model",
        SECONDAXIS_API_KEY="stub-key",
    )
    m, s = pty.openpty()
    fcntl.ioctl(s, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
    os.set_blocking(m, False)
    proc = subprocess.Popen(
        # --workspace pins the CLI to the throwaway HOME: the suite must be
        # hermetic, and the repo's own .secondaxis/ (real MCP servers, real
        # network) was leaking in via cwd and adding boot jitter that made
        # the fixed pump windows flake. --mode legacy runs the built-in
        # openai-compatible engine that talks to the stub; the default native
        # mode routes turns to Claude Code / Codex accounts and never calls it.
        ["bun", os.path.join(REPO, "packages/cli/src/main.ts"), "--mode", "legacy", "--workspace", home],
        stdin=s, stdout=s, stderr=s, env=env, cwd=REPO,
    )
    os.close(s)
    scr = Screen(ROWS, COLS)
    seen_working = [False]

    def pump(sec, quiet=1.0):
        # `sec` is a HARD cap; `quiet` only allows an early exit. A sliding
        # deadline that extends on data never returns while the spinner
        # animates (a frame every 125ms), which deadlocked the suite the
        # moment a turn stayed open awaiting an answer.
        start = time.time()
        last = start
        while True:
            now = time.time()
            if now - start >= sec or now - last >= quiet:
                return
            r, _, _ = select.select([m], [], [], 0.05)
            if r:
                try:
                    c = os.read(m, 65536)
                except OSError:
                    return
                if not c:
                    return
                scr.feed(c.decode("utf8", "replace"))
                if "working" in scr.text():
                    seen_working[0] = True
                last = time.time()

    def wait_idle(maxsec=30):
        end = time.time() + maxsec
        while time.time() < end:
            pump(0.5, 0.2)
            if "working" not in scr.text():
                return True
        return False

    try:
        pump(6.0)
        check("chat boots to a prompt", "❯" in scr.text())

        # 1+2: spinner during the turn, echo survives after it.
        os.write(m, b"say pong please\r")
        pump(1.5, 0.3)
        check("spinner appears when a turn starts", seen_working[0])
        wait_idle()
        t = scr.text()
        check("user echo SURVIVES the agent's response", "say pong please" in t, t[-400:])
        check("agent reply rendered", "pong:" in t)
        check("spinner stops when the turn ends", "working" not in t)

        # 3: promote to multiplayer and mint an invite.
        os.write(m, b"/serve local\r"); pump(8.0, 2.0)
        os.write(m, b"/invite\r"); pump(5.0, 1.5)
        mm = re.search(r"(http://[\d.]+:\d+)/join/(join_[A-Za-z0-9_-]+)", scr.text())
        check("/serve + /invite yield a join link", bool(mm))
        if not mm:
            return
        base, tok = mm.group(1), mm.group(2)
        j = req(f"{base}/join/{tok}", {"name": "kabir"})
        sid, ktok = j["sessionId"], j["token"]
        check("guest joins with a role", j.get("role") in ("driver", "viewer"))

        # 4+5: the agent is told kabir joined, and of:"Kabir" resolves.
        os.write(m, b"ask kabir which database\r")
        q = None
        for _ in range(40):
            pump(0.4, 0.2)
            qs = req(f"{base}/questions/pending?session={sid}", None, ktok)["questions"]
            if qs:
                q = qs[0]
                break
            time.sleep(0.25)
        check("ask_user(of: 'Kabir') reaches the ledger despite the capital K", q is not None)
        if q:
            check("question routed to the canonical id", q.get("of") == "kabir", str(q))
            check("options came through", q.get("options") == ["postgres", "sqlite"])
            # 6: kabir answers; the turn completes with attribution.
            req(f"{base}/questions/{q['id']}/answer", {"answer": "postgres"}, ktok)
            wait_idle(20)
            check("answer attributed to kabir in the transcript", "kabir answered: postgres" in scr.text(), scr.text()[-500:])

        # 7: a GUEST TERMINAL gets the options as an arrow-key pick-list.
        # Session 01KZHDYRBJ: kabir was told "↑↓ to choose" but the attach
        # client never rendered options — he typed "can you give me some
        # options" at three options he couldn't see.
        os.write(m, b"/invite\r"); pump(5.0, 1.5)
        # The first link has usually scrolled off the 30-row screen by now,
        # so look for any link other than the one kabir already used.
        links = [l for l in re.findall(r"(http://[\d.]+:\d+)/join/(join_[A-Za-z0-9_-]+)", scr.text()) if l[1] != tok]
        check("a second /invite yields a fresh join link", bool(links), scr.text()[-400:])
        gm = None
        if links:
            gbase, gtok = links[-1]
            gm, gs2 = pty.openpty()
            fcntl.ioctl(gs2, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
            os.set_blocking(gm, False)
            gproc = subprocess.Popen(
                ["bun", os.path.join(REPO, "packages/cli/src/main.ts"), "attach", f"{gbase}/join/{gtok}", "--name", "kabir"],
                stdin=gm and gs2, stdout=gs2, stderr=gs2, env=env, cwd=REPO,
            )
            os.close(gs2)
            gscr = Screen(ROWS, COLS)

            def gpump(sec, quiet=0.4):
                start = time.time(); last = start
                while True:
                    now = time.time()
                    if now - start >= sec or now - last >= quiet:
                        return
                    r, _, _ = select.select([gm], [], [], 0.05)
                    if r:
                        try:
                            c = os.read(gm, 65536)
                        except OSError:
                            return
                        if not c:
                            return
                        gscr.feed(c.decode("utf8", "replace"))
                        last = time.time()

            gpump(10.0, 2.0)
            # The attach footer reads "● Connected" once the live stream is up.
            check("guest terminal attaches live", "Connected" in gscr.text(), gscr.text()[-400:])
            os.write(m, b"ask kabir which database\r")
            # Wait on "sqlite": it only ever appears in the OPTIONS, whereas
            # "postgres" is already on the guest's screen from the history
            # replay of the first phase's answer.
            deadline = time.time() + 25
            while time.time() < deadline and "sqlite" not in gscr.text():
                pump(0.3, 0.15); gpump(0.5, 0.2)
            gt = gscr.text()
            check("guest SEES the options as pick-list rows", "postgres" in gt and "sqlite" in gt, gt[-500:])
            check("guest is told the question is for them", "asking you" in gt)
            # Arrow down to the first option, enter to submit it.
            os.write(gm, b"\x1b[B"); gpump(1.0, 0.3)
            os.write(gm, b"\r")
            deadline = time.time() + 20
            while time.time() < deadline and "kabir answered: postgres" not in scr.text():
                pump(0.4, 0.2); gpump(0.4, 0.2)
            check("arrow+enter answers with the option text, attributed", "kabir answered: postgres" in scr.text(), scr.text()[-400:])
            gproc.kill()

        # What was the MODEL shown? The stub recorded every request.
        reqs = req(f"{stub_url}/__requests")
        flat = json.dumps(reqs)
        check("model context says kabir JOINED the session", "kabir joined the session" in flat)
        check("model context explains how to address kabir", 'ask_user(of: \\"kabir\\")' in flat or "ask_user(of: \\u0022kabir\\u0022)" in flat)
        # The roster error from session 01KZFQ6T2J must never come back.
        check("no 'nobody called' roster refusal anywhere", "nobody called" not in flat and "nobody called" not in scr.text())
    finally:
        try:
            os.write(m, b"\x03")
        except OSError:
            pass
        time.sleep(0.5)
        proc.kill()
        stub.kill()

    print()
    if FAILURES:
        print(f"FUNDAMENTALS BROKEN ({len(FAILURES)}): " + ", ".join(FAILURES))
        sys.exit(1)
    print("all fundamentals hold")


if __name__ == "__main__":
    main()
