const start = "\x1b[200~";
const end = "\x1b[201~";

export type InputPart = { paste: boolean; text: string };

/** Bracketed paste markers can straddle stdin chunks. Paste bodies are
 * inserted as literal text, never interpreted as Enter, Esc or shortcuts. */
export class PasteDecoder {
  private pending = "";
  private pasting = false;

  get incompleteKey() { return !!this.pending && !this.pasting; }

  push(chunk: string, flush = false): InputPart[] {
    const parts: InputPart[] = [];
    this.pending += chunk;
    while (this.pending) {
      if (this.pasting) {
        const stop = this.pending.indexOf(end);
        if (stop < 0) break;
        const text = this.pending.slice(0, stop).replace(/\r\n?/g, "\n")
          .replace(/\t/g, " ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
        parts.push({ paste: true, text });
        this.pending = this.pending.slice(stop + end.length);
        this.pasting = false;
      } else {
        const begin = this.pending.indexOf(start);
        if (begin < 0) {
          const esc = this.pending.lastIndexOf("\x1b");
          const split = !flush && esc >= 0 && start.startsWith(this.pending.slice(esc))
            ? esc : this.pending.length;
          if (split) parts.push({ paste: false, text: this.pending.slice(0, split) });
          this.pending = this.pending.slice(split);
          break;
        }
        if (begin) parts.push({ paste: false, text: this.pending.slice(0, begin) });
        this.pending = this.pending.slice(begin + start.length);
        this.pasting = true;
      }
    }
    return parts;
  }
}
