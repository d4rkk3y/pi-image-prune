/**
 * Pure pruning logic for pi-image-prune.
 *
 * No runtime imports from pi on purpose: this module is exercised directly by
 * `node --test` (Node >= 22.18 strips types natively) and only depends on the
 * *shape* of pi messages:
 *
 *   { role: "user" | "toolResult" | "custom" | ..., content: string | Block[] }
 *
 * where an image block is `{ type: "image", data: <base64>, mimeType: string }`.
 */

/** Any message whose `content` may carry image blocks (other fields are preserved). */
export interface MessageLike {
  role?: string;
  content?: unknown;
  [key: string]: unknown;
}

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

export interface TextBlock {
  type: "text";
  text: string;
}

export type ContentBlock = ImageBlock | TextBlock | { type: string; [key: string]: unknown };

export interface PruneOptions {
  /**
   * Hard cap on the number of image blocks sent to the model. Must be a
   * non-negative integer, or `Infinity` (which disables pruning entirely).
   */
  maxImages: number;
  /**
   * Optional watermark. When the cap is exceeded, prune down to this many
   * images instead of exactly `maxImages`. Only has an effect when
   * `0 <= pruneTo < maxImages`.
   *
   * Why: every prune rewrites an old message, which invalidates the provider's
   * prompt cache from that message onward. With strict pruning the prefix
   * changes each time a new image arrives; with a watermark it only changes
   * every `maxImages - pruneTo` images.
   */
  pruneTo?: number;
}

export interface PruneResult<T extends MessageLike> {
  /** The (possibly) pruned messages. Same array instance when nothing changed. */
  messages: T[];
  /** Number of image blocks found in the input. */
  totalImages: number;
  /** Number of image blocks replaced with placeholders. */
  prunedCount: number;
  /** Number of image blocks kept. */
  keptCount: number;
}

/** Normalizes a user-supplied limit. Returns `Infinity` for invalid/off values. */
export function normalizeLimit(value: unknown): number {
  if (typeof value === "number") {
    if (Number.isNaN(value) || value < 0) return Infinity;
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "" || trimmed === "off" || trimmed === "disabled" || trimmed === "none" || trimmed === "infinity") return Infinity;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return Infinity;
    return Math.floor(parsed);
  }
  return Infinity;
}

export function isImageBlock(block: unknown): block is ImageBlock {
  return (
    typeof block === "object" &&
    block !== null &&
    (block as { type?: unknown }).type === "image" &&
    typeof (block as { data?: unknown }).data === "string"
  );
}

/** Counts image blocks across all messages. */
export function countImages<T extends MessageLike>(messages: T[]): number {
  let total = 0;
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) if (isImageBlock(block)) total++;
    }
  }
  return total;
}

/** Text that replaces a pruned image so the model knows an image used to be here. */
export function placeholderText(keep: number, count = 1): string {
  const noun = count > 1 ? `${count} images` : "image";
  const kept = keep > 0 ? `only the ${keep} most recent images are kept` : "no images are kept";
  return `[${noun} omitted: this conversation exceeds the model's image limit; ${kept}]`;
}

/**
 * Keeps only the most recent `keep` images across the whole history and
 * replaces every older image block with a short text placeholder.
 *
 * Properties:
 *  - Never mutates the input; only messages that lose an image are cloned.
 *  - Returns the *same* array when no pruning is needed (keeps the prefix
 *    byte-identical for prompt caching).
 *  - Never removes messages or leaves a message with empty content, so the
 *    user/assistant/toolResult structure the API expects stays intact.
 *  - Collapses consecutive pruned images into one placeholder with a count.
 *
 * @param keep how many of the most recent images to keep (0 = prune all)
 */
export function pruneImages<T extends MessageLike>(messages: T[], options: PruneOptions): PruneResult<T> {
  const maxImages = normalizeLimit(options.maxImages);
  const pruneTo = options.pruneTo === undefined ? undefined : normalizeLimit(options.pruneTo);
  const keep = pruneTo !== undefined && pruneTo < maxImages ? pruneTo : maxImages;

  // Pass 1: locate every image block in order.
  const locations: Array<{ msgIndex: number; blockIndex: number }> = [];
  messages.forEach((msg, msgIndex) => {
    if (Array.isArray(msg.content)) {
      msg.content.forEach((block, blockIndex) => {
        if (isImageBlock(block)) locations.push({ msgIndex, blockIndex });
      });
    }
  });

  const totalImages = locations.length;
  const prunedCount = totalImages > maxImages ? totalImages - keep : 0;
  if (prunedCount === 0) {
    return { messages, totalImages, prunedCount: 0, keptCount: totalImages };
  }

  // Pass 2: rebuild only the messages that lose at least one image.
  const prunedByMessage = new Map<number, Set<number>>();
  for (let i = 0; i < prunedCount; i++) {
    const { msgIndex, blockIndex } = locations[i];
    let set = prunedByMessage.get(msgIndex);
    if (!set) {
      set = new Set();
      prunedByMessage.set(msgIndex, set);
    }
    set.add(blockIndex);
  }

  const prunedMessages = messages.map((msg, msgIndex) => {
    const prunedBlocks = prunedByMessage.get(msgIndex);
    if (!prunedBlocks) return msg; // untouched → same reference

    const content = msg.content as ContentBlock[];
    const newContent: ContentBlock[] = [];
    let run = 0; // consecutive pruned images collapsed into one placeholder

    for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
      if (prunedBlocks.has(blockIndex)) {
        run++;
        if (run > 1) {
          // Consecutive pruned images → one placeholder (the previous block is
          // the placeholder we pushed for run === 1, nothing else can follow it
          // while `run` keeps increasing).
          (newContent[newContent.length - 1] as TextBlock).text = placeholderText(keep, run);
        } else {
          newContent.push({ type: "text", text: placeholderText(keep, 1) });
        }
      } else {
        run = 0;
        newContent.push(content[blockIndex]);
      }
    }

    return { ...msg, content: newContent };
  });

  return { messages: prunedMessages, totalImages, prunedCount, keptCount: totalImages - prunedCount };
}
