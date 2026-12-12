#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || -z "${1:-}" ]]; then
  echo "错误：用法 $0 <docker-container-id>" >&2
  exit 1
fi

id="$1"
if [[ ! "$id" =~ ^[0-9a-fA-F]{64}$ ]]; then
  echo "错误：容器 ID 格式无效，必须为 64 位完整 Docker 容器 ID。" >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "错误：未找到 docker 命令。" >&2
  exit 1
fi

token="${GH_TOKEN:-}"
if [[ -z "$token" ]]; then
  token="${GITHUB_TOKEN:-}"
fi
if [[ -z "$token" ]] && command -v gh >/dev/null 2>&1; then
  token="$(gh auth token --hostname github.com 2>/dev/null || true)"
fi

if [[ -z "$token" ]]; then
  echo "错误：无法获取 GitHub 令牌，请设置 GH_TOKEN/GITHUB_TOKEN 或先登录 gh auth（github.com）。" >&2
  exit 1
fi

export GH_TOKEN="$token"
unset token

docker exec -i -u node -w /home/node -e GH_TOKEN "$id" bash -s <<'REMOTE' >/dev/null
set -euo pipefail

repo_dir="/home/node/macp-cli"
repo_url="https://github.com/fengzhi09/macp-cli.git"
askpass=""

cleanup() {
  if [[ -n "$askpass" ]]; then
    rm -f "$askpass"
  fi
}
trap cleanup EXIT

if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "错误：容器内未接收到 GH_TOKEN。" >&2
  exit 1
fi

export GIT_TERMINAL_PROMPT=0

if [[ ! -e "$repo_dir" ]]; then
  askpass="$(mktemp /tmp/git-askpass.XXXXXX)"
  chmod 700 "$askpass"
  cat >"$askpass" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  *Username*|*username*) printf '%s\n' "x-access-token" ;;
  *) printf '%s\n' "${GH_TOKEN:-}" ;;
esac
EOF
  export GIT_ASKPASS="$askpass"

  clone_ok=0
  last_err=""
  for attempt in 1 2 3; do
    if err_out="$(timeout 60s git -c http.version=HTTP/1.1 -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=30 clone --branch main "$repo_url" "$repo_dir" 2>&1)"; then
      clone_ok=1
      break
    fi
    last_err="$err_out"
    if (( attempt < 3 )); then
      sleep 2
    fi
  done

  if (( clone_ok == 0 )); then
    printf '错误：克隆仓库 %s 失败（已尝试 3 次）：\n%s\n' "$repo_url" "$last_err" >&2
    exit 1
  fi
else
  if [[ ! -d "$repo_dir" ]]; then
    printf '错误：目标路径 %s 已存在但不是目录，已中止以避免破坏现有文件。\n' "$repo_dir" >&2
    exit 1
  fi

  top_dir="$(git -C "$repo_dir" rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ "$top_dir" != "$repo_dir" ]]; then
    printf '错误：目标路径 %s 已存在但不是有效的 Git 仓库根目录，已中止以避免破坏现有工作。\n' "$repo_dir" >&2
    exit 1
  fi

  origin_url="$(git -C "$repo_dir" remote get-url origin 2>/dev/null || true)"
  if [[ "$origin_url" != "$repo_url" ]]; then
    printf '错误：已有仓库 %s 的 origin 与预期 "%s" 不一致，已中止。\n' "$repo_dir" "$repo_url" >&2
    exit 1
  fi
fi

cd "$repo_dir"
git config --local credential.useHttpPath true
git config --local --replace-all credential.helper ''
git config --local --add credential.helper "cache --timeout=28800"
git config --local http.version HTTP/1.1
git config --local http.lowSpeedTime 30
git config --local http.lowSpeedLimit 1

if ! printf 'protocol=https\nhost=github.com\npath=fengzhi09/macp-cli.git\nusername=x-access-token\npassword=%s\n\n' "$GH_TOKEN" | git credential approve >/dev/null; then
  echo "错误：写入 Git 内存凭据缓存失败。" >&2
  exit 1
fi
REMOTE
