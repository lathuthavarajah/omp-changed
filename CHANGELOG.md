# Changelog

## [Unreleased]

### Added

- `/changed` compares pages and GET responses before and after the agent's edits, and shows the lines behind each change
- `/changed` in a project without `.changed.json` has omp write one
- `compare_behavior` lets the agent check its own work

### Fixed

- Comparing pages no longer stalls on a Mac whose screen is off
