---
name: prototype
description: >-
  Design, author, iterate, and verify interactive HTML/CSS/JS web prototypes, brand landing pages, mobile app
  prototypes, data-backed live dashboards, print-ready HTML documents, website clones, and WebGL2 demos.
  Do NOT trigger for 16:9 slide decks (use ppt), playable games (use game), standalone raster posters/covers
  (use poster), or motion videos (use video).
---

# Interactive Web & App Prototype Production

Build responsive, genuinely interactive HTML/CSS/JS prototypes, brand websites, mobile UIs, live dashboards, print documents, and WebGL2 experiences in the active design project.

## 1. Core workflow (80% path)

1. **Scope strictly to what the user asked for:**
   - Classify the exact scenario (`prototype`, `mobile-app`, `live-artifact`, `document`, `web-clone`, or `webgl`).
   - Deliver **only** the requested artifact—never fabricate unrequested companion PPTs, posters, or marketing emails.
   - If referencing an existing project or brand brief, read its summary/brand tokens first and never mutate the referenced source project.
   - **High-leverage clarification slots (slot dictionary only — trigger rules live in L1):** Only when L1 triggers a clarifying turn, ask at most 2 missing dimensions from: primary user flow / product type, visual style, and target device (never re-ask details already stated or in composer options).
2. **Author real interactive craftsmanship:**
   - Keep `index.html` clean, self-contained, and portable with relative asset paths under `assets/`.
   - Design real interactive states (hover, focus, active, selected, empty, loading, error, modal/drawer toggles, tab switches, realistic mock presets/data) rather than static dead mockups.
   - Reject generic template aesthetics: establish deliberate typography scale, clear spacing rhythm, WCAG AA contrast, and intentional visual identity tailored to the domain.
   - For follow-up iterations or attached preview comments, edit the existing project in place—never recreate a duplicate project when iterating.
3. **Verify the deliverable and finish:**
   - Identify the main journeys, their expected visible results and a distinctive design choice. In headless Chromium use desktop 1280×768 and mobile 390×844, or portrait 390×844 for mobile-first prototypes. Confirm zero consoleErrors, pageErrors, broken images and horizontal overflow across the required viewports. Inspect below the fold. Wait for fonts, layout and interaction results to settle. Preserve actual scrolling and animations.
   - Put independent flows in separate Node or Python scripts, one stage per script. Keep dependent actions together. Use the host's stage runner for browser checks (60s timeout per script, 110s total, adjust `--timeout` and `--budget` in seconds before the paths within the outer timeout). Save scripts outside the deliverable. If unavailable, run each as a standalone command. Close browser resources in cleanup. Let assertions exit nonzero on failure. Preserve exit codes and read each result. Process completion alone does not verify assertions. Before each interaction, check the current state, data preconditions and actual DOM target. Wait until it is visible and enabled, perform the real action and confirm the expected visible result before continuing. Stop that flow on a mismatch. After diagnosing a timeout, retry only the incomplete stage from a known state.
   - Review the compositions together. For the initial review create and read at most three JPEGs across all viewports combined. Use scaled overviews or labeled section sheets and reserve a crop for hard-to-read details. Check final JPEG dimensions after composition and before reading. Limit each to 800 px wide and 2000 px tall. Rescale or split oversized images within the same budget. Check hierarchy, legibility, clipping, overlaps, visible states and template-like layouts. Collect issues once. Fix required defects and batch worthwhile refinements. Optional polish alone does not reopen review.
   - Recheck changed areas, adjacent layout and affected interactions. Broaden checks for shared styles, navigation, global scripts, breakpoints or uncertain impact. Keep a lightweight global check on the final revision. Reuse passing checks only where the content and relevant conditions still match. If the first pass covers the final revision, finish without repeating it.
   - If a test fails to run, diagnose the test before changing the page. Use actual DOM selectors. Never edit the product solely to satisfy a test assumption. Fix and retry the affected check. Do not repeat an identical failed attempt without a changed condition. If blocked, state the gap. Once required checks have passed, visual review is complete and no material issue remains, present the artifact and finish.

## 2. Conditional style catalog lookup

- When the user requests a specific visual style, editorial aesthetic, or domain UI look (e.g., Swiss publication, brutalist web, Apple-style clean UI, financial dashboard), query the read-only **design style catalog** by keyword first and load **only the single best-matching style recipe**.
- To apply a catalog design system, pass its ID on project creation for new projects, or install `design-system:<id>` server-side directly onto an existing project so `DESIGN.md`, `tokens.css`, and the stylesheet link are written in place without copy-pasting raw CSS.

## 3. Hard pre-read triggers for Tier-3 references (20% specialized branches)

Read the matching reference **before authoring** whenever a condition below applies:

| Trigger condition | Mandatory reference to read first |
| --- | --- |
| Multi-screen web app, control panel, or complex interactive UI prototype | [Prototype Guide](references/prototype.md), [Laws of UX](references/laws-of-ux.md), [State Coverage](references/state-coverage.md) |
| Mobile-first portrait app prototype (bottom tabs, sheets, touch targets) | [Mobile App Guide](references/mobile-app.md) |
| Data-driven live dashboard / `data.json` visualization | [Live Artifact Guide](references/live-artifact.md) |
| Print-ready report, spec, or `@media print` PDF document | [Document Guide](references/document.md) |
| Rebuilding a website from a reference URL or screenshots | [Website Clone Guide](references/web-clone.md) |
| Real-time WebGL2 shader / canvas interactive demo | [WebGL2 Guide](references/webgl.md) |
| Forms, accessibility, motion polish, anti-template craft, or RTL/BiDi layouts | [Form Validation](references/form-validation.md), [Accessibility Baseline](references/accessibility-baseline.md), [Animation Discipline](references/animation-discipline.md), [Anti-AI-Slop](references/anti-ai-slop.md), [RTL & BiDi](references/rtl-and-bidi.md) |
| Iterating on user preview comment pins / region annotations | [Iterating from Annotations](references/iterate-annotations.md) |
