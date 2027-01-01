## Summary

## Why

## Checks

- [ ] `npm run typecheck`
- [ ] `npm run build`
- [ ] `npm run check:client`
- [ ] `npm test`
- [ ] `docker build .` if the image, Dockerfile or production files changed

## Notes

- Agent docs and the helper: published `vN` files stay unchanged. A docs or helper change needs the next version, `npm run pin-docs` while unpublished, and a CHANGELOG entry.
- Crypto or format changes need `docs/e2e-format.md` and test vectors.
- No secrets, tokens, real emails or consent links in the diff.
