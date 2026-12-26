/**
 * End-to-end test against the real pi runtime: a local HTTP server pretends to
 * be an OpenAI-compatible vision model, records every request body and answers
 * with a minimal SSE stream. We then drive an AgentSession through the SDK with
 * the extension loaded and inspect what actually left the building.
 *
 * Requires `npm install` (devDependency @earendil-works/pi-coding-agent).
 */
import assert from "node:assert/strict";
import { placeholderText } from "../prune.ts";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const EXTENSION = new URL("../index.ts", import.meta.url).pathname;
/** A valid 1x1 PNG — pi validates image bytes before attaching them. */
const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const IMG = (_name: string) => ({ type: "image" as const, data: PNG_1X1, mimeType: "image/png" });

type Recorded = { images: number; texts: string[] };
const recorded: Recorded[] = [];
let server: http.Server;
let baseUrl = "";
let tmp = "";
let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;

/** OpenAI-compatible streaming response: one content delta, then finish_reason. */
function sse(res: http.ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock-vision",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  res.write(chunk({ role: "assistant", content: "ok" }, null));
  res.write(chunk({}, "stop"));
  res.write("data: [DONE]\n\n");
  res.end();
}

function summarize(payload: unknown): Recorded {
  const out: Recorded = { images: 0, texts: [] };
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === "object") {
      const type = (node as { type?: unknown }).type;
      if (type === "image_url") out.images++;
      if (type === "text") out.texts.push((node as { text: string }).text);
      Object.values(node).forEach(walk);
    }
  };
  walk(payload);
  return out;
}

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      recorded.push(summarize(JSON.parse(body)));
      sse(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  baseUrl = `http://127.0.0.1:${address.port}`;
  tmp = mkdtempSync(join(tmpdir(), "pi-image-prune-"));

  const modelRuntime = await ModelRuntime.create({ authPath: join(tmp, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerProvider("mock", {
    baseUrl,
    apiKey: "test-key",
    api: "openai-completions",
    models: [
      {
        id: "mock-vision",
        name: "Mock Vision",
        input: ["text", "image"],
        reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 1024,
      },
    ],
  });
  await modelRuntime.setRuntimeApiKey("mock", "test-key");
  const model = modelRuntime.getModel("mock", "mock-vision");
  if (!model) throw new Error("mock model not found");

  const agentDir = join(tmp, "agent");
  const resourceLoader = new DefaultResourceLoader({ cwd: tmp, agentDir, additionalExtensionPaths: [EXTENSION] });
  await resourceLoader.reload();
  const errors = resourceLoader.getExtensions().errors;
  assert.deepEqual(errors, [], "extension must load without errors");

  const settingsManager = SettingsManager.inMemory({ imagePrune: { maxImages: 2 } } as unknown as Parameters<typeof SettingsManager.inMemory>[0]);
  ({ session } = await createAgentSession({
    cwd: tmp,
    agentDir,
    model,
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(tmp),
    settingsManager,
    tools: [],
  }));
});

after(async () => {
  session?.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

test("extension is registered", async () => {
  assert.ok(session);
});

test("only the last 2 images reach the provider; older ones become placeholders", async () => {
  assert.ok(session);
  await session.prompt("first", { images: [IMG("A")] });
  await session.prompt("second", { images: [IMG("B")] });
  await session.prompt("third", { images: [IMG("C")] });
  await session.prompt("fourth");
  await session.prompt("fifth", { images: [IMG("D")] });

  // One provider request per prompt (no tools, so no follow-up round trips).
  assert.equal(recorded.length, 5, `unexpected number of provider requests: ${recorded.length}`);
  assert.deepEqual(
    recorded.map((r) => r.images),
    [1, 2, 2, 2, 2],
  );

  const placeholder = placeholderText(2);
  // Third request: A is the oldest of 3 images → pruned; B and C remain.
  assert.deepEqual(recorded[2]!.texts, ["first", placeholder, "second", "third"]);
  // Fourth request (no new image): identical to the third — prefix stays cacheable.
  assert.deepEqual(recorded[3]!.texts, ["first", placeholder, "second", "third", "fourth"]);
  // Fifth request: D arrives, so B is pruned as well; C and D remain.
  assert.deepEqual(recorded[4]!.texts, ["first", placeholder, "second", placeholder, "third", "fourth", "fifth"]);
});

test("/image-prune <n>, off and reset override the settings for the session", async () => {
  assert.ok(session);
  await session.prompt("/image-prune 1"); // handled by the extension, no provider request
  assert.equal(recorded.length, 5, "commands must not reach the provider");

  // 5 images in the history (A–E after this prompt), limit 1 → only E is sent.
  await session.prompt("sixth", { images: [IMG("E")] });
  assert.equal(recorded.length, 6);
  assert.equal(recorded[5]!.images, 1);
  assert.equal(recorded[5]!.texts.filter((t) => t.includes("only the 1 most recent")).length, 4);

  await session.prompt("/image-prune off");
  await session.prompt("seventh", { images: [IMG("F")] });
  assert.equal(recorded.length, 7);
  assert.equal(recorded[6]!.images, 6, "off: every image in the history is sent");
  assert.equal(recorded[6]!.texts.filter((t) => t.includes("omitted")).length, 0);

  await session.prompt("/image-prune reset");
  await session.prompt("eighth");
  assert.equal(recorded.length, 8);
  assert.equal(recorded[7]!.images, 2, "reset: back to the settings limit of 2");
});

test("the session history on disk/in memory keeps every image", () => {
  assert.ok(session);
  const entries = session.sessionManager.getBranch();
  const images = entries
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: { content: unknown } }).message.content)
    .flatMap((c) => (Array.isArray(c) ? c.filter((b) => (b as { type: string }).type === "image") : []));
  assert.equal(images.length, 6, "session must still hold A–F");
});
