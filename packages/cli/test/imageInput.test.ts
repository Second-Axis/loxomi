import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  AgentLoop, CapabilityBroker, FakeProvider, imageAttachment, Ledger, MAX_IMAGE_BYTES,
  parseImages, WorkspaceManager, type ProviderRequest,
} from "@secondaxis/core";
import { claudeUserContent, codexTurnInput, toAnthropicPayload, toConverseInput, toOpenAiPayload } from "@secondaxis/providers";
import { HarnessServer } from "@secondaxis/server";
import { sendMessage, streamMessage } from "../src/attach";
import { commandsFor } from "../src/commands";
import { insertDrop, parseImageLine, pickerPrompt, prepareInput, readImage } from "../src/imageInput";
import { PasteDecoder } from "../src/paste";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const bytes = Buffer.from(data, "base64");
const png = imageAttachment(bytes);

test("Finder drops preserve quoted, escaped, Unicode and file URL paths plus a caption", () => {
  for (const mode of ["chat", "attach"] as const)
    expect(commandsFor(mode).some((c) => c.name === "image")).toBe(true);
  const screenshot = "/Users/example/Desktop/Screen Shot at 5.44.10 PM.png";
  for (const path of [
    screenshot, "'" + screenshot + "'", '"' + screenshot + '"',
    "/Users/example/Desktop/Screen\\ Shot\\ at\\ 5.44.10 PM.png",
    "file:///Users/example/Desktop/Screen%20Shot%20at%205.44.10%E2%80%AFPM.png",
  ]) {
    expect(parseImageLine(path + " compare this")).toEqual({ paths: [screenshot], caption: "compare this" });
  }
  expect(parseImageLine("/image '~/picture one.jpg' /tmp/ok.WEBP details")).toEqual({
    paths: [join(homedir(), "picture one.jpg"), "/tmp/ok.WEBP"], caption: "details",
  });
  expect(insertDrop("look here", "'/tmp/a b.png' ")).toBe("'/tmp/a b.png' look here");
  expect(insertDrop("", "/tmp/screen.png")).toBe("/tmp/screen.png ");
  expect(insertDrop("/tmp/screen.png ", '"/tmp/b c.png"')).toBe('/tmp/screen.png "/tmp/b c.png" ');
  expect(prepareInput("/tmp/ok.png", true, () => png)).toEqual({ text: "[Image 1]", images: [png] });
});

test("the picker displays editable paths and additional drops stay before the caption", () => {
  const path = "/Users/example/Aakash's \"before\" shot \\ 1.png";
  const first = pickerPrompt(path);
  expect(first).toContain("Aakash's");
  expect(parseImageLine(first)).toEqual({ paths: [path], caption: "" });
  const second = insertDrop(first + "compare the two", "'/tmp/after 2.png' ");
  expect(parseImageLine(second!)).toEqual({ paths: [path, "/tmp/after 2.png"], caption: "compare the two" });
  expect(insertDrop("/image ", "/tmp/first.png")).toBe("/image /tmp/first.png ");
  expect(insertDrop("/steer test", "/tmp/secret.png")).toBeUndefined();
  expect(() => pickerPrompt("/tmp/control\nname.png")).toThrow();
});

test("never run a command, follow a remote URL or import from piped input", () => {
  const noRead = () => { throw Error("unexpected file read"); };
  for (const line of ["/steer /tmp/private.png", "please inspect /tmp/a.png", "https://example.test/a.png", "/help"]) {
    expect(prepareInput(line, true, noRead)).toEqual({ text: line, images: [] });
  }
  expect(prepareInput("/tmp/a.png", false, noRead).images).toEqual([]);
  expect(() => parseImageLine("file://remote.test/private.png")).toThrow();
  expect(() => parseImageLine("/image /tmp/a.pdf")).toThrow();
  expect(() => parseImageLine("/a.png /b.png /c.png /d.png /e.png")).toThrow();
  expect(parseImageLine("'/tmp/$(echo no).png'").paths).toEqual(["/tmp/$(echo no).png"]);
  expect(() => readImage(import.meta.path)).toThrow("PNG");
});

test("split paste markers keep paths and pasted control keys literal, while actual Enter remains a key", () => {
  const decoder = new PasteDecoder();
  const parts = ["\x1b", "[20", "0~/Users/me/Scr", "een\\ Shot.png\r\n\x03", "\x1b[20", "1~\r"]
    .flatMap((chunk) => decoder.push(chunk));
  expect(parts).toEqual([{ paste: true, text: "/Users/me/Screen\\ Shot.png\n" }, { paste: false, text: "\r" }]);
  expect(decoder.push("\x1b[A")).toEqual([{ paste: false, text: "\x1b[A" }]);
  expect(decoder.push("\x1b")).toEqual([]);
  expect(decoder.push("", true)).toEqual([{ paste: false, text: "\x1b" }]);
});

