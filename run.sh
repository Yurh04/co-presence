#!/bin/sh
set -eu

# 线上运行端口（平台若注入 PORT 则以平台为准）
export PORT="${PORT:-8000}"
exec node server.js
