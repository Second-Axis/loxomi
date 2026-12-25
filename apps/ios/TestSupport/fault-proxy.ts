// Stands between the app and a test host and breaks uploads on purpose, for the image retry test:
//   the 1st message with images  -> read slowly, then the connection is cut halfway; the host never sees it
//   the 2nd                      -> reaches the host, but its answer is cut; the host has it, the app doesn't know
//   from the 3rd on, and all else -> passed on
// With --seconds <n>, for the folding phone test, nothing breaks. A message with images takes that long to pass.
//
//   bun apps/ios/TestSupport/fault-proxy.ts --to http://127.0.0.1:4611 --port 4621
import { createServer, request } from "node:http";

const arg = (name: string) => process.argv[process.argv.indexOf("--" + name) + 1]!;
const to = new URL(arg("to"));
const seconds = process.argv.includes("--seconds") ? Number(arg("seconds")) : 0;
let uploads = 0;
createServer((req, res) => {
  const total = Number(req.headers["content-length"] ?? 0);
  // Only a message with images is this large.
  const upload = req.method === "POST" && total > 50_000 ? ++uploads : 0;
  const cut = () => req.socket.destroy();
  const chunks: Buffer[] = [];
  let got = 0;
  req.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    got += chunk.length;
    if (!upload || (!seconds && upload !== 1)) return;
    if (!seconds && got > total / 2) { console.log("upload 1: cut after " + got + " of " + total + " bytes"); setTimeout(cut, 1500); req.pause(); return; }
    req.pause();
    setTimeout(() => req.resume(), seconds ? seconds * 1000 * chunk.length / total : 150);
  });
  req.on("end", () => {
    const out = request({ host: to.hostname, port: to.port, path: req.url, method: req.method, headers: { ...req.headers, host: to.host } }, (answer) => {
      if (upload) console.log("upload " + upload + ": the host answered " + answer.statusCode + (upload === 2 && !seconds ? ", answer cut" : ""));
      if (upload === 2 && !seconds) { cut(); return; }
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    out.on("error", cut);
    res.on("close", () => out.destroy());
    out.end(Buffer.concat(chunks));
  });
  req.on("error", () => {});
}).listen(Number(arg("port")), "127.0.0.1", () => console.log("Fault proxy ready"));
