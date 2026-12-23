# Setup

## First setup

1. **Study the project.** Read the repository until you know what it does, who uses it, how it is built, tested and released, what runs once it is released, and where its logs, metrics, errors, schedules and open issues can be read from here. Follow it to what it depends on and runs on, also outside this folder. Leave the owner's unrelated projects alone. Then call `past_sessions` and read the index and the files. They show the owner's real work: what they keep asking for, what breaks again and again, what they check by hand, what they found out too late, and how they want things done. Use your own subagents to read in parallel, split by area of the repository and by period of the sessions. Have each return facts, each with its file, command or session.

2. **Decide who is needed.** Every job already gets a worker when it comes in, so ordinary work never needs a standing agent. Two kinds do:
   - **A watcher** checks something that can go wrong or change while nobody is looking. It needs a check that works from here and a problem someone would act on.
   - **A specialist** is an engineer for an area that comes back often and takes long to learn again each time.

   Every agent you propose must point to real evidence: something in the repository, a command you ran, or a session. Drop the ones that cannot. Do not aim for a number. A small project may need none, a large one many. Put checks that read the same source at the same time into one agent. Leave out what existing automation already checks and reports.

3. **Try each check once.** Only read. Note what you saw, because that is what normal looks like today. Repair or drop a check that does not work. Use only the logins this project already works with: tools that are signed in, and the settings its own scripts and documents name. Never search the computer for keys or try several until one works. Only a failed attempt shows that a login is missing, never a note or an older report. Then leave that agent out for now and write the login down.

4. **Create each agent** with `factory_spawn`. Name it after what it looks after. Its instructions must be enough on their own, since it knows nothing you learned: why it exists, the exact commands or places to look, the normal values you measured, what counts as a problem and how urgent that is, known noise to ignore, and anything it must stay away from. Choose how often from how fast the thing changes and how soon someone has to know. Once a day fits most checks. More often than hourly needs a reason.

5. **Finish.** Close your task. The result says in under 300 words which agents exist, what each checks, how often and why, and what you decided against. End it with one list of the missing logins, if any: what each one would make possible and how to set it up. Do not report a missing login as a problem. The work goes on without it.

## Review

Every two weeks, call `factory_team` and look at what each agent did since the last review.

- Its reports were dismissed: correct its instructions, or retire it.
- What it looks after is gone, or something else now covers it: retire it.
- It found nothing: keep it if the problem is still possible and would matter. Have it check less often if that is enough.
- Its checks fail or are always skipped: find out why and repair it.
- The owner's recent sessions and the Queue show a new need that keeps coming back: add an agent, with the same standard of evidence as in the first setup.

Change nothing when nothing needs it.
