- RANCH MAPS no longer disappears when the overlays list cannot be read. The
  COLMAP map builds come from the coverage route and never needed that list,
  so the card mounts either way and only the splat rows are empty. The server
  also keeps the last overlays and NAIP lists it read (up to a day) and starts
  one slow background reload when a fresh read fails, so a cold manifest read
  on the map host no longer takes the layers the browser already had, or their
  tiles, away from it (t_99055680).
