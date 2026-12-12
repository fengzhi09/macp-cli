#!/usr/bin/env bash
set -euo pipefail

if [ ! -f package.json ]; then
  echo "错误：当前目录（$(pwd)）未找到 package.json，请在工作树根目录执行。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未找到 node，请安装 Node.js >= 20。" >&2
  exit 1
fi

node_version="$(node -p 'process.versions.node')"
node_major="${node_version%%.*}"
if ! [[ "$node_major" =~ ^[0-9]+$ ]] || [ "$node_major" -lt 20 ]; then
  echo "错误：当前 Node.js 版本为 v${node_version}，要求 >= 20。" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "错误：未找到 npm，请确认 Node.js 安装完整。" >&2
  exit 1
fi

if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-package-lock --no-audit --no-fund
fi
