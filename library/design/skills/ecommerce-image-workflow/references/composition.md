# Local pixel operations

Use these recipes only with local stills when FFmpeg is available. Use
host-native equivalents otherwise. Set quoted paths to known files and choose
fresh PNG output paths. Use dimensions measured after orientation. Keep
intermediates in scratch space. Never pass user prose into a shell command.

For an RGBA cutout, center the visible product, including its fine edges,
rather than transparent padding. Inspect the suggested bounds with
`ffmpeg -hide_banner -i "$FG" -vf "format=rgba,alphaextract,bbox=min_val=8" -frames:v 1 -f null -`.
Read `crop=FW:FH:FX:FY` as four integers, check against the source and widen
for faint translucent edges if needed. Reject an empty foreground. Leave these
variables unset for an already framed product.

## Main or aspect variant

Start with an isolated RGBA foreground or a verified white-background image.
Set W and H to the target size, and BW and BH to the available inner box.
Keep the full subject inside. For a smaller source, prefer padding to a
large upscale. For another background color, change only the plate.

```sh
ffmpeg -v error -n -f lavfi -i "color=white:s=${W}x${H},format=rgb24" -i "$FG" -filter_complex "[1:v]format=rgba,crop=${FW:-iw}:${FH:-ih}:${FX:-0}:${FY:-0}:exact=1,scale=${BW}:${BH}:force_original_aspect_ratio=decrease:flags=lanczos[fg];[0:v][fg]overlay=(W-w)/2:(H-h)/2:format=rgb,format=rgb24" -frames:v 1 "$OUT"
```

## Feature

Select a rectangle within the original, including the attachment point of
the part. Set CW, CH, X and Y in source pixels. Match the requested aspect
before cropping. Stop if the original lacks the detail.

```sh
ffmpeg -v error -n -i "$SOURCE" -vf "format=rgba,crop=${CW}:${CH}:${X}:${Y}:exact=1" -frames:v 1 "$OUT"
```

## Lifestyle

Use a clean transparent foreground with excess bottom padding removed. Set
BW and BH to the maximum footprint, CX to the horizontal center and BASE to
the contact line on the plate, all in plate pixels. Check the footprint fits.

```sh
ffmpeg -v error -n -i "$PLATE" -i "$FG" -filter_complex "[1:v]format=rgba,crop=${FW:-iw}:${FH:-ih}:${FX:-0}:${FY:-0}:exact=1,scale=${BW}:${BH}:force_original_aspect_ratio=decrease:flags=lanczos[fg];[0:v]format=rgb24[bg];[bg][fg]overlay=${CX}-w/2:${BASE}-h:format=rgb,format=rgb24" -frames:v 1 "$OUT"
```

Check the resulting dimensions and compare details against the source before
presenting. If a supplied photo is already framed correctly, preserve it
without a second resample.
