# Related work: intent chaining + contracts

> Status: literature scan, 2026-08-08. Four parallel surveys: academic LLM-agent security, industry
> tooling, classical access-control literature, and the evidence base for the acknowledgment ("sign")
> mechanism. Verdicts are the surveys' own, cross-checked against each other.

## The claim under test

The harness composes five steps into one in-band protocol:

1. The model states its purpose **in the same forward pass** as the tool call (`_intent`, injected into the tool's JSON schema and stripped before execution).
2. Contract terms are delivered **just-in-time as the tool result** when a bound tool/intent is touched.
3. In `sign` mode the model must **restate the terms** (`_contract_ack`) before the call proceeds; the acknowledgment is ledgered.
4. In `verify` mode a checker (regex or model judge) validates **the actual input**, bouncing violations with the reason.
5. Intent rides on the audit ledger and on approvals, so a **person who owns the capability** decides with the purpose visible.

**Finding, from all four surveys independently: no system or paper combines these.** Three elements appear essentially novel even alone: the in-band schema-injected intent field bound to policy, the model-side sign ceremony, and owner-routed approval with model-stated intent visible. A June 2026 provenance survey (arXiv:2606.04990) independently notes that no system records model-articulated per-call intent and surfaces it to human approvers.

## Closest prior art, by leg

### The `_intent` mechanism
- **Preloop** (docs.preloop.ai) — the closest shipping product: dynamically injects a `justification` param into MCP tool schemas, rejects calls that omit it, logs it as `agent_reasoning`. Presence-only: no content validation, no terms shown to the agent, no acknowledgment, admin-owned.
- **Spring AI Tool Argument Augmenter** (Dec 2025) — the bare mechanism: schema-extended model-populated fields (`innerThought`), stripped before invocation. No policy attached.
- **Claude Code** — the Bash tool's model-populated `description` field is an unbound in-band purpose statement; hooks (PreToolUse) see real input and can deny with a reason the model reads, but nothing contract- or signature-shaped ships.

### Intent as an authorization object (academic)
- **IGAC — Intent-Governed Tool Authorization** (arXiv:2606.22916) — same thesis ("statically authorized but not intent-authorized"), intent certificates checked against payloads, review routing. Intent is derived **server-side from the user's request**; the model is deliberately voiceless.
- **IBAC** (Potti, 2026, ibac.dev; term also claimed by Almehmadi & El-Khatib, IEEE Systems 2015) — user request parsed into OpenFGA tuples by a trusted LLM; deterministic per-call checks; human escalation. Same server-side stance.
- **Task Shield** (ACL 2025, arXiv:2412.16682) — every tool call checked for alignment with the *user's* objective, inferred not declared.
- **KAIJU** (arXiv:2604.02375) — intent-gated execution where intent is "set by the trigger source; **not by the LLM**."

The pattern across all four: recent security work refuses to trust model-stated intent because the model is the untrusted component. Our answer, to state explicitly when positioning: intent is for **matching, audit, and human context**; enforcement is `verify` on the actual input plus the capability broker. Stated intent is never an allow-path.

### Just-in-time policy delivery
- **Conseca** (HotOS 2025, Google) — per-task policies generated just-in-time from trusted context, deterministically enforced per action. Nearest to our JIT delivery; no tool-result channel, no acknowledgment.
- **Claude Code `<system-reminder>` pattern** — production practice of re-injecting directives at the point of relevance to counter adherence decay; placement-only, never echoed back.

### Action-level verification (`verify` mode)
- **IBM policy-adherence guards** (EMNLP 2025, arXiv:2507.16459) — policy documents compiled to guard code bound to specific tools, run before each action. Enforced silently harness-side; never surfaced to the model.
- **Invariant Labs guardrails** (now Snyk) — rich policy language over tool-call traces (args, regex, dataflow ordering), blocking at a gateway.
- **Progent** (CCS 2025), **AgentSpec** (ICSE 2026), **GuardAgent** / **ShieldAgent** (ICML 2025) — DSLs / guard models over tool calls; none involve model-stated intent or acknowledgment.
- **OpenAI tool guardrails** and **Guardrails AI `reask`** — violation-bounced-back-to-model correction loops; developer-owned, output/args-focused.

### The classical ancestry (pre-LLM)
- **Purpose-based access control**: Hippocratic databases (VLDB 2002), Byun–Bertino–Li (VLDBJ 2008), IBM EPAL — queries carry a declared purpose; the engine constrains results to it. The known weakness (self-asserted purpose) is exactly what our verify + audit + approval legs address.
- **Obligation/terms acceptance**: UCON_ABC (TISSEC 2004) pre-obligations; ODRL Offer→Agreement; **sticky policies** (Pearson & Casassa Mont, IEEE Computer 2011) where acknowledging obligations is the precondition for key release — acknowledgment cryptographically enforced.
- **Justification-visible approval**: Azure PIM / Teleport access requests (mandatory justification, human approver, time-boxed grant, audit); healthcare break-glass; OAuth Rich Authorization Requests (RFC 9396) as the standards-track "structured intent on the consent screen."

Honest positioning sentence from the classical survey: *"UCON-style obligation acceptance + PBAC-style declared access purpose + PIM-style justification-visible approval, composed into one in-band protocol for LLM agents."* That composition appears to be novel.

## Evidence for the `sign` mechanism — read before over-claiming

The claim "delivering and restating terms at the moment of action improves compliance" splits into three, with different support:

1. **Placement/recency (JIT delivery): well supported.** Self-Reminder (Nature MI 2023): jailbreak success 67%→19% from policy-at-the-query. Instruction Position Matters (ACL Findings 2024): same words, later position → measurably better adherence. Instruction-drift work (arXiv:2402.10962): system-prompt compliance decays within ~8 turns; re-injection recovers it. This is the mechanism `inject` and the first bounce of `sign` rely on, and it is the strongest-evidenced part.
2. **Model restatement: supported, with caveats.** Re2 / EchoPrompt / RaR show real gains, but on task accuracy, and the effect washes out when the model already reasons aloud (arXiv:2512.14982). The best compliance-flavored number is Anthropic's think-tool result: policy restatement before tool calls took τ-bench airline pass^1 from 0.332 to 0.584 (+54% relative) — strong, but a single vendor engineering result.
3. **"Commitment" (saying it binds the model): not established.** DriftBench (arXiv:2604.28031) documents "knows-but-violates": models accurately restate constraints they simultaneously violate, at 8–99% rates. "Reason Less, Verify More" (arXiv:2607.07405) finds deterministic gates recover violations that model reflection does not.

Design implications, already reflected in the architecture but worth restating: `sign` earns its keep through **recency and the audit artifact**, not through the model's promise; anything that must hold does so in `verify` or the broker. And since no one has published a measured forced restate-then-act gate, **measuring our own sign-mode compliance delta (with/without, against a scripted violation suite) would itself be a novel, citable contribution.**

## Naming cautions

- "IBAC / intent-based access control" is claimed twice (2015 biometric; 2026 agentic). If we use the phrase, differentiate: theirs derives intent from the user via a trusted parser; ours has the model declare and be held to it.
- "Agent Contracts" exists (COINE @ AAMAS 2026, arXiv:2601.08815) — formal runtime-checked specifications, never delivered in-context or signed. Cite and distinguish; our use of "contract" (terms presented and acknowledged in-band) is closer to ODRL's Offer→Agreement than to theirs.
