# 0054 Scroll the source in execution previews

## Status

Accepted. Amends [0037](0037-keep-tool-hover-previews-passive.md).

## Decision

Readers need to browse long code without expanding the row or moving the
conversation. Render the complete recorded source and output in separate native scroll containers
inside the preview. Contain scroll chaining on both axes. Exclude events inside
either container from the shared dismissal observer. Other preview areas retain
pointer pass-through, and conversation scrolling still cancels previews.

## Consequences

Long source can cost more to render while the preview is visible. Both viewports stay
bounded, and Copy and Inspect remain in the expanded row. Browser tests cover
both code renderers with real wheel input and check background scroll position.