test("the host accepts bounded image data only and never opens a client path", () => {
  expect(parseImages([{ ...png, path: "/tmp/not-shared" }])).toEqual([png]);
  expect(() => parseImages([{ path: "/tmp/private.png" }])).toThrow();
  expect(() => parseImages([{ ...png, data: data + "!" }])).toThrow();
  expect(() => parseImages([{ ...png, mediaType: "image/jpeg" }])).toThrow();
  expect(() => parseImages(Array(5).fill(png))).toThrow();
  expect(() => imageAttachment(Buffer.from("not a png"))).toThrow();
  expect(() => imageAttachment(Buffer.alloc(MAX_IMAGE_BYTES + 1))).toThrow("5 MiB");
});

test("Claude Code and Codex input encoders keep images in order without transmitting local paths", () => {
  const jpeg = imageAttachment(Buffer.from("ffd8ffd9", "hex"));
  const { text, images } = prepareInput("/tmp/private.png /tmp/other.jpg compare", true,
    path => path.endsWith(".png") ? png : jpeg);
  expect(text).toBe("[Image 1] [Image 2] compare");
  expect(claudeUserContent(text, images)).toEqual([
    { type: "image", source: { type: "base64", media_type: "image/png", data } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg.data } },
    { type: "text", text },
  ]);
  expect(codexTurnInput(text, images)).toEqual([
    { type: "text", text, text_elements: [] },
    { type: "image", url: "data:image/png;base64," + data },
    { type: "image", url: "data:image/jpeg;base64," + jpeg.data },
  ]);
  expect(claudeUserContent("next")).toEqual([{ type: "text", text: "next" }]);
  expect(codexTurnInput("next")).toEqual([{ type: "text", text: "next", text_elements: [] }]);
});

test("provider payloads carry image bytes and caption, with plain text unchanged", () => {
  const req: ProviderRequest = {
    messages: [{ role: "user", text: "describe", images: [png] }], tools: [], system: "",
  };
  expect(toAnthropicPayload(req, "model", 4096).messages[0]?.content[0]).toMatchObject({
    type: "image", source: { type: "base64", media_type: "image/png", data },
  });
  expect(toOpenAiPayload(req, "model", 4096).messages[1]?.content).toEqual([
    { type: "text", text: "describe" },
    { type: "image_url", image_url: { url: "data:image/png;base64," + data } },
  ]);
  expect(toConverseInput(req, "model", 4096).messages[0]?.content[0]).toEqual({
    image: { format: "png", source: { bytes } },
  });
});

for (const fork of [false, true]) test((fork ? "branch" : "main") + " attaches a queued screenshot only to its turn", async () => {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const owner = { kind: "user", id: "owner" } as const;
  const model = new FakeProvider([
    FakeProvider.toolCall("pause", "pause", {}), FakeProvider.toolCall("again", "pause", {}),
    FakeProvider.text("done"), FakeProvider.text("other turn"),
  ]);
  let resume!: () => void, started!: () => void;
  const waiting = new Promise<void>((r) => { resume = r; });
  const ready = new Promise<void>((r) => { started = r; });
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop: (id, l, broker) => new AgentLoop({
      sessionId: id, ledger: l, broker, provider: model, agent: { kind: "agent", id: "main" },
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected file access"); }),
      tools: [{
        spec: { name: "pause", inputSchema: {}, description: "wait" }, grounded: false,
        capability: () => null, run: async () => { started(); await waiting; return "ok"; },
      }],
    }),
  });
  server.adopt(sessionId);
  const client = { base: "http://localhost", token: server.ownerToken, sessionId, me: owner, role: "owner" };
  const route = async (url: RequestInfo | URL, init?: RequestInit) => {
    const response = await server["route"](new Request(url, init), { upgrade: () => false });
    if (!response) throw Error("unexpected upgrade");
    return response;
  };
  const http = spyOn(globalThis, "fetch").mockImplementation(Object.assign(route, { preconnect() {} }));
  try {
    const path = client.base + "/session/" + sessionId;
    const post = (suffix: string, body: object) => route(path + suffix, {
      method: "POST", headers: { authorization: "Bearer " + client.token }, body: JSON.stringify(body),
    });
    expect((await post("/images", { text: "bad", images: [{ path: "/tmp/private.png" }] })).status).toBe(400);
    const stream = fork ? (await (await post("/branch", { task: "compare" })).json() as { streamId: string }).streamId : "main";
    const run = server.submit(sessionId, owner, "initial", stream);
    await ready;
    const { text, images } = prepareInput("'/tmp/private screenshot.png' see this", true, () => png);
    const ack = fork ? await streamMessage(client, stream, text, images) : await sendMessage(client, text, images);
    expect(ack.queued).toBe(true);
    expect(() => server.submit(sessionId, owner, "excess", stream, Array(4).fill(png))).toThrow("queued images");
    const suffix = fork ? "/stream/" + stream + "/images" : "/images";
    expect((await post(suffix, { text: "excess", images: Array(4).fill(png) })).status).toBe(429);
    resume();
    await run.done;
    await server.submit(sessionId, owner, "next", stream).done;
    const requests = model.requests.map((r) => r.messages.flatMap((m) => m.images ?? []));
    expect(requests).toEqual([[], [png], [png], []]);
    const history = JSON.stringify(ledger.events(sessionId));
    expect(history).toContain("[Image 1] see this");
    expect(history).not.toContain("private screenshot");
    expect(history).not.toContain(data);
  } finally {
    resume();
    http.mockRestore();
    ledger.close();
  }
});
