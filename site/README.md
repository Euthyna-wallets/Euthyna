# euthyna.io

The landing page: one static `index.html`, no build, no script (the CSP in `_headers` allows none).

Served by Cloudflare Pages: project root `site/`, no build command, output directory `.` (the folder itself).
`_headers` sets the security headers Cloudflare Pages sends with every file.

The page is generated from the design canvas; edit it there and export again rather than by hand when the
change is more than a word.
