// Keeps the latest lazyverilog-lsp release in a per-user cache, so every user runs the newest server.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const RELEASES = "https://github.com/lazyverilog/LazyVerilog/releases";
const RELEASES_API = "https://api.github.com/repos/lazyverilog/LazyVerilog/releases";

// Static Linux builds need no system libraries.
const ASSET_SUFFIX: Record<string, string> = {
  "linux-x64": "linux-x64-static",
  "linux-arm64": "linux-arm64-static",
  "darwin-x64": "darwin-x64",
  "darwin-arm64": "darwin-arm64",
  "win32-x64": "windows-x64.exe",
};

export function cacheDir(): string {
  const base =
    process.env.XDG_CACHE_HOME || (process.platform === "win32" && process.env.LOCALAPPDATA) || path.join(os.homedir(), ".cache");
  return path.join(base, "lazyverilog-mcp");
}

// The /latest page redirects to /tag/<tag>; unlike the REST API it has no rate limit.
async function latestTag(): Promise<string> {
  const res = await fetch(`${RELEASES}/latest`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
  const tag = res.headers.get("location")?.match(/\/tag\/([^/]+)$/)?.[1];
  if (!tag) throw new Error(`no latest release (HTTP ${res.status})`);
  return tag;
}

// GitHub records each release asset's SHA-256 as `digest`. Asked only when a new release is downloaded.
async function assetDigest(tag: string, name: string): Promise<string> {
  try {
    return await apiDigest(tag, name);
  } catch (e) {
    // The unauthenticated REST API allows 60 requests an hour per IP, which a shared IP
    // (CI runners, office NAT) can use up. The release page shows the same digest without that limit.
    // shortcut: scrapes GitHub's HTML, which can change; drop it if the API ever needs no rate limit.
    return await pageDigest(tag, name).catch(() => Promise.reject(e));
  }
}

async function apiDigest(tag: string, name: string): Promise<string> {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const res = await fetch(`${RELEASES_API}/tags/${tag}`, {
    headers: { accept: "application/vnd.github+json", ...(token && { authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`release ${tag}: HTTP ${res.status}`);
  const { assets } = (await res.json()) as { assets: { name: string; digest?: string | null }[] };
  return sha256Of(assets.find((a) => a.name === name)?.digest, tag, name);
}

async function pageDigest(tag: string, name: string): Promise<string> {
  const res = await fetch(`${RELEASES}/expanded_assets/${tag}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`release ${tag} page: HTTP ${res.status}`);
  const html = await res.text();
  const at = html.indexOf(`digest for ${name}"`);
  return sha256Of(at < 0 ? undefined : html.slice(at).match(/value="(sha256:[0-9a-f]{64})"/)?.[1], tag, name);
}

function sha256Of(digest: string | null | undefined, tag: string, name: string): string {
  const hex = digest?.match(/^sha256:([0-9a-f]{64})$/)?.[1];
  if (!hex) throw new Error(`${name}: no SHA-256 digest in release ${tag}`);
  return hex;
}

async function download(url: string): Promise<Buffer> {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Path of the latest lazyverilog-lsp, downloaded on first use. Offline: the newest cached copy. */
export async function latestBinary(): Promise<string | undefined> {
  const suffix = ASSET_SUFFIX[`${process.platform}-${process.arch}`];
  if (!suffix) return undefined;
  const dir = cacheDir();
  const cached = () => (existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith("lazyverilog-lsp-") && f.endsWith(suffix)) : []);

  let tag: string;
  try {
    tag = await latestTag();
  } catch {
    return cached()
      .map((f) => path.join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  }

  const name = `lazyverilog-lsp-${tag}-${suffix}`;
  const file = path.join(dir, name);
  if (existsSync(file)) return file;

  process.stderr.write(`[lazyverilog-mcp] downloading ${name}\n`);
  const url = `${RELEASES}/download/${tag}/${name}`;
  const [bin, sum] = await Promise.all([download(url), assetDigest(tag, name)]);
  if (createHash("sha256").update(bin).digest("hex") !== sum)
    throw new Error(`${name}: checksum mismatch`);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, bin, { mode: 0o755 });
  renameSync(tmp, file);
  for (const old of cached())
    if (old !== name)
      try {
        rmSync(path.join(dir, old));
      } catch {} // still running in another session
  return file;
}
