/**
 * pi-image-prune — keep only the most recent N images in the conversation
 * history before it is sent to the model.
 *
 * Some provider APIs reject requests that carry more than a fixed number of
 * images (e.g. Azure OpenAI GPT-4o: "Too many images in request. Max is 20.").
 * pi re-sends the whole history on every turn, including every image the
 * `read` tool or the user ever supplied, so long vision-heavy sessions hit
 * that wall. This extension hooks the `context` event, counts image blocks
 * across the history and replaces every image older than the newest N with
 * a short text placeholder. Session files are never modified — only the
 * payload sent to the provider changes.
 *
 * Configuration (highest priority first):
 *   1. `/image-prune <n|off|reset>`   — override for this session
 *   2. `--max-images <n>`             — CLI flag
 *   3. settings.json → "imagePrune".models["provider/model" | "provider/*"]
 *   4. settings.json → "imagePrune".maxImages (default cap, falls back to 20)
 *
 * Example settings.json:
 *   {
 *     "imagePrune": {
 *       "maxImages": 20,
 *       "pruneTo": 10,                          // optional, see prune.ts
 *       "models": { "anthropic/*": 100, "azure/gpt-4o": { "maxImages": 20 } }
 *     }
 *   }
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { countImages, normalizeLimit, pruneImages, type MessageLike } from "./prune.ts";

const FLAG = "max-images";
const SETTING_KEY = "imagePrune";
const COMMAND = "image-prune";
const STATUS_KEY = "image-prune";
const DEFAULT_MAX_IMAGES = 20;

type ModelRule = number | string | { maxImages?: number | string; pruneTo?: number | string };

interface Settings {
  maxImages?: unknown;
  pruneTo?: unknown;
  models?: Record<string, ModelRule>;
}

interface ResolvedConfig {
  maxImages: number;
  pruneTo?: number;
  source: string;
}

export default function imagePrune(pi: ExtensionAPI): void {
  /** Set by `/image-prune <n|off>`; cleared by `/image-prune reset`. */
  let sessionOverride: { maxImages: number; pruneTo?: number } | undefined;
  let lastPrune: { total: number; pruned: number } | undefined;

  const readSettings = (): Settings => {
    const raw = (pi.getSettings() as Record<string, unknown>)[SETTING_KEY];
    return typeof raw === "object" && raw !== null ? (raw as Settings) : {};
  };

  const applyRule = (rule: ModelRule | undefined, source: string): ResolvedConfig | undefined => {
    if (typeof rule === "number" || typeof rule === "string") return { maxImages: normalizeLimit(rule), source };
    if (rule && typeof rule === "object") {
      return {
        maxImages: rule.maxImages === undefined ? DEFAULT_MAX_IMAGES : normalizeLimit(rule.maxImages),
        pruneTo: rule.pruneTo === undefined ? undefined : normalizeLimit(rule.pruneTo),
        source,
      };
    }
    return undefined;
  };

  /** Figures out which limit applies to the model the request is about to use. */
  const resolveConfig = (ctx: ExtensionContext): ResolvedConfig => {
    if (sessionOverride) return { ...sessionOverride, source: `/${COMMAND}` };

    const flag = pi.getFlag(FLAG);
    if (flag !== undefined && flag !== false && `${flag}`.trim() !== "") {
      return { maxImages: normalizeLimit(flag), source: `--${FLAG}` };
    }

    const settings = readSettings();
    const model = ctx.model as { provider?: string; id?: string } | undefined;
    if (model && settings.models) {
      const exact = model.provider && model.id ? `${model.provider}/${model.id}` : undefined;
      const wildcard = model.provider ? `${model.provider}/*` : undefined;
      if (exact && settings.models[exact] !== undefined) {
        return applyRule(settings.models[exact], `${SETTING_KEY}.models["${exact}"]`) ?? { maxImages: DEFAULT_MAX_IMAGES, source: "default" };
      }
      if (wildcard && settings.models[wildcard] !== undefined) {
        return applyRule(settings.models[wildcard], `${SETTING_KEY}.models["${wildcard}"]`) ?? { maxImages: DEFAULT_MAX_IMAGES, source: "default" };
      }
    }

    if (settings.maxImages !== undefined) {
      return {
        maxImages: normalizeLimit(settings.maxImages),
        pruneTo: settings.pruneTo === undefined ? undefined : normalizeLimit(settings.pruneTo),
        source: SETTING_KEY,
      };
    }
    return { maxImages: DEFAULT_MAX_IMAGES, source: "default" };
  };

  const describeLimit = (n: number): string => (Number.isFinite(n) ? `${n}` : "off");

  const describeConfig = (ctx: ExtensionContext): string => {
    const cfg = resolveConfig(ctx);
    const parts = [`image limit ${describeLimit(cfg.maxImages)} (source: ${cfg.source})`];
    if (cfg.pruneTo !== undefined && Number.isFinite(cfg.pruneTo) && cfg.pruneTo < cfg.maxImages) parts.push(`prune down to ${cfg.pruneTo}`);
    if (lastPrune && lastPrune.pruned > 0) parts.push(`last request: ${lastPrune.pruned}/${lastPrune.total} images pruned`);
    return parts.join("; ");
  };

  const setStatus = (ctx: ExtensionContext, text: string | undefined): void => {
    try {
      ctx.ui.setStatus(STATUS_KEY, text);
    } catch {
      // Non-UI modes may not implement setStatus; the status line is cosmetic.
    }
  };

  pi.registerFlag(FLAG, {
    description: `Maximum number of images to keep in the conversation history (default: ${DEFAULT_MAX_IMAGES}; "off" disables)`,
    type: "string",
  });

  pi.on("context", (event, ctx) => {
    const cfg = resolveConfig(ctx);
    const result = pruneImages(event.messages as MessageLike[], { maxImages: cfg.maxImages, pruneTo: cfg.pruneTo });
    lastPrune = { total: result.totalImages, pruned: result.prunedCount };
    if (result.prunedCount === 0) {
      setStatus(ctx, undefined);
      return; // unchanged → keep the (cacheable) prefix exactly as it was
    }
    setStatus(ctx, `images: pruned ${result.prunedCount}/${result.totalImages}, kept ${result.keptCount}`);
    return { messages: result.messages as typeof event.messages };
  });

  // Safety net: count image blocks in the final provider payload. If another
  // extension re-added images after ours, or the limit is misconfigured, tell
  // the user instead of letting the provider reject the request.
  pi.on("before_provider_request", (event, ctx) => {
    const cfg = resolveConfig(ctx);
    if (!Number.isFinite(cfg.maxImages)) return;
    const found = countPayloadImages(event.payload);
    if (found > cfg.maxImages) {
      try {
        ctx.ui.notify(`image-prune: payload still carries ${found} images (limit ${cfg.maxImages})`, "warning");
      } catch {
        // ignore: notification is best-effort
      }
    }
  });

  pi.registerCommand(COMMAND, {
    description: `Show or change the image limit for this session: /${COMMAND} <max|off|reset>`,
    handler: async (args, ctx) => {
      const arg = args.trim().toLowerCase();
      if (arg === "") {
        ctx.ui.notify(describeConfig(ctx));
        return;
      }
      if (arg === "reset") {
        sessionOverride = undefined;
        ctx.ui.notify(`image-prune: session override cleared — ${describeConfig(ctx)}`);
        return;
      }
      if (arg === "off" || arg === "disabled" || arg === "none") {
        sessionOverride = { maxImages: Infinity };
        ctx.ui.notify("image-prune: pruning disabled for this session (all images are sent)");
        return;
      }
      const n = Number(arg);
      if (!Number.isInteger(n) || n < 0) {
        ctx.ui.notify(`Usage: /${COMMAND} <max number of images | off | reset>`, "error");
        return;
      }
      sessionOverride = { maxImages: n };
      ctx.ui.notify(`image-prune: keeping at most ${n} images for this session`);
    },
    getArgumentCompletions: (prefix) => {
      const options = ["reset", "off", "10", "20", "50", "100"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0 ? filtered.map((o) => ({ value: o, label: o })) : null;
    },
  });
}

/** Counts image blocks in an anthropic-messages / openai-completions / openai-responses payload. */
function countPayloadImages(payload: unknown): number {
  const imageTypes = new Set(["image", "image_url", "input_image"]);
  let count = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === "object" && node !== null) {
      const type = (node as { type?: unknown }).type;
      if (typeof type === "string" && imageTypes.has(type)) count++;
      for (const value of Object.values(node)) walk(value);
    }
  };
  walk(payload);
  return count;
}

export { countImages, normalizeLimit, pruneImages };
