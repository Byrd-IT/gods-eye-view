- Photo coverage: the model picker also lists finished COLMAP map builds under
  "COLMAP map builds", each with its photo count, next to the three built-in
  models (which stay as they were, with `s4_today` still the default). The
  list comes from a manifest file, `~/gev-data/coverage-builds.json`
  (`GEV_COVERAGE_BUILDS_FILE`), refreshed whenever the panel is opened; a
  missing or invalid manifest simply means no builds are listed.
