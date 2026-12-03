# UI review — Android closed-beta promo

Model: nvidia/stepfun-ai/step-5-preview · Cycle: 2 (re-issued after artifact change)
Verdict: PASS WITH TRADE-OFFS

The reviewer re-bundled the current component with the project's esbuild and Tailwind config, mounted it into the live demo dashboard, and observed it at 1280x900, 1024x800, 390x844 and 320x568.

Resolved: the promo is now in flow (`mb-4 w-full max-w-[520px]`), so the earlier fixed-position collisions with the sidebar, the action cluster and the KPI cards are gone at all tested widths.

Trade-offs accepted (all verified observations):
- The custom focus ring is indigo-400 (#818cf8) on white at 2.98:1, just under the 3:1 target; the browser's UA outline is also present, so the control is visibly focused.
- Title and sub copy wrap to two lines each on phones (card 88px tall), with no clipping or overflow.
- The primary link has no hover state; only the dismiss button reacts to hover.
- Dismiss leaves `tabindex="-1"` on `<main>` after returning focus there.

Verified clean: exact test URL with target=_blank/rel=noopener noreferrer, beta-only copy, no email form or wishlist API, discernible accessible names, adequate hit targets, readable contrast, no ghost-card/gradient/grid, no overflow or clipping, session-scoped dismissal with a distinct key.

Shipped as PR #48, commit 77e8651.
