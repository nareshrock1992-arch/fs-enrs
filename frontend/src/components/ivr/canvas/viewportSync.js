// Viewport (pan + zoom) comparison for the IVR builder.
//
// KF-26 / IVR-AS-1: opening or reloading the builder used to report the
// restored viewport as a user pan, which marked the draft changed and
// autosaved it with no user action. Viewing is not editing: a viewport is
// only reported when it really differs from the last one the parent knows.

const POS_EPSILON   = 0.5;    // px — sub-pixel float noise is not a pan
const SCALE_EPSILON = 0.0005; // zoom noise

export function sameViewport(a, b) {
  if (!a || !b) return a === b;
  return Math.abs((a.x ?? 0) - (b.x ?? 0)) < POS_EPSILON &&
         Math.abs((a.y ?? 0) - (b.y ?? 0)) < POS_EPSILON &&
         Math.abs((a.scale ?? 1) - (b.scale ?? 1)) < SCALE_EPSILON;
}

// Decide whether a transform should be reported to the parent.
// `known` is the viewport the parent already has (restored or last reported).
export function shouldReportViewport(known, current) {
  if (!current) return false;
  return !sameViewport(known, current);
}
