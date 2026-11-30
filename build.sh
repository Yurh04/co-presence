#!/bin/sh
set -eu

mkdir -p dist
cp server.js index.html run.sh package.json dist/
chmod 755 dist/run.sh
