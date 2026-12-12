#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

STATE_FILE="${SCRIPT_DIR}/docker-state.json"
BASE_IMAGE_TAG="macp-cli-orca:base-local"
AUTH_IMAGE_TAG="macp-cli-orca:codex-local"
LOGIN_CONTAINER="macp-cli-orca-login"
SHA_RE='^sha256:[0-9a-f]{64}$'

die() { echo "错误：$*" >&2; exit 1; }

check_local_docker() {
  command -v docker >/dev/null 2>&1 && command -v node >/dev/null 2>&1 || die "缺少必需命令：docker 或 node"
  if [ -n "${DOCKER_HOST:-}" ] && [[ "$DOCKER_HOST" != unix:///* ]]; then
    die "仅支持本地 Docker，拒绝远端 DOCKER_HOST"
  fi
  local ep
  ep="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" || die "无法检查 Docker context"
  [[ "$ep" == unix:///* ]] || die "仅支持本地 unix socket Docker"
}

read_base_id() {
  [ -f "$STATE_FILE" ] || die "未找到状态文件 ${STATE_FILE}，请先运行 build"
  local id
  id="$(
    node --input-type=module - "$STATE_FILE" <<'JS' 2>/dev/null
import { readFileSync } from "node:fs";

const statePath = process.argv[2];
const state = JSON.parse(readFileSync(statePath, "utf8"));
if (state && typeof state === "object" && !Array.isArray(state) && typeof state.baseImageId === "string") {
  process.stdout.write(state.baseImageId);
}
JS
  )" || die "状态文件 JSON 无效"
  [[ "$id" =~ $SHA_RE ]] || die "状态文件中缺少有效的 baseImageId，请先运行 build"
  printf '%s' "$id"
}

write_state() {
  node --input-type=module - "$STATE_FILE" "$@" <<'JS' || die "写入状态文件失败"
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";

const [statePath, baseImageId, snapshotId, authSourceSnapshotId] = process.argv.slice(2);
const state = authSourceSnapshotId
  ? { baseImageId, authSourceSnapshotId, snapshotId }
  : { baseImageId, snapshotId };
const tempPath = `${statePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;

try {
  writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
  renameSync(tempPath, statePath);
} catch {
  try {
    rmSync(tempPath, { force: true });
  } catch {}
  process.exit(1);
}
JS
}

cmd_build() {
  local reg="${NPM_REGISTRY:-https://registry.npmjs.org}" base_id
  node --input-type=module - "$reg" <<'JS' 2>/dev/null || die "NPM_REGISTRY 仅允许 https://域名[:端口][/路径]，不含凭据、查询或片段"
const registryUrl = process.argv[2] ?? "";

let url;
try {
  url = new URL(registryUrl);
} catch {
  process.exit(1);
}

const hostLabels = url.hostname.split(".");
const validHost = hostLabels.length > 0 && hostLabels.every(
  (label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
);
const validPath = /^[A-Za-z0-9._~/-]*$/.test(url.pathname);
const portNumber = url.port ? Number(url.port) : null;

if (
  /\s/.test(registryUrl) ||
  registryUrl.includes("?") ||
  registryUrl.includes("#") ||
  registryUrl.includes("@") ||
  registryUrl.includes("\\") ||
  url.protocol !== "https:" ||
  !validHost ||
  !validPath ||
  url.username ||
  url.password ||
  url.search ||
  url.hash ||
  (portNumber !== null && (portNumber < 1 || portNumber > 65535))
) {
  process.exit(1);
}
JS
  docker build --build-arg "NPM_REGISTRY=${reg}" -t "$BASE_IMAGE_TAG" . >&2
  base_id="$(docker image inspect --format '{{.Id}}' "$BASE_IMAGE_TAG")"
  [[ "$base_id" =~ $SHA_RE ]] || die "无法读取有效基础镜像 ID"
  write_state "$base_id" ""
  cat "$STATE_FILE"
}

cmd_login() {
  [ -t 0 ] && [ -t 2 ] || die "login 需在交互式终端运行"
  local base_id meta cid c_img c_run
  base_id="$(read_base_id)"
  docker image inspect "$base_id" >/dev/null 2>&1 || die "本地未找到基础镜像，请先运行 build"
  if meta="$(docker container inspect --format '{{.Id}} {{.Image}} {{.State.Running}}' "$LOGIN_CONTAINER" 2>/dev/null)"; then
    read -r cid c_img c_run <<<"$meta"
    [ "$c_img" = "$base_id" ] || die "登录容器 ${LOGIN_CONTAINER} 镜像与 baseImageId 不一致，请先停止并手动移除旧容器"
    [ "$c_run" = "true" ] || die "登录容器 ${LOGIN_CONTAINER} 未在运行，请先手动处理旧容器"
  else
    cid="$(docker run -d --name "$LOGIN_CONTAINER" --entrypoint sleep "$base_id" infinity)"
  fi
  docker exec -it -u node -w /home/node "$cid" codex login --device-auth >&2
  cat "$STATE_FILE"
}

cmd_snapshot() {
  local base_id meta cid c_img c_run snap_id
  base_id="$(read_base_id)"
  meta="$(docker container inspect --format '{{.Id}} {{.Image}} {{.State.Running}}' "$LOGIN_CONTAINER" 2>/dev/null)" || die "未找到登录容器 ${LOGIN_CONTAINER}，请先运行 login"
  read -r cid c_img c_run <<<"$meta"
  [[ "$cid" =~ ^[0-9a-f]{64}$ ]] || die "无法获取有效登录容器 ID"
  [ "$c_img" = "$base_id" ] || die "登录容器镜像与 baseImageId 不一致，拒绝快照"
  [ "$c_run" = "true" ] || die "登录容器未在运行，请先运行 login"
  docker exec -u node -w /home/node "$cid" codex login status >&2 || die "Codex 登录状态验证失败，请先完成 login"
  docker exec "$cid" bash -lc 'shopt -s nullglob; f=(/etc/ssh/ssh_host_*); [ "${#f[@]}" -eq 0 ]' || die "检测到容器内存在 SSH 主机密钥，拒绝快照"
  docker commit --change='ENTRYPOINT ["/usr/local/bin/orca-docker-ssh-entrypoint"]' --change='CMD ["/usr/sbin/sshd","-D","-e"]' "$cid" "$AUTH_IMAGE_TAG" >&2
  snap_id="$(docker image inspect --format '{{.Id}}' "$AUTH_IMAGE_TAG")"
  [[ "$snap_id" =~ $SHA_RE ]] || die "无法读取有效快照镜像 ID"
  write_state "$base_id" "$snap_id" "$base_id"
  docker stop "$cid" >/dev/null
  docker rm "$cid" >/dev/null
  cat "$STATE_FILE"
}

case "${1:-}" in
  build|login|snapshot) [ "$#" -eq 1 ] || die "用法：./scripts/orca-vm/image.sh <build|login|snapshot>"; check_local_docker; "cmd_$1" ;;
  -h|--help) echo "用法：./scripts/orca-vm/image.sh <build|login|snapshot>" >&2 ;;
  *) die "用法：./scripts/orca-vm/image.sh <build|login|snapshot>" ;;
esac
