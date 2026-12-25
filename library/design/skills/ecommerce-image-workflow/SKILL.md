---
name: ecommerce-image-workflow
en_name: "Ecommerce Image Workflow"
description: |
  Use an uploaded product photo for a white packshot, detail crop, lifestyle
  composite, aspect variants, or a coordinated three-image listing set.
  Keep the original product intact. For an isolated transparent file use the cutout workflow.
triggers:
  - "商品白底图"
  - "商品细节特写"
  - "商品换场景"
  - "商品多尺寸适配"
  - "电商套图"
  - "ecommerce product images"
  - "product image set"
  - "product photography workflow"
  - "product main image"
  - "product feature shot"
  - "reference product commerce images"
  - "lifestyle product image"
  - "amazon product images"
  - "shopify product images"
  - "taobao product images"
od:
  mode: image
  surface: image
  category: image-generation
  scenario: marketing
  preview:
    type: html
    entry: example.html
  design_system:
    requires: false
  example_prompt: |
    Use the Ecommerce Image Workflow to turn my uploaded product reference
    photo into a compact ecommerce image set: one main packshot, one feature
    highlight image, and one lifestyle scene. Preserve the exact product
    identity, color, material, logo placement, structure, and proportions.
---

# Ecommerce Image Workflow

Work from one real product. Use only the current attachments or assets the user
selected. If the product is missing or ambiguous, ask for the photo or the
intended item. Identify which reference defines the product and which only
illustrates styling. Never replace the former with the latter.

For an existing cutout or a visible detail, finish the edit with pixel operations.
A crop, resize, white fill, or alpha composite is already the final image.
Do not submit these to generation, editing or background removal. An existing alpha
channel can look black in a preview. Inspect it and composite over white directly.
A changed angle, lettering or
part is a failed result even if it looks sharper.

## Choose the requested output

An explicit count, aspect, pixel size or named subset wins. A listing **set**
defaults to main + feature + lifestyle. A single shot never starts the full set.

| Request | Default | Composition |
| --- | --- | --- |
| White packshot | One square | Fit the full silhouette and accessories on white. Leave breathing room. |
| Feature | One 4:5 | Crop the actual part, including enough of its join to explain how it works. |
| Lifestyle | One 4:5 | Match the camera height and light to the product. Choose a setting that explains its use. |
| Reframe | One per requested size | Fit the same source into each canvas. Preserve required marks and keep text inside margins. |

Resolve any explicit placement or dimensions first. Use the project aspect
when the user wants a common ratio. If no sizes are given for reframing,
ask which placements to support. Never invent a marketplace approval.

## Preserve the product

1. Inspect the original at detail size. Track the silhouette, moving parts,
   label typography, color and included items. Copy facts only from the brief
   and legible packaging. Do not infer ingredients, efficacy, dimensions,
   discounts, deadlines or certification from the category.
2. Prefer crops and compositing over generation. Use the original pixels for a
   detail. If the requested angle or part is hidden, request a close-up. For a
   clean cutout use its existing alpha. Otherwise obtain a registered mask or a
   user-approved isolation before changing the background. Check both light and
   dark edges. A changed subject is not an acceptable mask.
3. For a new scene, reuse an approved plate or generate **only the empty set**
   with the active host's media capability and applicable consent. Match light,
   perspective, space and support plane. Place any contact shadow on the plate
   behind the product. Composite the original foreground once. Verify the base
   touches the surface. Never use another generated product as the next reference.
4. With FFmpeg use [local pixel operations](references/composition.md).
   For a white detail on a cutout, crop the part and composite over white
   without regenerating it. Reuse the same foreground for every requested size.
   If isolation cannot preserve transparent edges or exact labels, report the
   affected shot and request a clean reference. Do not silently redraw it.

## Deliver

Run the [checklist](references/checklist.md). Save distinct PNGs in the host's
deliverable location, one per requested shot or size. Keep masks, attempts and
plates out of the final selection. In the cloud, save the finished
PNGs under the writable conversation outputs assets folder. Import the files
from conversation outputs, then use the returned asset versions for presentation.
Reopen each file and present the actual saved
assets. Report partial output by name and recover only missing or rejected shots
within the original authorization. Never retry an uncertain paid job as a new one.

For a full listing set in a design project, keep its local project files
unless the user wants images only. Save `image-manifest.json` with workflow,
mode, productName, referenceImages, fidelityNotes and ordered slots (id, role,
aspect, output, promptSummary). Use null for missing facts. Link it and the
verified images from `ecommerce-gallery.html`, original first. Keep project
files out of the image count. Standalone images need no project or gallery.
