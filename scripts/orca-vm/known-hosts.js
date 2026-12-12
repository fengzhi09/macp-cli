#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENDPOINT_RE = /^\[127\.0\.0\.1\]:(\d+)$/;
const KEY_TYPE_RE = /^[A-Za-z0-9@._+-]+$/;
const KEY_DATA_RE = /^[A-Za-z0-9+/=]+$/;

function fail(message) {
  process.stderr.write(`错误：${message}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  let filePath = process.env.MACP_KNOWN_HOSTS_FILE || path.join(os.homedir(), '.ssh', 'known_hosts');
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        fail('--file 缺少路径参数。');
      }
      filePath = argv[i + 1];
      i += 1;
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 3) {
    fail('用法：known-hosts.js <upsert|remove> <endpoint> <pubkey> [--file <path>]');
  }

  const [action, endpoint, rawPubkey] = positional;
  if (action !== 'upsert' && action !== 'remove') {
    fail(`不支持的操作：${action}，仅支持 upsert 或 remove。`);
  }

  const match = ENDPOINT_RE.exec(endpoint);
  if (!match) {
    fail(`端点格式无效：${endpoint}，必须为 [127.0.0.1]:端口。`);
  }
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`端口号超出有效范围：${match[1]}。`);
  }

  const normalized = rawPubkey.replace(/\r/g, '').trim();
  if (!normalized || normalized.includes('\n')) {
    fail('公钥无效，必须为单行 OpenSSH 公钥。');
  }
  const parts = normalized.split(/\s+/);
  if (parts.length < 2 || !KEY_TYPE_RE.test(parts[0]) || !KEY_DATA_RE.test(parts[1])) {
    fail('公钥格式无效，缺少合法的密钥类型或密钥内容。');
  }

  return {
    action,
    endpoint,
    keyType: parts[0],
    keyData: parts[1],
    filePath: path.resolve(filePath),
  };
}

function ensureLocked(filePath, action, rawArgs) {
  if (process.env.MACP_KNOWN_HOSTS_LOCKED === '1') {
    return false;
  }

  const dir = path.dirname(filePath);
  if (action === 'remove' && !fs.existsSync(filePath)) {
    return true;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dir, '.known_hosts.macp.lock');

  try {
    execFileSync(
      'flock',
      [lockPath, process.execPath, fileURLToPath(import.meta.url), ...rawArgs],
      {
        stdio: 'inherit',
        env: { ...process.env, MACP_KNOWN_HOSTS_LOCKED: '1' },
      }
    );
  } catch (err) {
    if (err && typeof err.status === 'number') {
      process.exit(err.status);
    }
    fail(`无法获取 known_hosts 并发锁：${err?.message || err}`);
  }
  return true;
}

function parseEntry(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@')) {
    return null;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 3) {
    return null;
  }
  return {
    hosts: parts[0].split(','),
    keyType: parts[1],
    keyData: parts[2],
    rest: parts.slice(1).join(' '),
  };
}

function writeAtomic(filePath, content, existingMode) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const mode = typeof existingMode === 'number' ? existingMode : 0o600;
  const tmpPath = path.join(
    dir,
    `.known_hosts.macp.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function run() {
  const rawArgs = process.argv.slice(2);
  const { action, endpoint, keyType, keyData, filePath } = parseArgs(rawArgs);

  if (ensureLocked(filePath, action, rawArgs)) {
    return;
  }

  const exists = fs.existsSync(filePath);
  if (action === 'remove' && !exists) {
    return;
  }

  let existingMode;
  let original = '';
  if (exists) {
    existingMode = fs.statSync(filePath).mode & 0o777;
    original = fs.readFileSync(filePath, 'utf8');
  }

  const rawLines = original.length === 0 ? [] : original.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const nextLines = [];
  let changed = false;

  if (action === 'upsert') {
    const newEntry = `${endpoint} ${keyType} ${keyData}`;
    let inserted = false;

    for (const line of rawLines) {
      const entry = parseEntry(line);
      if (!entry || !entry.hosts.includes(endpoint)) {
        nextLines.push(line);
        continue;
      }

      const remainingHosts = entry.hosts.filter((h) => h !== endpoint);
      if (remainingHosts.length > 0) {
        nextLines.push(`${remainingHosts.join(',')} ${entry.rest}`);
        changed = true;
      } else if (!inserted) {
        nextLines.push(newEntry);
        inserted = true;
        if (line !== newEntry) {
          changed = true;
        }
      } else {
        changed = true;
      }
    }

    if (!inserted) {
      nextLines.push(newEntry);
      changed = true;
    }
  } else {
    for (const line of rawLines) {
      const entry = parseEntry(line);
      if (
        !entry ||
        entry.keyType !== keyType ||
        entry.keyData !== keyData ||
        !entry.hosts.includes(endpoint)
      ) {
        nextLines.push(line);
        continue;
      }

      const remainingHosts = entry.hosts.filter((h) => h !== endpoint);
      changed = true;
      if (remainingHosts.length > 0) {
        nextLines.push(`${remainingHosts.join(',')} ${entry.rest}`);
      }
    }
  }

  if (!changed && exists) {
    return;
  }

  const nextContent = nextLines.length > 0 ? `${nextLines.join('\n')}\n` : '';
  writeAtomic(filePath, nextContent, existingMode);
}

try {
  run();
} catch (err) {
  fail(`更新 known_hosts 失败：${err?.message || err}`);
}
