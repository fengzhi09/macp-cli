# 用 Orca 在本机启动独立工作区

每个工作区使用单独的 Docker 容器。Orca 通过随机分配的 `127.0.0.1` 端口以 `node` 身份连接 SSH，在容器内创建 Git 工作树。删除工作区会丢弃容器中未推送的修改。

## 准备本机

在 Linux 上安装 Docker、Bash、`flock`、Node.js 20 及以上版本、OpenSSH 客户端和 GitHub CLI。确认 Docker 连接本机，`gh auth status` 显示的账号可以向 `fengzhi09/macp-cli` 推送。

默认使用 `~/.ssh/id_ed25519` 和同名的 `.pub` 公钥。要使用其他密钥，请为启动 Orca 的进程设置 `MACP_SSH_IDENTITY`，值为现有私钥的绝对路径。脚本只把公钥交给容器。

从仓库根目录构建镜像。如果需要使用其他 npm 源，可在构建时设置 `NPM_REGISTRY`，仅使用不含凭据的地址。

```bash
./scripts/orca-vm/image.sh build
```

## 在容器里登录 Codex

登录镜像包含 Codex 的登录状态。只在受信任的本机保存，不要共享、导出或推送该镜像。请在自己的终端运行登录命令，按提示在浏览器中授权。不要分享设备码。

```bash
./scripts/orca-vm/image.sh login
```

登录成功后运行下列命令。它会检查登录状态，生成本地镜像并更新本机的 `docker-state.json`。授权过期后，重新登录并生成镜像。

```bash
./scripts/orca-vm/image.sh snapshot
```

## 验证工作区

在本机用当前 Orca 终端指定的 CLI 验证配置。第二条命令会创建并清理一个测试容器。

```bash
"${ORCA_CLI_COMMAND:-orca-ide}" vm recipe doctor macp-cli --json
"${ORCA_CLI_COMMAND:-orca-ide}" vm recipe doctor macp-cli --provision --json
```

确保主检出目录中已有 `orca.yaml`，再从 **Run on** 选择 **macp-cli (Docker SSH)**。在 Orca 工作区终端执行环境检查和测试。带锁文件的工作树用 `npm ci` 重装依赖。没有锁文件时，setup 用 `npm install` 安装依赖并跳过生成锁文件。

```bash
orca vm env doctor --run-setup --json
npm test
node bin/macp.js
```

工作区创建和唤醒时，脚本依次尝试 `GH_TOKEN`、`GITHUB_TOKEN` 和 `gh auth token`。Git 在容器内为此仓库缓存凭据 8 小时。若推送时缓存已过期，先暂停工作区再唤醒。

SSH 连接需要严格校验容器主机密钥。脚本通过本地 Docker 读取公钥并更新本机 `~/.ssh/known_hosts` 中对应端口的记录。请通过 Orca 暂停或删除工作区。在 Docker 外部强制停机可能留下旧记录。
