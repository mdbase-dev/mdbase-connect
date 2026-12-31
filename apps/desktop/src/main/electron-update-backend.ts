import { app, autoUpdater, shell } from "electron";
import { createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { stageDebApp, swapStagedApp, userOwnedAppDirectory } from "./linux-update";
import { fetchRolloutDocument, findLatestRelease, releaseCandidates, verifyArtifactBundle } from "./release-source";
import type { UpdateBackend } from "./update-coordinator";
import {
  channelForVersion,
  type RolloutDocument,
  type UpdateArtifact,
  type UpdateManifest,
  type UpdateTarget
} from "./update-policy";
import { artifactMatches, downloadArtifact, downloadBytes } from "./update-download";

const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

export interface ElectronUpdateBackendOptions {
  currentVersion: string;
  packaged: boolean;
  platform: NodeJS.Platform;
  arch: string;
  userDataDirectory: string;
  executablePath: string;
  /**
   * After a Linux app folder is swapped: relaunch the app (a window asked for the
   * update) or return to the caller (the background update, which has no window).
   */
  afterLinuxSwap: "relaunch" | "return";
}

/** The backend for this running app. */
export function appUpdateBackend(afterLinuxSwap: ElectronUpdateBackendOptions["afterLinuxSwap"]): ElectronUpdateBackend {
  return new ElectronUpdateBackend({
    currentVersion: app.getVersion(),
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    userDataDirectory: app.getPath("userData"),
    executablePath: process.execPath,
    afterLinuxSwap
  });
}

/** The relaunched app's arguments: with its window unless it was `hidden`. */
export function relaunchArguments(argv: readonly string[], hidden: boolean): string[] {
  const args = argv.slice(1).filter((argument) => argument !== "--hidden");
  return hidden ? [...args, "--hidden"] : args;
}

/** The app's release channel; see update-coordinator.ts. */
export class ElectronUpdateBackend implements UpdateBackend {
  readonly currentVersion: string;
  readonly channel;
  readonly platformKey: string;
  readonly packaged: boolean;
  private readonly options: ElectronUpdateBackendOptions;
  /** A Linux app unpacked into a folder the user owns, which replaces itself. */
  readonly linuxAppDirectory: string | null;

  constructor(options: ElectronUpdateBackendOptions) {
    this.options = options;
    this.currentVersion = options.currentVersion;
    this.channel = channelForVersion(options.currentVersion);
    this.platformKey = `${options.platform}-${options.arch}`;
    this.packaged = options.packaged;
    this.linuxAppDirectory = options.platform === "linux" && options.packaged
      ? userOwnedAppDirectory(options.executablePath, process.getuid!())
      : null;
  }

  installsAutomatically(target: UpdateTarget): boolean {
    return target.mode === "automatic" ||
      (this.linuxAppDirectory !== null && target.artifacts.some((artifact) => artifact.kind === "deb"));
  }

  async findLatest(signal: AbortSignal): Promise<{ manifest: UpdateManifest } | null> {
    return findLatestRelease({ channel: this.channel, trustCacheDirectory: this.trustCacheDirectory, signal });
  }

  // Deduplicate repeated checks within one UTC day without sending a stable ID.
  private lastReport = "";
  private reporting = Promise.resolve();

  reportAudience(installationId: string, earlyAccess: boolean): void {
    const day = new Date().toISOString().slice(0, 10);
    const token = createHmac("sha256", installationId).update(`desktop-audience/v1/${day}`).digest("hex");
    const body = `${day} ${token} ${Number(earlyAccess)}`;
    this.reporting = this.reporting.then(async () => {
      if (this.lastReport === body) return;
      const response = await fetch("https://usage-ingest.mdbase.dev/v1/desktop-audience", {
        method: "POST", body, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(5000)
      });
      if (response.ok) this.lastReport = body;
    }).catch(() => { /* Reporting never delays or fails an update. */ });
  }

  findReleases(signal: AbortSignal, earlyAccess: boolean): AsyncIterable<{ manifest: UpdateManifest }> {
    return releaseCandidates({ earlyAccess, channel: this.channel, trustCacheDirectory: this.trustCacheDirectory, signal });
  }

  async fetchRollout(manifest: UpdateManifest, signal: AbortSignal): Promise<RolloutDocument | null> {
    return fetchRolloutDocument(manifest.tag, { trustCacheDirectory: this.trustCacheDirectory, signal });
  }

  private get trustCacheDirectory(): string {
    return join(this.options.userDataDirectory, "updates", "sigstore");
  }

  async stageAutomatic(
    manifest: UpdateManifest,
    target: UpdateTarget,
    onProgress: (progress: number) => void,
    signal: AbortSignal
  ): Promise<void> {
    if (this.linuxAppDirectory && target.mode !== "automatic") {
      const artifact = target.artifacts.find((candidate) => candidate.kind === "deb");
      if (!artifact) throw new Error("The Linux update does not contain a Debian package.");
      const deb = await this.downloadVerified(manifest, artifact, (progress) => onProgress(Math.min(80, progress * 0.8)), signal);
      onProgress(85);
      await stageDebApp(deb, this.linuxAppDirectory, signal);
      await rm(deb, { force: true });
      onProgress(100);
      return;
    }
    if (this.options.platform !== "darwin" || target.mode !== "automatic") {
      throw new Error("Automatic installation is only enabled for signed macOS releases.");
    }
    const artifact = target.artifacts.find((candidate) => candidate.kind === "zip");
    if (!artifact) throw new Error("The macOS update does not contain a ZIP artifact.");
    const archive = await this.downloadVerified(manifest, artifact, (progress) => onProgress(Math.min(90, progress * 0.9)), signal);
    onProgress(94);
    await stageMacUpdate(archive, manifest, onProgress, signal);
  }

  /** Downloads an artifact to the private cache and checks its digest and Sigstore bundle. */
  private async downloadVerified(
    manifest: UpdateManifest,
    artifact: UpdateArtifact,
    onProgress: (progress: number) => void,
    signal: AbortSignal
  ): Promise<string> {
    const directory = join(this.options.userDataDirectory, "updates", "downloads", manifest.version);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700).catch(() => undefined);
    signal.throwIfAborted();
    const archive = join(directory, artifact.name);
    const bundleBytes = await downloadBytes(artifact.sigstore_url, MAX_BUNDLE_BYTES, fetch, undefined, signal);
    const cached = await artifactMatches(archive, artifact);
    signal.throwIfAborted();
    if (!cached) {
      await rm(archive, { force: true });
      await downloadArtifact(artifact, archive, onProgress, fetch, undefined, signal);
    } else {
      onProgress(100);
    }
    await verifyArtifactBundle({
      bundleBytes,
      artifactPath: archive,
      tag: manifest.tag,
      trustCacheDirectory: this.trustCacheDirectory,
      signal
    }).catch(async (error) => {
      if (!signal.aborted) await rm(archive, { force: true });
      throw error;
    });
    signal.throwIfAborted();
    return archive;
  }

  async installAutomatic(hidden: boolean): Promise<void> {
    if (!this.linuxAppDirectory) {
      // macOS relaunches the app itself, with its window.
      autoUpdater.quitAndInstall();
      return;
    }
    await swapStagedApp(this.linuxAppDirectory);
    if (this.options.afterLinuxSwap === "return") return;
    // The same path now holds the new app.
    app.relaunch({ args: relaunchArguments(process.argv, hidden) });
    app.quit();
  }

  async openExternal(url: string): Promise<void> {
    await shell.openExternal(url);
  }
}

