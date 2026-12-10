#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

# The web sequencer build is decommissioned (2026-07-02) — Sequence is
# native-only. The sample packs are still published at sequencer/samples/
# because samples.html loads its manifests + WAVs from that path.
rm -rf _site
mkdir -p _site

# pre-bake the samples.html tree (one fetch instead of one per pack)
node tools/build-samples-manifest.mjs

# generate the news section (posts/*.md → news/, news.html, feed.xml)
node tools/build-news.mjs

# generate the product pages (shop.json → shop/<id>.html)
node tools/build-shop.mjs

# generate the about page (about.md → about.html)
node tools/build-about.mjs

cp *.html *.js *.css *.svg *.png *.jpg *.txt _site/
cp samples-manifest.json shop.json _site/
cp -r shop _site/shop
if [ -d news ]; then
  cp -r news _site/news
  cp feed.xml _site/
fi
cp -r fonts _site/fonts
# waves.html's wave library (tools/wave-harvest.mjs)
cp -r waves _site/waves
if [ -d assets ]; then
  cp -r assets _site/assets
fi
# edit — the hardware synth editor, unlisted at /edit/. FROZEN 2026-10-16: the site
# serves this snapshot (tools/rack as of 2026-12-09: + JV-1080 performance + drums pages, D-110 patch + rhythm pages,
# Launchpad X keyboard; the Hedra stays app-only); the editor lives on in edit.app (tools/rack/app), so tools/rack
# changes no longer reach the site. To re-snapshot: node tools/build-edit.mjs edit-frozen, then delete
# edit-frozen/devices/hedra.* and drop the hedra entry from edit-frozen/devices.json
cp -r edit-frozen _site/edit
mkdir -p _site/sequencer
cp -r sequencer/public/samples _site/sequencer/samples
