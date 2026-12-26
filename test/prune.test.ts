import assert from "node:assert/strict";
import { test } from "node:test";
import { countImages, normalizeLimit, placeholderText, pruneImages, type MessageLike } from "../prune.ts";

const img = (name: string) => ({ type: "image" as const, data: `base64:${name}`, mimeType: "image/png" });
const txt = (text: string) => ({ type: "text" as const, text });
const user = (...content: Array<ReturnType<typeof img> | ReturnType<typeof txt>>): MessageLike => ({ role: "user", content });
const assistant = (text: string): MessageLike => ({ role: "assistant", content: [txt(text)] });
const toolResult = (...content: Array<ReturnType<typeof img> | ReturnType<typeof txt>>): MessageLike => ({
  role: "toolResult",
  toolName: "read",
  content,
});
const imagesOf = (messages: MessageLike[]): string[] =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "image").map((b) => b.data.replace(/^base64:/, "")) : []));
const textsOf = (messages: MessageLike[]): string[] =>
  messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "text").map((b) => b.text) : []));

test("no pruning when the history has at most maxImages images — returns the same array", () => {
  const messages = [user(img("a")), assistant("ok"), user(img("b"), img("c"))];
  const result = pruneImages(messages, { maxImages: 3 });
  assert.equal(result.messages, messages);
  assert.equal(result.prunedCount, 0);
  assert.equal(result.keptCount, 3);
  assert.equal(result.totalImages, 3);
});

test("keeps only the most recent N images across user, toolResult and custom messages", () => {
  const messages = [
    user(img("1"), img("2")),
    assistant("seen"),
    toolResult(img("3")),
    { role: "custom", customType: "x", content: [img("4")] },
    user(img("5"), img("6")),
    assistant("done"),
  ];
  const result = pruneImages(messages, { maxImages: 3 });
  assert.deepEqual(imagesOf(result.messages), ["4", "5", "6"]);
  assert.equal(result.totalImages, 6);
  assert.equal(result.prunedCount, 3);
  assert.equal(result.keptCount, 3);
  assert.equal(countImages(result.messages), 3);
});

test("pruned images become text placeholders in place; other blocks are untouched", () => {
  const before = txt("look at this");
  const after = txt("and this");
  const messages = [user(before, img("old"), after), user(img("new"))];
  const [first] = pruneImages(messages, { maxImages: 1 }).messages;
  assert.deepEqual((first!.content as unknown[]).map((b) => (b as { type: string }).type), ["text", "text", "text"]);
  // The original blocks are reused by reference, the image is replaced.
  assert.equal((first!.content as unknown[])[0], before);
  assert.equal((first!.content as unknown[])[2], after);
  assert.match(textsOf([first!])[1]!, /image omitted.*only the 1 most recent images are kept/);
});

test("input messages are never mutated and untouched messages keep their identity", () => {
  const untouched = user(img("newest"));
  const touched = user(img("old"));
  const messages: MessageLike[] = [touched, assistant("hi"), untouched];
  const snapshot = structuredClone(messages);
  const result = pruneImages(messages, { maxImages: 1 });
  assert.deepEqual(messages, snapshot, "input must not be mutated");
  assert.notEqual(result.messages[0], touched, "message that lost an image is cloned");
  assert.equal(result.messages[1], messages[1]);
  assert.equal(result.messages[2], untouched);
  assert.equal(result.messages.length, messages.length);
});

test("consecutive pruned images collapse into one placeholder with a count", () => {
  const messages = [toolResult(img("a"), img("b"), img("c"), txt("log line"), img("d")), user(img("e"))];
  const [first] = pruneImages(messages, { maxImages: 2 }).messages;
  const texts = (first!.content as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === "text")
    .map((b) => b.text);
  assert.deepEqual(texts, [
    "[3 images omitted: this conversation exceeds the model's image limit; only the 2 most recent images are kept]",
    "log line",
  ]);
  // Image d and e are the two most recent and survive.
  assert.deepEqual(imagesOf([first!]), ["d"]);
  assert.deepEqual(imagesOf(pruneImages(messages, { maxImages: 2 }).messages), ["d", "e"]);
});

test("a message that only contained an image is left with a placeholder, never empty content", () => {
  const messages = [user(img("only")), user(img("newer"))];
  const result = pruneImages(messages, { maxImages: 1 });
  assert.equal(result.messages.length, 2);
  assert.equal(Array.isArray(result.messages[0]!.content), true);
  assert.equal((result.messages[0]!.content as unknown[]).length, 1);
  assert.deepEqual(result.messages[0]!.content, [txt(placeholderText(1))]);
});

