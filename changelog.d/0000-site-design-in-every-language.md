- DISPLAY has a Site Design card (Byrd-IT, `GEV_BYRDIT_SITE_DESIGN`, off by
  default): place cameras on a customer site and see what each one covers, cut
  off by building walls, with estimated identification, recognition and
  detection bands. Buildings are pulled from the view, drawn or reshaped by
  hand, and a design is saved to your library. All of its text is translated in
  the twelve languages, with Traditional Chinese generated from Simplified as
  the other catalogs are.
- The site design's buildings come from the OSM and Overture buildings tiles the
  globe already draws, and each camera model's resolution, field of view and IR
  range is the maker's published figure from techspecs.ui.com, transcribed into
  `config/byrdit/site-design/cameras.json`; placing a camera fetches nothing
  from a third party (Byrd-IT).
