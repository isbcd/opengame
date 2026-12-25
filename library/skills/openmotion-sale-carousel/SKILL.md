---
name: openmotion-sale-carousel
description: >-
  OpenMotion — Turn 3 to 7 sale products into one carousel video: a title card, one card per product
  with its photo, the regular price struck through, the sale price and a discount badge, then a grid of
  every pick with the code and a call to action. Use when someone asks for a gift guide, a "deals under
  $X" or "top picks" video, a multi-product Black Friday or holiday sale reel, or a product roundup.
  Produces an editable HyperFrames project and MP4 in 9:16, 4:5, 1:1 or 16:9.
---

# OpenMotion · Sale Carousel

Use the shop's own brand and accent color when provided.

Give a short list of products, get one reel that walks through them: 1.4 s title, 1.7 s per product,
2.9 s end shot (12.8 s for five products, 16.2 s for seven). Every price on screen is computed from the
regular price and the discount, so a batch of cards never shows a mistyped number.

## Look

A coverflow, not slides: the focused product card sits forward and large while its neighbours turn away in 3D and dim; each switch swings the whole row, the old price is struck and the discount tag pops. At the end every card fans into an arc above the code and call to action. Outlined title text drifts behind. Display type is Anton, shipped with the Skill (SIL OFL).

## Collect the products

Use 3–7 products with a real photo, name, regular price and **one** of percent off / amount off /
sale price each, plus the occasion, a title ("Gifts under $100"), and optionally a code, a deadline and
a short URL. Use the shop's own photos. Ask only for missing essentials. Keep the title honest: an "under
$100" title needs every sale price under 100.

## Cloud delivery

When running from the cloud catalog, use the host's **video** workflow.
Use only this turn's selected assets and current project, or create a fresh
project. Never search neighboring projects for examples, source files or exports.
Skip the local CLI and installation steps. Use the host's supported composition
and export tools. Respect the requested length, aspect, language and silence.

Bind each source photo to its name, currency and original price before sorting.
Accept one explicit final price, percentage off, or flat reduction per item.
Compute in minor currency units and sort whole cards by the requested key.
Use the full photo without cropping or redrawing packaging. Check the price
pair against the photo at each hold, then verify the exact code on the end card.
A campaign name does not authorize a deadline. Omit unstated dates, urgency,
extra offers, product claims, ingredients, links and codes.

Verify the export job's own playable result and present that saved file.
If it is still pending, report that state and reuse its job ID for follow-up.
Do not start duplicate jobs or delay delivery for optional variants.

## Local installation only

Use `--no-credit` to omit the default OpenMotion sign-off.

### Write carousel.json and check it

Use the [schema](references/schema.md), then:

```sh
node scripts/build.mjs --check carousel.json
```

The check refuses fewer than 3 or more than 7 products, a product without a photo file, prices that
do not add up, a malformed code, a deadline already past `postDate`, and text too long to fit. It
prints each computed price; read them back to the user.

### Generate and render

```sh
node scripts/build.mjs carousel.json out/ [--aspect 9:16] [--no-credit]
cd out && npx hyperframes check && npx hyperframes render -o carousel.mp4
```

| Beat | What happens |
| --- | --- |
| Title | Occasion, title and "N picks" |
| Product × N | The row swings so this card comes forward; the regular price is struck through beside the sale price, the discount tag pops, the counter reads "01 / 05" |
| End | Every card fans into an arc; code, deadline, call to action, sign-off |

Card size follows the frame. The badge shows a percentage
unless the saving is small, where a flat amount reads better. `theme`, `brand.accent`, `locale` and
`labels` work as in the sale-promo Skill. The film is silent; add music in the editor and cut the
cards on the beat.

The generator uses the GSAP and Geist font installed with OpenMotion; when this Skill is installed on
its own, set `OPENMOTION_HOME` to the OpenMotion checkout or run `npm install gsap`. In OpenMotion,
import or open `out/` as a project and continue through the usual editor preview and export.

### Review

Walk [references/review.md](references/review.md) and report what you checked.

## Provenance

The product-by-product structure with one template rendered from a list of items follows the
MIT-licensed [ecommerce-video-skills](https://github.com/iart-ai/ecommerce-video-skills) collection by
iart.ai (Copyright (c) 2026 iart.ai): its photo-slideshow and promo-video Skills. Those target Remotion;
this one is rewritten for OpenMotion's HTML compositions in our own words and code. This Skill is
Apache-2.0, like the rest of the repository.
