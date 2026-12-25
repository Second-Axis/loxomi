import type { Adapter, Attempt } from "@secondaxis/core";

type Wake = { task?: number; post?: number };
const wakesIn = (text: string) => [...text.matchAll(/\{"queueWake":(\{[^{}]*\})\}/g)].map((m) => JSON.parse(m[1]!) as Wake);

/** A stand-in for an agent, but like a real one it opens every task or post it was woken for, at the latest at the end of
 *  its turn. The host gives a wake that nobody looked at to the agent once more, which most tests are not about. */
export function opensWakes(adapter: Adapter): Adapter {
  return { async run(t) {
    const open = (w: Wake) => w.task ? "factory_task " + w.task : "factory_board " + w.post;
    const opened = new Set<string>(), woken = t.wake ? wakesIn(t.prompt).slice(-1) : [];
    const watched: Attempt = { ...t,
      call: (c, ...more) => {
        const input = c.input as { task?: number; post?: number } | undefined;
        opened.add(c.tool + " " + (input?.task ?? input?.post));
        return t.call(c, ...more);
      },
      ...(t.previewSteering ? { previewSteering: () => {
        const batch = t.previewSteering!();
        return batch && { ...batch, accept: () => { woken.push(...wakesIn(batch.text)); return batch.accept(); } };
      } } : {}) };
    const end = await adapter.run(watched);
    if (end.outcome === "end") for (const wake of woken) {
      if (!wake.task && !wake.post || opened.has(open(wake))) continue;
      opened.add(open(wake));
      await t.call({ id: crypto.randomUUID(), tool: open(wake).split(" ")[0]!, input: wake.task ? { task: wake.task } : { post: wake.post } });
    }
    return end;
  } };
}
