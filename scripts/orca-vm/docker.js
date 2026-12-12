import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const LABEL = "io.macp-cli.orca-vm.instance-id";
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const SHA256_RE = /^sha256:[0-9a-f]{64}$/i;
const UNIX_SOCK_RE = /^unix:\/\/\/[^\s]+$/;
const PUBKEY_RE = /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)[ \t]+[A-Za-z0-9+/]{16,}={0,2}(?:[ \t]+[^\r\n\0]+)?$/;
const INSPECT_FMT = `{{.Id}}\t{{.Name}}\t{{if and .Config .Config.Labels}}{{index .Config.Labels "${LABEL}"}}{{end}}\t{{.State.Running}}`;
const PIPE_OPTS = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const fail = (msg) => { throw new Error(msg); };

function execText(cmd, args, label) {
  try { return execFileSync(cmd, args, PIPE_OPTS); } catch (err) {
    const detail = (err.stderr || err.message || "").toString().trim();
    fail(`${label}${detail ? `：${detail}` : ""}`);
  }
}

const docker = (args, label = `执行 docker ${args[0]} 失败`) => execText("docker", args, label);
const knownHosts = (action, endpoint, key) => execText(process.execPath, [path.join(DIR, "known-hosts.js"), action, endpoint, key], `更新 known_hosts（${action}）失败`);

function assertLocalDocker() {
  if (process.env.DOCKER_HOST && !UNIX_SOCK_RE.test(process.env.DOCKER_HOST)) {
    fail("拒绝非本地 unix socket 的 DOCKER_HOST");
  }
  let host;
  try {
    host = execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], PIPE_OPTS).trim();
  } catch {
    fail("检查有效 Docker context 失败");
  }
  if (!UNIX_SOCK_RE.test(host)) {
    fail("拒绝非本地 unix socket 的 Docker context");
  }
}

function parseInput(cmd) {
  const envId = process.env.ORCA_VM_INSTANCE_ID ?? "";
  if (cmd === "create") {
    if (!ID_RE.test(envId)) fail("环境变量 ORCA_VM_INSTANCE_ID 缺失或格式无效（须为 1-128 位字母、数字、下划线或连字符）");
    return { instanceId: envId, resourceId: "" };
  }
  const raw = fs.readFileSync(0, "utf8").trim();
  let payload = {};
  if (raw) {
    try { payload = JSON.parse(raw); } catch { fail("标准输入不是合法 JSON"); }
    if (!isObj(payload)) fail("标准输入 JSON 须为对象");
  } else if (cmd !== "destroy") fail(`${cmd} 缺少标准输入 JSON 载荷`);
  if (payload.instanceId != null && typeof payload.instanceId !== "string") fail("载荷 instanceId 格式无效");
  const payloadId = payload.instanceId ?? "";
  if (envId && payloadId && envId !== payloadId) fail("环境变量与载荷中的 instanceId 不一致");
  const instanceId = payloadId || envId;
  if (!ID_RE.test(instanceId)) fail("instanceId 缺失或格式无效（须为 1-128 位字母、数字、下划线或连字符）");
  if (payload.recipeResult != null && !isObj(payload.recipeResult)) fail("载荷 recipeResult 格式无效");
  const ud = payload.recipeResult?.userData;
  if (ud != null && !isObj(ud)) fail("载荷 userData 格式无效");
  const resourceId = ud?.resourceId ?? "";
  if (typeof resourceId !== "string") fail("载荷 resourceId 格式无效");
  if ((cmd === "suspend" || cmd === "resume") && !HEX64_RE.test(resourceId)) fail(`${cmd} 必须提供 64 位十六进制 resourceId`);
  if (resourceId && !HEX64_RE.test(resourceId)) fail("载荷 resourceId 须为 64 位十六进制容器 ID");
  return { instanceId, resourceId: resourceId.toLowerCase() };
}

function inspectContainer(ref) {
  let out;
  try {
    out = execFileSync("docker", ["inspect", "--type", "container", "--format", INSPECT_FMT, ref], PIPE_OPTS);
  } catch (err) {
    const stderr = (err.stderr || "").toString();
    if (/No such (container|object)/i.test(stderr)) return null;
    fail(`检查容器 ${ref} 失败：${stderr.trim() || err.message}`);
  }
  const parts = out.replace(/\r?\n$/, "").split("\t");
  if (parts.length !== 4 || !HEX64_RE.test(parts[0])) fail(`容器 ${ref} 元数据解析失败`);
  return { id: parts[0].toLowerCase(), name: parts[1].replace(/^\//, ""), label: parts[2], running: parts[3] === "true" };
}

function assertOwned(info, instanceId, name, expectedId = "") {
  if (info.name !== name || info.label !== instanceId) fail(`容器 ${info.name} 名称或标签与实例 ${instanceId} 不匹配，拒绝操作陌生容器`);
  if (expectedId && info.id !== expectedId) fail("容器 ID 与载荷 resourceId 不一致");
}

function resolveIdentityFile() {
  const raw = process.env.MACP_SSH_IDENTITY || path.join(os.homedir(), ".ssh", "id_ed25519");
  const identityFile = path.resolve(raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw);
  let stat;
  try {
    stat = fs.statSync(identityFile);
  } catch {
    fail(`SSH 私钥文件不存在或无法访问：${identityFile}`);
  }
  if (!stat.isFile()) {
    fail(`SSH 私钥路径不是普通文件：${identityFile}`);
  }
  return identityFile;
}

function readPublicKey(identityFile) {
  const pubPath = `${identityFile}.pub`;
  let raw;
  try { raw = fs.readFileSync(pubPath, "utf8"); } catch { fail(`无法读取 SSH 公钥文件：${pubPath}`); }
  const key = raw.replace(/\r?\n$/, "");
  if (!key || /[\r\n\0]/.test(key) || !PUBKEY_RE.test(key)) fail(`SSH 公钥须为单行标准格式：${pubPath}`);
  return key;
}

function readSnapshotId() {
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(DIR, "docker-state.json"), "utf8")); } catch {
    fail("缺少或无法读取 docker-state.json，请先运行 image.sh build / login / snapshot");
  }
  if (!isObj(state) || typeof state.snapshotId !== "string" || !SHA256_RE.test(state.snapshotId) || typeof state.authSourceSnapshotId !== "string" || !state.authSourceSnapshotId || state.authSourceSnapshotId !== state.baseImageId) {
    fail("docker-state.json 快照状态无效或已过期，请先运行 image.sh build / login / snapshot");
  }
  return state.snapshotId;
}