async function stageMacUpdate(
  archive: string,
  manifest: UpdateManifest,
  onProgress: (progress: number) => void,
  signal: AbortSignal
): Promise<void> {
  const server = await localUpdateServer(archive, manifest);
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not create the local verified update feed.");
  }
  const feedUrl = `http://127.0.0.1:${address.port}/feed`;
  try {
    signal.throwIfAborted();
    autoUpdater.setFeedURL({ url: feedUrl, serverType: "json" });
    await new Promise<void>((resolve, reject) => {
      const onDownloaded = () => finish();
      const onUnavailable = () => finish(new Error("The platform updater rejected the newer release."));
      const onError = (error: Error) => finish(error);
      const onAbort = () => finish(signal.reason);
      const finish = (error?: Error) => {
        signal.removeEventListener("abort", onAbort);
        autoUpdater.removeListener("update-downloaded", onDownloaded);
        autoUpdater.removeListener("update-not-available", onUnavailable);
        autoUpdater.removeListener("error", onError);
        error ? reject(error) : resolve();
      };
      autoUpdater.once("update-downloaded", onDownloaded);
      autoUpdater.once("update-not-available", onUnavailable);
      autoUpdater.once("error", onError);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        autoUpdater.checkForUpdates();
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
    onProgress(100);
  } finally {
    server.closeAllConnections();
    await closeServer(server);
  }
}

export async function localUpdateServer(archive: string, manifest: UpdateManifest): Promise<Server> {
  const details = await stat(archive);
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/feed") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          response.writeHead(405, { allow: "GET, HEAD" }).end();
          return;
        }
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Local update feed is unavailable.");
        const payload = Buffer.from(
          JSON.stringify({
            url: `http://127.0.0.1:${address.port}/artifact`,
            name: manifest.version,
            notes: manifest.notes,
            pub_date: manifest.published_at
          })
        );
        response.writeHead(200, {
          "content-type": "application/json",
          "content-length": payload.length,
          "cache-control": "no-store"
        });
        response.end(request.method === "HEAD" ? undefined : payload);
        return;
      }
      if (request.url !== "/artifact") {
        response.writeHead(404).end();
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { allow: "GET, HEAD" }).end();
        return;
      }
      let range;
      try {
        range = parseRange(request.headers.range, details.size);
      } catch {
        response.writeHead(416, { "content-range": `bytes */${details.size}` }).end();
        return;
      }
      const start = range?.start ?? 0;
      const end = range?.end ?? details.size - 1;
      response.writeHead(range ? 206 : 200, {
        "content-type": "application/zip",
        "content-length": end - start + 1,
        "accept-ranges": "bytes",
        ...(range ? { "content-range": `bytes ${start}-${end}/${details.size}` } : {})
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      createReadStream(archive, { start, end })
        .on("error", () => response.destroy())
        .pipe(response);
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}

export function parseRange(
  value: string | undefined,
  size: number
): { start: number; end: number } | null {
  if (!value) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!match) throw new Error("Invalid update range.");
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= size) {
    throw new Error("Invalid update range.");
  }
  return { start, end };
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
