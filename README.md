# pi-image-prune

A [pi](https://github.com/earendil-works/pi-coding-agent) coding-agent extension that keeps only the
**most recent N images** in the conversation history sent to the model.

pi re-sends the whole transcript on every turn, including every image the `read` tool ever returned
and every image you attached. Some provider APIs reject requests that carry too many images
(Azure OpenAI GPT-4o answers `Too many images in request. Max is 20.`), so long vision-heavy
sessions eventually fail. This extension counts image blocks across the history, drops the oldest
ones beyond the limit and replaces each with a short text placeholder. Nothing else changes:
messages keep their order and role, so the API's user/assistant/toolResult structure stays valid.

## Behaviour

- Images are counted **across the whole history** (user messages, `read`/tool results, custom
  messages) and the newest `maxImages` are kept; older ones are pruned.
- Each pruned image becomes
  `[image omitted: this conversation exceeds the model's image limit; only the N most recent images are kept]`
  (consecutive pruned images collapse into `[3 images omitted: …]`), so the model knows an image
  used to be there and can ask you to re-send it.
- Your session files are **never modified** — pruning only applies to the payload sent to the
  provider. Scroll back in the TUI and the images are still there.
- When the history is within the limit the payload is returned untouched (byte-identical prefix,
  so provider prompt caching is unaffected).
- While pruning is active the status line shows `images: pruned 3/23, kept 20`. A warning toast
  appears if the final provider payload still exceeds the limit (e.g. another extension re-added
  images afterwards).

### Prompt-cache note (`pruneTo`)

Every prune rewrites an *old* message, which invalidates the provider's prompt cache from that
message onward. With the default strict behaviour the oldest kept image is pruned each time a new
image arrives, i.e. the cache is invalidated on every new image. If you'd rather prune less often,
set `pruneTo`: the limit stays `maxImages`, but when it is exceeded the history is pruned down to
`pruneTo` images, and the next prune only happens after `maxImages - pruneTo` more images.

```jsonc
{ "imagePrune": { "maxImages": 20, "pruneTo": 10 } }
```

## Installation

**From GitHub (recommended):**

```bash
pi install git:github.com/d4rkk3y/pi-image-prune
# or pin a tag / commit:
pi install git:github.com/d4rkk3y/pi-image-prune@v0.1.0
```

`pi install` clones the repository into `~/.pi/agent/git/` and records it under `packages` in
`~/.pi/agent/settings.json`; `pi list` shows it, `pi update --extensions` pulls the latest
default-branch commit, and `pi remove git:github.com/d4rkk3y/pi-image-prune` removes it. Add
`--local` to record the package in the project's `.pi/settings.json` instead (requires project
trust). The package has no runtime dependencies, so nothing else is downloaded.

**Other ways:**

- Local checkout — add to `~/.pi/agent/settings.json` or `.pi/settings.json`:
  `{ "extensions": ["/path/to/pi-image-prune"] }`, or `pi install /path/to/pi-image-prune`
  (recorded as a package without copying).
- Link it into the extensions folder: `ln -s /path/to/pi-image-prune ~/.pi/agent/extensions/pi-image-prune`.
- Try it once without installing: `pi -e /path/to/pi-image-prune`.

## Configuration

The first source that applies wins:

| Priority | Source | Example |
|---|---|---|
| 1 | `/image-prune <n\|off\|reset>` (this session only) | `/image-prune 10` |
| 2 | CLI flag | `pi --max-images 10` |
| 3 | `imagePrune.models["provider/model"]` or `["provider/*"]` in settings.json | `"anthropic/*": 100` |
| 4 | `imagePrune.maxImages` in settings.json | `20` |
| 5 | Built-in default | `20` |

Full settings example (`~/.pi/agent/settings.json` or a project's `.pi/settings.json`):

```jsonc
{
  "imagePrune": {
    "maxImages": 20,
    "pruneTo": 10, // optional, see "Prompt-cache note"
    "models": {
      "azure/gpt-4o": 20,                          // exact provider/model
      "anthropic/*": { "maxImages": 100 },         // every model of a provider
      "local/*": "off"                              // never prune for this provider
    }
  }
}
```

- `off`, `disabled`, `none` or a negative/garbage value disables pruning.
- `/image-prune` without arguments shows the effective limit, where it came from and how many
  images were pruned on the last request. `/image-prune off` sends every image; `/image-prune reset`
  returns to the configured limit.

### Known provider limits (for choosing a number)

| Provider | Limit |
|---|---|
| Anthropic Messages API | 100 images per request for 200k-context models, 600 otherwise; requests with more than 20 images get a stricter per-image pixel limit (images inside `tool_result` blocks count) |
| Azure OpenAI GPT-4o | 20 images per request (`Too many images in request. Max is 20.`) |
| OpenAI API | documented up to 1,500 images per request; older reports mention 20–500 |
| Gemini 2.5 / 3 | 3,000 images and PDFs combined (3,600 on 1.5 models) |

Limits change; check your provider's documentation. Keeping the number low also saves tokens —
images are expensive.

## Development

```bash
npm install          # devDependencies: the pi SDK (integration test) and typescript
npm test             # unit tests for the pruning logic + an end-to-end run against a mock provider
npm run typecheck

`test/integration.test.ts` starts a local OpenAI-compatible mock server, registers it as a pi
provider, drives a real `AgentSession` through the SDK with the extension loaded and asserts on
the payloads the "provider" received.

Files: `prune.ts` (pure, framework-free pruning logic), `index.ts` (pi glue: configuration,
`context` hook, `/image-prune` command, status/warnings).
