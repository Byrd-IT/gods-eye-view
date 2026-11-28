- Splat viewer tools in God's Eye View. Photo coverage: with a photo picked,
  one toggle switches between Overlay (the photo drawn where it was taken) and
  Look through (the camera moves to the photo's pose and field of view);
  Previous and Next camera step through the photos in "Same area" order
  (overlapping footprints, nearest first) or "Flight path" order (the order
  they were shot), with the photo name and "n of N". Leaving look-through puts
  the camera back where it was.
- Gaussian-splat rows in Map layers have detail buttons 0.5x, 1x, 2x and 4x
  (the tileset's screen-space error is divided by the factor; 1x is the old
  look). ODM mesh rows are unchanged.
- Map layers has a "Splat build areas" section: draw a box or a free shape
  (the Drone Flight Plan's own tools), see the size in acres while drawing,
  name it and save it. Saved areas list their name, acres, date and who saved
  them and can be shown or hidden, flown to, renamed, reshaped or deleted after
  a confirm. Each area is one JSON file under `~/gev-data/splat-areas`
  (`GEV_SPLAT_AREAS_DIR`), outside the checkout, for the splat build tooling to
  read (docs/SPLAT-BUILD-AREAS.md). Saving an area never starts or queues a
  build.