test("maxImages = 0 prunes every image and the placeholder says so", () => {
  const messages = [user(img("a")), user(txt("hi"), img("b"))];
  const result = pruneImages(messages, { maxImages: 0 });
  assert.equal(countImages(result.messages), 0);
  assert.equal(result.prunedCount, 2);
  assert.match(textsOf(result.messages)[0]!, /no images are kept/);
  // A text block is never pruned.
  assert.ok(textsOf(result.messages).includes("hi"));
});

test("disabled (Infinity / 'off') leaves the history alone", () => {
  const messages = [user(img("a")), user(img("b"))];
  assert.equal(pruneImages(messages, { maxImages: Infinity }).messages, messages);
  assert.equal(pruneImages(messages, { maxImages: normalizeLimit("off") }).messages, messages);
  assert.equal(pruneImages(messages, { maxImages: normalizeLimit("bogus") }).messages, messages);
});

test("watermark mode: pruneTo keeps the prefix stable between prunes", () => {
  let messages: MessageLike[] = [user(img("1")), user(img("2")), user(img("3")), user(img("4"))];
  // At or below the cap nothing changes.
  assert.equal(pruneImages(messages, { maxImages: 4, pruneTo: 2 }).messages, messages);

  // 5th image exceeds the cap → prune down to the watermark (2), not to 4.
  messages = [...messages, user(img("5"))];
  let result = pruneImages(messages, { maxImages: 4, pruneTo: 2 });
  assert.deepEqual(imagesOf(result.messages), ["4", "5"]);
  assert.equal(result.prunedCount, 3);

  // Images 6 and 7 are within the cap again → the already-pruned prefix (and
  // therefore the provider prompt cache) is left untouched.
  messages = [...result.messages, user(img("6")), user(img("7"))];
  result = pruneImages(messages, { maxImages: 4, pruneTo: 2 });
  assert.equal(result.messages, messages);
  assert.deepEqual(imagesOf(result.messages), ["4", "5", "6", "7"]);

  // 8th image → prune 4, 5, 6 down to 7 and 8.
  messages = [...messages, user(img("8"))];
  result = pruneImages(messages, { maxImages: 4, pruneTo: 2 });
  assert.deepEqual(imagesOf(result.messages), ["7", "8"]);
});

test("pruneTo >= maxImages behaves like strict mode", () => {
  const messages = [user(img("1")), user(img("2")), user(img("3"))];
  assert.deepEqual(imagesOf(pruneImages(messages, { maxImages: 2, pruneTo: 2 }).messages), ["2", "3"]);
  assert.deepEqual(imagesOf(pruneImages(messages, { maxImages: 2, pruneTo: 5 }).messages), ["2", "3"]);
});

test("messages with string content or without images are passed through by reference", () => {
  const plain: MessageLike = { role: "user", content: "hello" };
  const assistantMsg: MessageLike = { role: "assistant", content: [txt("hi")] };
  const messages: MessageLike[] = [plain, assistantMsg, user(img("a"), img("b")), user(img("c"))];
  const result = pruneImages(messages, { maxImages: 2 });
  assert.equal(result.messages[0], plain);
  assert.equal(result.messages[1], assistantMsg);
  assert.equal(result.messages[3], messages[3]);
  assert.notEqual(result.messages[2], messages[2]);
});

test("pruning is deterministic: the same input yields structurally identical output", () => {
  const messages: MessageLike[] = [user(img("1")), toolResult(img("2"), img("3")), user(img("4")), user(img("5"), img("6"))];
  const a = pruneImages(structuredClone(messages), { maxImages: 2 });
  const b = pruneImages(structuredClone(messages), { maxImages: 2 });
  assert.deepEqual(a.messages, b.messages);
  assert.equal(a.prunedCount, 4);
});

test("normalizeLimit accepts numbers and numeric strings, rejects junk as disabled", () => {
  assert.equal(normalizeLimit(20), 20);
  assert.equal(normalizeLimit(3.9), 3);
  assert.equal(normalizeLimit(" 20 "), 20);
  assert.equal(normalizeLimit("off"), Infinity);
  assert.equal(normalizeLimit(""), Infinity);
  assert.equal(normalizeLimit(-1), Infinity);
  assert.equal(normalizeLimit("abc"), Infinity);
  assert.equal(normalizeLimit(undefined), Infinity);
  assert.equal(normalizeLimit(null), Infinity);
});

test("placeholder wording", () => {
  assert.equal(placeholderText(20), "[image omitted: this conversation exceeds the model's image limit; only the 20 most recent images are kept]");
  assert.equal(placeholderText(0), "[image omitted: this conversation exceeds the model's image limit; no images are kept]");
  assert.equal(placeholderText(5, 3), "[3 images omitted: this conversation exceeds the model's image limit; only the 5 most recent images are kept]");
});
