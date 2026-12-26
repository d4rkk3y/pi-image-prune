# Changelog

## [0.1.0]

- Initial release.
- Keeps only the most recent `maxImages` images (default 20) in the conversation sent to the
  model, replacing older images with a text placeholder. Session files are never modified.
- Configuration via `/image-prune <n|off|reset>`, `pi --max-images <n>`, or `imagePrune` in
  `settings.json` (global, per provider `provider/*`, or per model `provider/model`), with an
  optional `pruneTo` watermark to prune less often and keep prompt caches valid longer.
- Status line while pruning is active and a warning if the final provider payload still exceeds
  the limit.
