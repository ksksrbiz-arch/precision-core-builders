# og-image

**Status: done.** `og-image.jpg` is the branded 1200×630 social card (logo,
"Custom Homes & Remodeling — Eugene, OR", CCB #246527, phone) on the dark
brand background with the gold accent.

`client/index.html` uses it for `og:image`, `twitter:image` and the
`GeneralContractor` JSON-LD `image` (Google wants a raster image there; the
SVG stays as `logo`).

To replace it, keep 1200×630 and under ~300 KB, and keep the same file name so
no markup changes.
