# Export and Scoped Iteration

## Exporting deck deliverables (`.pptx`, `.pdf`, `.png`)

Generate only requested formats from the final deck. Use the host's supported export destination. For files delivered through the media library, use a relative ASCII filename under the mounted project's `assets/` and preserve the original language inside the slides.

Verify the export before sharing it. Confirm the matching download in the host response. A local file, queued import or deck preview alone cannot establish download availability. If generation, verification or delivery fails, address the reported cause. If blocked, present the verified HTML deck as partial delivery and explain the missing result. Avoid copying the same file between folders to obtain a link.

| Format | Output | Notes |
| --- | --- | --- |
| `pptx` | PowerPoint deck | Built at 16:9 (`1920×1080` aspect) with speaker notes attached |
| `pdf` | Multi-page `1920×1080` PDF | One slide per page with zero clipping |
| `png` | Rendered `1920×1080` slide PNGs | Full slide resolution |
| `html` | Standalone single `.html` file | Portable snapshot with local styles, scripts, and images inlined |

## Verifying exported deliverables

Before sharing an exported file:

- **`.pptx` verification:** Confirm exact 16:9 slide dimensions, exact slide count matching the HTML deck's `.slide` elements, non-empty rendered slides without clipped or overlapping text, and speaker-notes coverage matching the deck's `#speaker-notes` JSON array or `<aside class="notes">` elements.
- **`.pdf` / `.png` verification:** Confirm expected page/image count, non-zero file size, 16:9 framing, crisp typography, and loaded imagery with no broken elements.

## In-place iteration and preview annotations

- For follow-up edits (theme swaps, slide additions or removals, copy revisions, or turn-attached preview comments), edit the existing mounted deck project (`/workspace/projects/<projectId>/`) in place — never create a duplicate project.
- Scope edits strictly to the requested or annotated slides; preserve untouched slides, shared palette/typography tokens, relative `./assets/` paths, and the `od:slide` / `od:deck-ready` deck protocol handlers.
- Apply the deck review to affected slides, including those using changed shared styles or scripts. Regenerate and verify requested exports affected by the edits before presenting the updated result.