function readEndpointAndKey(id) {
  const portLine = execFileSync("docker", ["port", id, "22/tcp"], PIPE_OPTS).split(/\r?\n/).find((l) => /^127\.0\.0\.1:\d+$/.test(l.trim()));
  const port = portLine ? Number(portLine.trim().split(":")[1]) : 0;
  if (port < 1 || port > 65535) return null;
  const hostKey = execFileSync("docker", ["exec", id, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"], PIPE_OPTS).replace(/\r?\n$/, "");
  if (!hostKey || /[\r\n\0]/.test(hostKey) || !PUBKEY_RE.test(hostKey)) return null;
  return { port, endpoint: `[127.0.0.1]:${port}`, hostKey };
}

async function waitAndEmit(id, name, identityFile) {
  const deadline = Date.now() + 20_000;
  let ready = null;
  while (Date.now() <= deadline) {
    try { ready = readEndpointAndKey(id); } catch {}
    if (ready) break;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await delay(Math.min(250, left));
  }
  if (!ready) fail("等待容器 SSH 端口与主机公钥超时（20s）");
  try { execFileSync(path.join(DIR, "git.sh"), [id], { stdio: ["ignore", "ignore", "inherit"] }); } catch (err) {
    fail(`执行 git.sh 失败（退出码 ${err.status ?? "未知"}）`);
  }
  knownHosts("upsert", ready.endpoint, ready.hostKey);
  const result = {
    schemaVersion: 1,
    connection: {
      type: "ssh",
      projectRoot: "/home/node/macp-cli",
      target: {
        label: name,
        host: "127.0.0.1",
        port: ready.port,
        username: "node",
        identityFile,
        identitiesOnly: true,
      },
    },
    userData: {
      resourceId: id,
    },
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function main() {
  const cmd = process.argv[2];
  if (!["create", "destroy", "suspend", "resume"].includes(cmd) || process.argv.length > 3) fail("用法：docker.sh <create|destroy|suspend|resume>");
  const { instanceId, resourceId } = parseInput(cmd);
  assertLocalDocker();
  const name = `macp-cli-${instanceId}`;
  if (cmd === "create") {
    const identityFile = resolveIdentityFile(), existing = inspectContainer(name);
    if (existing) {
      assertOwned(existing, instanceId, name);
      if (!existing.running) docker(["start", existing.id]);
      return waitAndEmit(existing.id, name, identityFile);
    }
    const snapshotId = readSnapshotId(), pubKey = readPublicKey(identityFile);
    let createdId = "";
    try {
      const id = docker([
        "create",
        "--pull=never",
        "-p",
        "127.0.0.1::22",
        "--name",
        name,
        "--label",
        `${LABEL}=${instanceId}`,
        "-e",
        `ORCA_SSH_PUBLIC_KEY=${pubKey}`,
        snapshotId,
      ]).trim();
      if (!HEX64_RE.test(id)) fail("docker create 未返回有效的 64 位容器 ID");
      createdId = id.toLowerCase();
      docker(["start", createdId]);
      return await waitAndEmit(createdId, name, identityFile);
    } catch (err) {
      if (createdId) {
        try {
          docker(["rm", "-f", createdId]);
        } catch (cleanupErr) {
          fail(`${err?.message || err}；清理新建容器 ${createdId} 失败：${cleanupErr?.message || cleanupErr}`);
        }
      }
      throw err;
    }
  }
  if (cmd === "resume") {
    const info = inspectContainer(resourceId);
    if (!info) fail(`未找到容器 ${resourceId}，无法恢复`);
    assertOwned(info, instanceId, name, resourceId);
    const identityFile = resolveIdentityFile();
    if (!info.running) docker(["start", info.id]);
    return waitAndEmit(info.id, name, identityFile);
  }
  const isDestroy = cmd === "destroy", info = inspectContainer(resourceId || name);
  if (!info) {
    if (!isDestroy) fail(`未找到容器 ${resourceId}，无法挂起`);
    if (resourceId && inspectContainer(name)) fail(`容器 ${name} 与载荷 resourceId 不一致或不属于当前实例`);
    process.stdout.write("{}\n");
    return;
  }
  assertOwned(info, instanceId, name, resourceId);
  if (info.running) {
    let sshInfo = null;
    try { sshInfo = readEndpointAndKey(info.id); } catch {}
    docker(["stop", info.id]);
    if (sshInfo) knownHosts("remove", sshInfo.endpoint, sshInfo.hostKey);
  }
  if (isDestroy) docker(["rm", info.id]);
  process.stdout.write("{}\n");
}

main().catch((err) => { process.stderr.write(`错误：${err?.message || err}\n`); process.exit(1); });
